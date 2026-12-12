// ─────────────────────────────────────────────────────────────
// SENDWIZE — _esp.js v1.0 (Nov 2026)
// Email platform connections: Klaviyo and Mailchimp by API key, HubSpot
// by private app access token.
//
// Each provider turns its API into the same rows its own CSV export
// would give, with the column names Sendwize already recognises, so the
// pulled data runs through exactly the same List health and Audience
// read logic as an upload. Nothing here scores or judges anything.
//
//   verify(key)              → { account }          (throws a person-readable error)
//   lists(key)               → [{ id, name, count }]
//   contacts(key, listId, o) → { headers, rows, truncated, total }
//   campaigns(key, o)        → { headers, rows }    one row per sent campaign
//   drafts(key)              → [{ id, name, subject, status, sendAt, list, updatedAt }]
//                              emails not sent yet: drafts and scheduled
//   draft(key, id)           → { id, name, subject, previewText, from, text, links, status, sendAt, list, listIds }
//                              listIds: the lists it goes to, where the platform says
//                              the email itself, as text the Copy Checker reads
//
// Keys are stored encrypted (AES-256-GCM) with CONNECTIONS_SECRET, or the
// internal secret if that isn't set. Read-only keys are enough and are
// what the page asks for.
//
// v1.1 (Dec 2026): one-click fixes. Each provider may have writes
// (suppress / exclude / subject, see below), used only when the member
// has switched on "Allow changes" for that connection.
// ─────────────────────────────────────────────────────────────

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

// 10k keeps the upload that follows under Vercel's 4.5MB request limit
export const MAX_CONTACT_ROWS = 10000;
const PULL_BUDGET_MS = 42000;
const UA = 'Sendwize/1.0';

// ── Key storage ──
function secretKey() {
  const s = process.env.CONNECTIONS_SECRET || process.env.INTERNAL_API_SECRET;
  if (!s) throw Object.assign(new Error('Connections are not set up yet (CONNECTIONS_SECRET is missing).'), { setup: true });
  return createHash('sha256').update(`sendwize-connections:${s}`).digest();
}
export function sealKey(plain) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', secretKey(), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}
export function openKey(sealed) {
  const [v, iv, tag, enc] = String(sealed || '').split('.');
  if (v !== 'v1' || !iv || !tag || !enc) throw new Error('Stored key unreadable');
  const d = createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}
export const maskKey = k => { const s = String(k || ''); return s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-4)}` : '••••'; };

const userError = (msg, status = 400) => Object.assign(new Error(msg), { userFacing: true, status });
const isoDate = v => { if (!v) return ''; const d = new Date(v); return isNaN(d) ? '' : d.toISOString().slice(0, 10); };
const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? '' : Number(v));

async function getJson(url, init, provider, { forbidden } = {}) {
  let r;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { r = await fetch(url, init); } catch (e) { throw userError(`Couldn't reach ${provider}. Try again in a minute.`, 502); }
    if (r.status !== 429 || attempt === 2) break;
    // Short burst limits (HubSpot: 100 calls per 10 seconds): wait and retry
    await new Promise(ok => setTimeout(ok, 1500 * (attempt + 1)));
  }
  if (r.status === 401) throw userError(`${provider} didn't accept that key. Check it's copied in full.`, 401);
  if (r.status === 403) throw userError(forbidden || `${provider} didn't accept that key. Check it's copied in full and has read access.`, 401);
  if (r.status === 429) throw userError(`${provider} is limiting requests right now. Try again in a minute.`, 429);
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw userError(`${provider} returned an error (${r.status}). ${body.slice(0, 160)}`, 502);
  }
  // Writes can answer 204 with no body
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}


// ── Email content → text the Copy Checker reads ──────────────
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', pound: '£', euro: '€', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•', middot: '·' };
const decode = s => String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
  return ENTITIES[e.toLowerCase()] ?? m;
});
// Merge tags read as placeholders, so "Hi *|FNAME|*" doesn't look like a typo
const mergeTags = s => String(s || '')
  .replace(/\*\|\s*([A-Z0-9_:]+)\s*\|\*/g, (m, t) => `[${t.toLowerCase().replace(/_/g, ' ')}]`)
  .replace(/\{\{\s*([^}|]+?)\s*(\|[^}]*)?\}\}/g, (m, t) => `[${t.replace(/^(contact|person|first_name)\./, '').replace(/[._]/g, ' ').trim()}]`)
  .replace(/\{%[^%]*%\}/g, '');

export function emailText(html) {
  const links = [];
  let s = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title|noscript)\b[\s\S]*?<\/\1>/gi, '')
    // Hidden preheader blocks repeat the preview text, which is sent separately
    .replace(/<(div|span)\b[^>]*display\s*:\s*none[^>]*>[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, inner) => {
    const label = decode(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    const url = decode(href).trim();
    if (/^https?:\/\//i.test(url) && links.length < 40 && !links.some(l => l.url === url)) links.push({ url, text: label.slice(0, 80) });
    return inner;
  });
  s = s.replace(/<img\b[^>]*alt\s*=\s*["']([^"']+)["'][^>]*>/gi, (m, alt) => (alt.trim() ? ` [image: ${alt.trim()}] ` : ''))
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|table|blockquote|section)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<\/t[dh]>/gi, '  ')
    .replace(/<[^>]+>/g, '');
  const text = mergeTags(decode(s))
    .replace(/[ \t ]+/g, ' ')
    .split('\n').map(l => l.trim()).filter((l, i, a) => l || (a[i - 1] && a[i - 1].trim()))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text: text.slice(0, 20000), links };
}
const plainText = t => mergeTags(String(t || '')).replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 20000);
// Prefer the HTML version (what people see); fall back to the plain one
function bodyOf(html, text) {
  const fromHtml = emailText(html);
  if (fromHtml.text.length >= 40 || !text) return fromHtml;
  return { text: plainText(text), links: fromHtml.links };
}
const draftId = id => { const s = String(id || ''); if (!/^[A-Za-z0-9_-]{2,40}$/.test(s)) throw userError('Choose an email from the list.'); return s; };
// Scheduled emails first, soonest at the top, then drafts newest first
export const draftOrder = (a, b) => (a.status === 'scheduled' ? 0 : 1) - (b.status === 'scheduled' ? 0 : 1)
  || (a.status === 'scheduled' ? String(a.sendAt || '').localeCompare(String(b.sendAt || '')) : String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
const MAX_DRAFTS = 40;

// ── Klaviyo ──────────────────────────────────────────────────
const KL = 'https://a.klaviyo.com/api';
const klH = key => ({ Authorization: `Klaviyo-API-Key ${key}`, revision: '2024-10-15', accept: 'application/vnd.api+json', 'content-type': 'application/vnd.api+json', 'User-Agent': UA });

const klScope = 'Klaviyo didn\'t allow that. Your key needs read access to Campaigns and Templates: create a read-only key (Settings → API keys) and reconnect.';
const klStatus = st => (/^draft$/i.test(st || '') ? 'draft' : /scheduled|queued/i.test(st || '') ? 'scheduled' : null);
const klSendAt = a => a.send_time || a.send_strategy?.options_static?.datetime || a.scheduled_at || null;
// Revisions up to 2025 put the email under content, later ones under definition
const klContent = m => (m && (m.content || m.definition?.content)) || {};

const klaviyo = {
  name: 'Klaviyo',
  keyHint: 'A private API key starting pk_ (Settings → API keys, read-only access is enough).',
  checkFormat: k => /^pk_[A-Za-z0-9]{20,}$/.test(k),

  async verify(key) {
    const j = await getJson(`${KL}/accounts/`, { headers: klH(key) }, 'Klaviyo');
    const a = j.data?.[0]?.attributes?.contact_information;
    return { account: a?.organization_name || a?.default_sender_name || 'Klaviyo account' };
  },

  async lists(key) {
    const out = [];
    let url = `${KL}/lists/?fields[list]=name`;
    for (let i = 0; url && i < 10; i++) {
      const j = await getJson(url, { headers: klH(key) }, 'Klaviyo');
      for (const l of j.data || []) out.push({ id: l.id, name: l.attributes?.name || l.id, count: null });
      url = j.links?.next || null;
    }
    return out;
  },

  async contacts(key, listId, { deadline = Date.now() + PULL_BUDGET_MS } = {}) {
    const headers = ['Email', 'First Active', 'Last Active', 'Email Marketing Consent', 'Consent Timestamp', 'Initial Source', 'Consent Basis', 'Unsubscribed', 'Historic Customer Lifetime Value', 'Historic Number of Orders'];
    const rows = [], ids = [];
    let url = `${KL}/lists/${encodeURIComponent(listId)}/profiles/?page[size]=100&additional-fields[profile]=subscriptions,predictive_analytics`;
    let truncated = false;
    while (url) {
      if (rows.length >= MAX_CONTACT_ROWS || Date.now() > deadline) { truncated = true; break; }
      const j = await getJson(url, { headers: klH(key) }, 'Klaviyo');
      for (const p of j.data || []) {
        const a = p.attributes || {};
        if (!a.email) continue;
        const m = a.subscriptions?.email?.marketing || {};
        const suppressed = Array.isArray(m.suppression) && m.suppression.length > 0;
        const source = [m.method, m.method_detail].filter(Boolean).join(': ');
        ids.push(p.id);
        rows.push([
          a.email, isoDate(a.created), isoDate(a.last_event_date), m.consent || '',
          isoDate(m.consent_timestamp), source,
          m.double_optin ? 'double opt-in' : (m.consent === 'SUBSCRIBED' ? 'consent' : ''),
          (m.consent === 'UNSUBSCRIBED' || suppressed) ? 'yes' : 'no',
          num(a.predictive_analytics?.historic_clv), num(a.predictive_analytics?.historic_number_of_orders),
        ]);
      }
      url = j.links?.next || null;
    }
    // ids: Klaviyo profile ids in row order, for one-click fixes (not sent to the browser)
    return { headers, rows, truncated, total: null, ids };
  },

  async campaigns(key) {
    // Sent email campaigns from the last year, with names and send times
    const meta = new Map();
    let url = `${KL}/campaigns/?filter=${encodeURIComponent("and(equals(messages.channel,'email'),equals(status,'Sent'))")}&fields[campaign]=name,send_time,audiences&sort=-created_at`;
    for (let i = 0; url && i < 5; i++) {
      const j = await getJson(url, { headers: klH(key) }, 'Klaviyo');
      for (const c of j.data || []) meta.set(c.id, { name: c.attributes?.name || c.id, sent: c.attributes?.send_time || null, audiences: c.attributes?.audiences?.included || [] });
      url = j.links?.next || null;
    }
    if (!meta.size) return { headers: CAMPAIGN_HEADERS, rows: [] };

    // The report needs a conversion metric: Placed Order when there is one
    const metrics = await getJson(`${KL}/metrics/?fields[metric]=name`, { headers: klH(key) }, 'Klaviyo');
    const metric = (metrics.data || []).find(m => /placed order/i.test(m.attributes?.name || '')) || (metrics.data || [])[0];
    if (!metric) return { headers: CAMPAIGN_HEADERS, rows: [] };

    const report = await getJson(`${KL}/campaign-values-reports/`, {
      method: 'POST', headers: klH(key),
      body: JSON.stringify({ data: { type: 'campaign-values-report', attributes: {
        statistics: ['recipients', 'delivered', 'opens_unique', 'clicks_unique', 'unsubscribes', 'spam_complaints', 'bounced', 'conversion_value'],
        timeframe: { key: 'last_365_days' },
        conversion_metric_id: metric.id,
      } } }),
    }, 'Klaviyo');

    const isOrder = /placed order/i.test(metric.attributes?.name || '');
    const listNames = await klaviyo.lists(key).then(ls => new Map(ls.map(l => [l.id, l.name]))).catch(() => new Map());
    const rows = [];
    for (const r of report.data?.attributes?.results || []) {
      const id = r.groupings?.campaign_id;
      const c = meta.get(id);
      if (!c) continue;
      const s = r.statistics || {};
      rows.push([
        c.name, isoDate(c.sent), c.audiences.map(a => listNames.get(a) || a).join(', ') || 'All',
        num(s.recipients), num(s.delivered), num(s.opens_unique), num(s.clicks_unique),
        num(s.unsubscribes), num(s.spam_complaints), num(s.bounced), isOrder ? num(s.conversion_value) : '',
      ]);
    }
    rows.sort((a, b) => String(b[1]).localeCompare(String(a[1])));
    return { headers: CAMPAIGN_HEADERS, rows };
  },
  // Emails not sent yet. Needs the campaigns:read scope (any read-only key has it)
  async drafts(key) {
    const out = [];
    let url = `${KL}/campaigns/?filter=${encodeURIComponent("equals(messages.channel,'email')")}&include=campaign-messages&sort=-updated_at`;
    for (let i = 0; url && i < 4 && out.length < MAX_DRAFTS; i++) {
      const j = await getJson(url, { headers: klH(key) }, 'Klaviyo', { forbidden: klScope });
      const msgs = new Map((j.included || []).filter(x => x.type === 'campaign-message').map(m => [m.id, m.attributes || {}]));
      for (const c of j.data || []) {
        const a = c.attributes || {};
        const st = klStatus(a.status);
        if (!st || a.archived) continue;
        const mid = c.relationships?.['campaign-messages']?.data?.[0]?.id;
        out.push({ id: c.id, name: a.name || 'Campaign', subject: klContent(msgs.get(mid)).subject || '', status: st, sendAt: st === 'scheduled' ? klSendAt(a) : null, list: '', updatedAt: a.updated_at || a.created_at || null });
      }
      url = j.links?.next || null;
    }
    return out.slice(0, MAX_DRAFTS);
  },

  async draft(key, id) {
    const j = await getJson(`${KL}/campaigns/${encodeURIComponent(draftId(id))}/?include=campaign-messages`, { headers: klH(key) }, 'Klaviyo', { forbidden: klScope });
    const a = j.data?.attributes || {};
    const msg = (j.included || []).find(x => x.type === 'campaign-message');
    if (!msg) throw userError('That Klaviyo campaign has no email in it yet.', 404);
    const c = klContent(msg.attributes);
    let html = '', text = '';
    try {
      const t = await getJson(`${KL}/campaign-messages/${encodeURIComponent(msg.id)}/template/`, { headers: klH(key) }, 'Klaviyo', { forbidden: klScope });
      html = t.data?.attributes?.html || ''; text = t.data?.attributes?.text || '';
    } catch (e) { if (e.status !== 404 && e.status !== 502) throw e; }
    if (!html && !text) throw userError('That Klaviyo campaign has no email content yet. Add a template, then check it.', 404);
    const st = klStatus(a.status) || 'draft';
    return { id: j.data.id, name: a.name || 'Campaign', subject: c.subject || '', previewText: c.preview_text || '', from: [c.from_label, c.from_email ? `<${c.from_email}>` : ''].filter(Boolean).join(' '), status: st, sendAt: st === 'scheduled' ? klSendAt(a) : null, list: '', listIds: (a.audiences?.included || []).map(String).slice(0, 10), ...bodyOf(html, text) };
  },
};

// ── Mailchimp ────────────────────────────────────────────────
const mcBase = key => { const dc = String(key).split('-')[1]; if (!/^[a-z]{2}\d{1,3}$/.test(dc || '')) throw userError('That doesn\'t look like a Mailchimp API key. It ends with a dash and your data centre, like -us21.'); return `https://${dc}.api.mailchimp.com/3.0`; };
const mcH = key => ({ Authorization: `Basic ${Buffer.from(`sendwize:${key}`).toString('base64')}`, 'User-Agent': UA });

const mailchimp = {
  name: 'Mailchimp',
  keyHint: 'An API key ending in your data centre, like …-us21 (Profile → Extras → API keys).',
  checkFormat: k => /^[a-f0-9]{32}-[a-z]{2}\d{1,3}$/.test(k),

  async verify(key) {
    const j = await getJson(`${mcBase(key)}/?fields=account_name,account_id`, { headers: mcH(key) }, 'Mailchimp');
    return { account: j.account_name || 'Mailchimp account' };
  },

  async lists(key) {
    const j = await getJson(`${mcBase(key)}/lists?count=100&fields=lists.id,lists.name,lists.stats.member_count,lists.stats.unsubscribe_count,lists.stats.cleaned_count`, { headers: mcH(key) }, 'Mailchimp');
    return (j.lists || []).map(l => ({ id: l.id, name: l.name, count: (l.stats?.member_count || 0) + (l.stats?.unsubscribe_count || 0) + (l.stats?.cleaned_count || 0) }));
  },

  async contacts(key, listId, { deadline = Date.now() + PULL_BUDGET_MS } = {}) {
    const headers = ['Email Address', 'Status', 'Date Added', 'OPTIN_TIME', 'OPTIN_IP', 'CONFIRM_TIME', 'MEMBER_RATING', 'Source', 'Total Revenue', 'Number of Orders'];
    const rows = [];
    const fields = 'total_items,members.email_address,members.status,members.timestamp_signup,members.ip_signup,members.timestamp_opt,members.ip_opt,members.member_rating,members.source,members.stats';
    let offset = 0, total = null, truncated = false;
    for (;;) {
      if (rows.length >= MAX_CONTACT_ROWS || Date.now() > deadline) { truncated = total == null || offset < total; break; }
      const j = await getJson(`${mcBase(key)}/lists/${encodeURIComponent(listId)}/members?count=1000&offset=${offset}&fields=${fields}`, { headers: mcH(key) }, 'Mailchimp');
      total = j.total_items ?? total;
      const ms = j.members || [];
      for (const m of ms) {
        if (!m.email_address) continue;
        const signup = m.timestamp_signup || m.timestamp_opt;
        rows.push([
          m.email_address, m.status || '', isoDate(signup), isoDate(signup), m.ip_signup || m.ip_opt || '',
          m.timestamp_signup && m.timestamp_opt ? isoDate(m.timestamp_opt) : '',
          // No last-engagement date: Mailchimp's last_changed moves on any
          // profile edit, so it would make stale contacts look active.
          // MEMBER_RATING (1-5) is its engagement signal.
          num(m.member_rating), m.source || '',
          num(m.stats?.ecommerce_data?.total_revenue), num(m.stats?.ecommerce_data?.number_of_orders),
        ]);
      }
      offset += ms.length;
      if (!ms.length || (total != null && offset >= total)) break;
    }
    return { headers, rows: rows.slice(0, MAX_CONTACT_ROWS), truncated, total };
  },

  async campaigns(key) {
    const since = new Date(Date.now() - 365 * 864e5).toISOString();
    const fields = 'reports.campaign_title,reports.subject_line,reports.list_name,reports.send_time,reports.emails_sent,reports.abuse_reports,reports.unsubscribed,reports.bounces,reports.opens,reports.clicks,reports.ecommerce,reports.type';
    const j = await getJson(`${mcBase(key)}/reports?count=200&since_send_time=${encodeURIComponent(since)}&fields=${fields}`, { headers: mcH(key) }, 'Mailchimp');
    const rows = (j.reports || []).filter(r => !r.type || r.type === 'regular' || r.type === 'plaintext').map(r => {
      const bounced = (r.bounces?.hard_bounces || 0) + (r.bounces?.soft_bounces || 0) + (r.bounces?.syntax_errors || 0);
      return [
        r.campaign_title || r.subject_line || 'Campaign', isoDate(r.send_time), r.list_name || '',
        num(r.emails_sent), num(r.emails_sent != null ? r.emails_sent - bounced : ''),
        num(r.opens?.unique_opens), num(r.clicks?.unique_subscriber_clicks),
        num(r.unsubscribed), num(r.abuse_reports), num(bounced), num(r.ecommerce?.total_revenue),
      ];
    });
    rows.sort((a, b) => String(b[1]).localeCompare(String(a[1])));
    return { headers: CAMPAIGN_HEADERS, rows };
  },
  async drafts(key) {
    const fields = 'campaigns.id,campaigns.type,campaigns.status,campaigns.send_time,campaigns.create_time,campaigns.settings.subject_line,campaigns.settings.title,campaigns.recipients.list_name';
    const out = [];
    for (const status of ['schedule', 'save']) {
      const j = await getJson(`${mcBase(key)}/campaigns?status=${status}&count=${MAX_DRAFTS}&sort_field=create_time&sort_dir=DESC&fields=${fields}`, { headers: mcH(key) }, 'Mailchimp');
      for (const c of j.campaigns || []) {
        if (c.type && !['regular', 'plaintext', 'variate'].includes(c.type)) continue;
        out.push({ id: c.id, name: c.settings?.title || c.settings?.subject_line || 'Campaign', subject: c.settings?.subject_line || '', status: status === 'schedule' ? 'scheduled' : 'draft', sendAt: status === 'schedule' ? (c.send_time || null) : null, list: c.recipients?.list_name || '', updatedAt: c.create_time || null });
      }
    }
    return out.slice(0, MAX_DRAFTS);
  },

  async draft(key, id) {
    const cid = encodeURIComponent(draftId(id));
    const c = await getJson(`${mcBase(key)}/campaigns/${cid}?fields=id,status,send_time,settings.subject_line,settings.preview_text,settings.title,settings.from_name,settings.reply_to,recipients.list_name,recipients.list_id`, { headers: mcH(key) }, 'Mailchimp');
    const ct = await getJson(`${mcBase(key)}/campaigns/${cid}/content`, { headers: mcH(key) }, 'Mailchimp');
    // A/B tests keep each version under variate_contents: check the first
    const v = ct.variate_contents?.[0] || {};
    const html = ct.html || v.html || '', text = ct.plain_text || v.plain_text || '';
    if (!html && !text) throw userError('That Mailchimp campaign has no content yet. Design the email, then check it.', 404);
    const s = c.settings || {};
    const scheduled = c.status === 'schedule' || c.status === 'paused';
    return { id: c.id, name: s.title || s.subject_line || 'Campaign', subject: s.subject_line || '', previewText: s.preview_text || '', from: [s.from_name, s.reply_to ? `<${s.reply_to}>` : ''].filter(Boolean).join(' '), status: scheduled ? 'scheduled' : 'draft', sendAt: scheduled ? (c.send_time || null) : null, list: c.recipients?.list_name || '', listIds: c.recipients?.list_id ? [String(c.recipients.list_id)] : [], ...bodyOf(html, text) };
  },
};

// ── HubSpot (private app access token) ───────────────────────
const HS = 'https://api.hubapi.com';
const hsH = key => ({ Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': UA });
const HS_PROPS = ['email', 'createdate', 'hs_email_last_open_date', 'hs_email_last_click_date', 'hs_email_optout', 'hs_legal_basis', 'hs_analytics_source', 'total_revenue', 'hs_email_hard_bounce_reason_enum'];
const hsScope = s => `HubSpot refused that request. In your private app, tick the "${s}" scope, then reconnect.`;
const hsRow = p => [
  p.email, isoDate(p.createdate),
  isoDate([p.hs_email_last_open_date, p.hs_email_last_click_date].filter(Boolean).sort().pop()),
  isoDate(p.hs_email_last_click_date), p.hs_email_optout === 'true' ? 'yes' : 'no',
  (p.hs_legal_basis || '').replace(/;/g, ', '), (p.hs_analytics_source || '').replace(/_/g, ' ').toLowerCase(),
  num(p.total_revenue), p.hs_email_hard_bounce_reason_enum ? 'bounced' : '',
];

const hsStatus = st => (/SCHEDULED/i.test(st || '') ? 'scheduled' : /DRAFT/i.test(st || '') && !/AUTOMATED/i.test(st || '') ? 'draft' : null);
// HubSpot keeps an email as modules (widgets). Their text sits in html,
// text or value fields; collect them in order, preview text separately.
function hsHtml(content) {
  const parts = [];
  let preview = '';
  const seen = new Set();
  const walk = (node, depth, name) => {
    if (!node || depth > 8 || seen.has(node)) return;
    if (typeof node !== 'object') return;
    seen.add(node);
    if (Array.isArray(node)) { node.forEach(n => walk(n, depth + 1, name)); return; }
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string') {
        if (/preview/i.test(name || '') && /^(value|text|html)$/.test(k) && v.trim()) preview = preview || v.replace(/<[^>]+>/g, '').trim();
        else if (/^(html|text|value|rich_text)$/.test(k) && /[A-Za-z]{3}/.test(v) && !/^https?:\/\//.test(v.trim())) parts.push(v);
      } else walk(v, depth + 1, /preview/i.test(k) ? k : name);
    }
  };
  walk(content?.widgets || content, 0, '');
  if (content?.flexAreas && content?.widgets) walk(content.flexAreas, 0, '');
  return { html: [...new Set(parts)].map(p => (/<[a-z]/i.test(p) ? p : `<p>${p}</p>`)).join('\n'), preview };
}

const hubspot = {
  name: 'HubSpot',
  keyHint: 'A private app access token starting pat- (Settings → Integrations → Private apps, with the crm.objects.contacts.read, crm.lists.read and content scopes. The content scope also lets Sendwize check emails before they send).',
  checkFormat: k => /^pat-[a-z0-9]{2,6}-[a-f0-9-]{30,}$/i.test(k),

  async verify(key) {
    const j = await getJson(`${HS}/account-info/v3/details`, { headers: hsH(key) }, 'HubSpot');
    // Make sure contacts can actually be read before saving
    await getJson(`${HS}/crm/v3/objects/contacts?limit=1&properties=email`, { headers: hsH(key) }, 'HubSpot', { forbidden: hsScope('crm.objects.contacts.read') });
    return { account: j.portalId ? `HubSpot account ${j.portalId}` : 'HubSpot account' };
  },

  async lists(key) {
    const out = [{ id: 'all', name: 'All contacts', count: null }];
    try {
      const j = await getJson(`${HS}/crm/v3/lists/search`, { method: 'POST', headers: hsH(key), body: JSON.stringify({ count: 100, offset: 0, processingTypes: ['MANUAL', 'DYNAMIC', 'SNAPSHOT'], additionalProperties: ['hs_list_size'] }) }, 'HubSpot', { forbidden: hsScope('crm.lists.read') });
      for (const l of j.lists || []) if (l.objectTypeId === '0-1' || !l.objectTypeId) out.push({ id: String(l.listId), name: l.name, count: l.additionalProperties?.hs_list_size != null ? Number(l.additionalProperties.hs_list_size) : null });
    } catch (e) { if (!e.userFacing) throw e; /* no list scope: "All contacts" still works */ }
    return out;
  },

  async contacts(key, listId, { deadline = Date.now() + PULL_BUDGET_MS } = {}) {
    const headers = ['Email', 'Create Date', 'Last Marketing Email Open Date', 'Last Marketing Email Click Date', 'Unsubscribed from all email', 'Legal basis', 'Original Source', 'Total Revenue', 'Status'];
    const rows = [];
    let truncated = false;
    const forbidden = hsScope('crm.objects.contacts.read');
    if (listId === 'all') {
      let after = null;
      do {
        if (rows.length >= MAX_CONTACT_ROWS || Date.now() > deadline) { truncated = true; break; }
        const j = await getJson(`${HS}/crm/v3/objects/contacts?limit=100&archived=false&properties=${HS_PROPS.join(',')}${after ? `&after=${encodeURIComponent(after)}` : ''}`, { headers: hsH(key) }, 'HubSpot', { forbidden });
        for (const c of j.results || []) if (c.properties?.email) rows.push(hsRow(c.properties));
        after = j.paging?.next?.after || null;
      } while (after);
    } else {
      let after = null;
      do {
        if (rows.length >= MAX_CONTACT_ROWS || Date.now() > deadline) { truncated = true; break; }
        const m = await getJson(`${HS}/crm/v3/lists/${encodeURIComponent(listId)}/memberships?limit=250${after ? `&after=${encodeURIComponent(after)}` : ''}`, { headers: hsH(key) }, 'HubSpot', { forbidden: hsScope('crm.lists.read') });
        const ids = (m.results || []).map(x => String(x.recordId || x));
        for (let i = 0; i < ids.length; i += 100) {
          const b = await getJson(`${HS}/crm/v3/objects/contacts/batch/read`, { method: 'POST', headers: hsH(key), body: JSON.stringify({ properties: HS_PROPS, inputs: ids.slice(i, i + 100).map(id => ({ id })) }) }, 'HubSpot', { forbidden });
          for (const c of b.results || []) if (c.properties?.email) rows.push(hsRow(c.properties));
        }
        after = m.paging?.next?.after || null;
      } while (after);
    }
    return { headers, rows: rows.slice(0, MAX_CONTACT_ROWS), truncated, total: null };
  },

  async campaigns(key) {
    const since = Date.now() - 365 * 864e5;
    const rows = [];
    let after = null;
    for (let i = 0; i < 5; i++) {
      const j = await getJson(`${HS}/marketing/v3/emails?limit=100&includeStats=true&sort=-publishDate${after ? `&after=${encodeURIComponent(after)}` : ''}`, { headers: hsH(key) }, 'HubSpot', { forbidden: hsScope('content') });
      for (const e of j.results || []) {
        const c = e.stats?.counters || {};
        const sentAt = e.publishDate || e.publishedAt || e.updatedAt;
        if (!c.sent || (sentAt && Date.parse(sentAt) < since)) continue;
        rows.push([e.name || e.subject || 'Email', isoDate(sentAt), '', num(c.sent), num(c.delivered), num(c.open), num(c.click), num(c.unsubscribed), num(c.spamreport), num(c.bounce), '']);
      }
      after = j.paging?.next?.after || null;
      if (!after) break;
    }
    rows.sort((a, b) => String(b[1]).localeCompare(String(a[1])));
    return { headers: CAMPAIGN_HEADERS, rows };
  },
  async drafts(key) {
    const out = [];
    let after = null;
    for (let i = 0; i < 3 && out.length < MAX_DRAFTS; i++) {
      const j = await getJson(`${HS}/marketing/v3/emails?limit=100&sort=-updatedAt${after ? `&after=${encodeURIComponent(after)}` : ''}`, { headers: hsH(key) }, 'HubSpot', { forbidden: hsScope('content') });
      for (const e of j.results || []) {
        const st = hsStatus(e.state);
        if (!st || e.archived) continue;
        out.push({ id: String(e.id), name: e.name || e.subject || 'Email', subject: e.subject || '', status: st, sendAt: st === 'scheduled' ? (e.publishDate || null) : null, list: '', updatedAt: e.updatedAt || e.createdAt || null });
      }
      after = j.paging?.next?.after || null;
      if (!after) break;
    }
    return out.slice(0, MAX_DRAFTS);
  },

  async draft(key, id) {
    const e = await getJson(`${HS}/marketing/v3/emails/${encodeURIComponent(draftId(id))}`, { headers: hsH(key) }, 'HubSpot', { forbidden: hsScope('content') });
    const { html, preview } = hsHtml(e.content);
    if (!html) throw userError('That HubSpot email has no content yet. Add some, then check it.', 404);
    const st = hsStatus(e.state) || 'draft';
    return { id: String(e.id), name: e.name || e.subject || 'Email', subject: e.subject || '', previewText: preview || e.previewText || '', from: [e.from?.fromName, e.from?.replyTo ? `<${e.from.replyTo}>` : ''].filter(Boolean).join(' '), status: st, sendAt: st === 'scheduled' ? (e.publishDate || null) : null, list: '', listIds: [...(e.to?.contactIlsLists?.include || []), ...(e.to?.contactLists?.include || [])].map(String).slice(0, 10), ...bodyOf(html, '') };
  },
};

// ── One-click fixes: changes in the platform ─────────────────
// Only used once the member has switched on "Allow changes" for the
// connection (connections.js). Each one changes a draft, never a sent
// or scheduled email, and says what it did so it can be undone.
//
//   writes.suppress(key, { name, picked, listId }) → { id, name, added }
//       a new list (Klaviyo) or tag (Mailchimp) holding the contacts to leave out
//   writes.exclude(key, campaignId, id, name)      → { excluded, note }
//       keeps that list or tag out of the email
//   writes.subject(key, campaignId, subject)       → { previous, subject }
const notDraft = name => userError(`${name} only lets Sendwize change a draft. Unschedule the email in ${name}, try again, then schedule it.`, 409);

const klWrite = 'Your Klaviyo key can\'t make changes. In Klaviyo, create a private API key with Full access to Lists and Campaigns (Settings → API keys), then paste it under "Allow changes".';
klaviyo.writes = {
  async suppress(key, { name, picked }) {
    const ids = [...new Set(picked.map(p => p.id).filter(Boolean))];
    const l = await getJson(`${KL}/lists/`, { method: 'POST', headers: klH(key), body: JSON.stringify({ data: { type: 'list', attributes: { name } } }) }, 'Klaviyo', { forbidden: klWrite });
    const id = l?.data?.id;
    if (!id) throw userError('Klaviyo didn\'t create the list. Try again in a minute.', 502);
    for (let i = 0; i < ids.length; i += 1000) {
      await getJson(`${KL}/lists/${encodeURIComponent(id)}/relationships/profiles/`, { method: 'POST', headers: klH(key), body: JSON.stringify({ data: ids.slice(i, i + 1000).map(pid => ({ type: 'profile', id: pid })) }) }, 'Klaviyo', { forbidden: klWrite });
    }
    return { id, name, added: ids.length };
  },
  async exclude(key, campaignId, listId, name) {
    const j = await getJson(`${KL}/campaigns/${encodeURIComponent(draftId(campaignId))}/`, { headers: klH(key) }, 'Klaviyo', { forbidden: klScope });
    const a = j?.data?.attributes || {};
    if (klStatus(a.status) !== 'draft') return { excluded: false, note: `The email is scheduled, so Klaviyo won't let its audience change. Unschedule it, add "${name}" under Don't send to, then schedule it again.` };
    const included = a.audiences?.included || [], excluded = a.audiences?.excluded || [];
    if (excluded.includes(listId)) return { excluded: true };
    await getJson(`${KL}/campaigns/${encodeURIComponent(campaignId)}/`, { method: 'PATCH', headers: klH(key), body: JSON.stringify({ data: { type: 'campaign', id: campaignId, attributes: { audiences: { included, excluded: [...excluded, listId] } } } }) }, 'Klaviyo', { forbidden: klWrite });
    return { excluded: true };
  },
  async subject(key, campaignId, subject) {
    const j = await getJson(`${KL}/campaigns/${encodeURIComponent(draftId(campaignId))}/?include=campaign-messages`, { headers: klH(key) }, 'Klaviyo', { forbidden: klScope });
    if (klStatus(j?.data?.attributes?.status) !== 'draft') throw notDraft('Klaviyo');
    const msg = (j.included || []).find(x => x.type === 'campaign-message');
    if (!msg) throw userError('That Klaviyo campaign has no email in it yet.', 404);
    const c = klContent(msg.attributes);
    // Send the whole content back with the new subject, so nothing else is cleared
    const content = {};
    for (const k of ['subject', 'preview_text', 'from_email', 'from_label', 'reply_to_email', 'cc_email', 'bcc_email']) if (c[k] != null) content[k] = c[k];
    content.subject = subject;
    await getJson(`${KL}/campaign-messages/${encodeURIComponent(msg.id)}/`, { method: 'PATCH', headers: klH(key), body: JSON.stringify({ data: { type: 'campaign-message', id: msg.id, attributes: { content } } }) }, 'Klaviyo', { forbidden: klWrite });
    return { previous: c.subject || '', subject };
  },
};

const mcJ = key => ({ ...mcH(key), 'Content-Type': 'application/json' });
mailchimp.writes = {
  async suppress(key, { name, picked, listId }) {
    const lid = encodeURIComponent(draftId(listId));
    const emails = [...new Set(picked.map(p => p.email).filter(Boolean))];
    const seg = await getJson(`${mcBase(key)}/lists/${lid}/segments`, { method: 'POST', headers: mcJ(key), body: JSON.stringify({ name: name.slice(0, 100), static_segment: [] }) }, 'Mailchimp');
    if (!seg?.id) throw userError('Mailchimp didn\'t create the tag. Try again in a minute.', 502);
    let added = 0;
    for (let i = 0; i < emails.length; i += 500) {
      const r = await getJson(`${mcBase(key)}/lists/${lid}/segments/${seg.id}`, { method: 'POST', headers: mcJ(key), body: JSON.stringify({ members_to_add: emails.slice(i, i + 500) }) }, 'Mailchimp');
      added += r?.total_added ?? (r?.members_added || []).length;
    }
    return { id: String(seg.id), name: seg.name || name, added };
  },
  async exclude(key, campaignId, segId, name) {
    const cid = encodeURIComponent(draftId(campaignId));
    const c = await getJson(`${mcBase(key)}/campaigns/${cid}?fields=status,recipients`, { headers: mcH(key) }, 'Mailchimp');
    if (c.status !== 'save') return { excluded: false, note: `The email is scheduled, so Mailchimp won't let its recipients change. Unschedule it, add "Tags: contact is not tagged ${name}" to who it goes to, then schedule it again.` };
    const opts = c.recipients?.segment_opts || {};
    const conds = Array.isArray(opts.conditions) ? opts.conditions : [];
    // A saved segment or an "any of" match can't take another condition safely
    if (opts.saved_segment_id || (conds.length && opts.match && opts.match !== 'all')) {
      return { excluded: false, note: `This email already goes to a segment, so Sendwize didn't change who it goes to. In Mailchimp, add "Tags: contact is not tagged ${name}" to its recipients.` };
    }
    if (conds.some(x => x.field === 'static_segment' && x.op === 'static_not' && String(x.value) === String(segId))) return { excluded: true };
    const conditions = [...conds, { condition_type: 'StaticSegment', field: 'static_segment', op: 'static_not', value: Number(segId) }];
    await getJson(`${mcBase(key)}/campaigns/${cid}`, { method: 'PATCH', headers: mcJ(key), body: JSON.stringify({ recipients: { list_id: c.recipients?.list_id, segment_opts: { match: 'all', conditions } } }) }, 'Mailchimp');
    return { excluded: true };
  },
  async subject(key, campaignId, subject) {
    const cid = encodeURIComponent(draftId(campaignId));
    const c = await getJson(`${mcBase(key)}/campaigns/${cid}?fields=status,settings.subject_line,settings.from_name,settings.reply_to,settings.title`, { headers: mcH(key) }, 'Mailchimp');
    if (c.status !== 'save') throw notDraft('Mailchimp');
    const st = c.settings || {};
    // Mailchimp wants the From name and reply-to with any settings change
    await getJson(`${mcBase(key)}/campaigns/${cid}`, { method: 'PATCH', headers: mcJ(key), body: JSON.stringify({ settings: { subject_line: subject, from_name: st.from_name, reply_to: st.reply_to, title: st.title } }) }, 'Mailchimp');
    return { previous: st.subject_line || '', subject };
  },
};

hubspot.writes = {
  async subject(key, campaignId, subject) {
    const id = encodeURIComponent(draftId(campaignId));
    const e = await getJson(`${HS}/marketing/v3/emails/${id}`, { headers: hsH(key) }, 'HubSpot', { forbidden: hsScope('content') });
    if (hsStatus(e.state) !== 'draft') throw notDraft('HubSpot');
    await getJson(`${HS}/marketing/v3/emails/${id}`, { method: 'PATCH', headers: hsH(key), body: JSON.stringify({ subject }) }, 'HubSpot', { forbidden: hsScope('content') });
    return { previous: e.subject || '', subject };
  },
};

// Same names Audience read already maps without asking
export const CAMPAIGN_HEADERS = ['Campaign Name', 'Send Date', 'List', 'Recipients', 'Delivered', 'Unique Opens', 'Unique Clicks', 'Unsubscribes', 'Spam Complaints', 'Bounces', 'Revenue'];

export const PROVIDERS = { klaviyo, mailchimp, hubspot };

// How people responded to recent sends, for Campaign defence. Rates are
// against delivered (or sent). Flags use public mailbox-provider limits:
// Gmail and Yahoo ask senders to stay under 0.3% spam complaints.
export function responseSummary(campaigns, limit = 12) {
  const H = Object.fromEntries(CAMPAIGN_HEADERS.map((h, i) => [h, i]));
  const rate = (n, d) => (Number(d) > 0 && n !== '' && n != null ? Number(n) / Number(d) : null);
  return campaigns.rows.slice(0, limit).map(r => {
    const base = r[H.Delivered] || r[H.Recipients];
    const out = {
      name: r[H['Campaign Name']], sentAt: r[H['Send Date']] || null, list: r[H.List] || '',
      sent: r[H.Recipients] === '' ? null : r[H.Recipients],
      openRate: rate(r[H['Unique Opens']], base), clickRate: rate(r[H['Unique Clicks']], base),
      unsubRate: rate(r[H.Unsubscribes], base), complaintRate: rate(r[H['Spam Complaints']], base),
      bounceRate: rate(r[H.Bounces], r[H.Recipients]),
      revenue: r[H.Revenue] === '' ? null : r[H.Revenue],
    };
    const flags = [];
    if (out.complaintRate != null && out.complaintRate >= 0.003) flags.push({ level: 'high', text: 'Spam complaints at or above the 0.3% Gmail and Yahoo limit' });
    else if (out.complaintRate != null && out.complaintRate >= 0.001) flags.push({ level: 'medium', text: 'Spam complaints above 0.1%, the level mailbox providers ask senders to stay under' });
    if (out.unsubRate != null && out.unsubRate >= 0.005) flags.push({ level: 'medium', text: 'Unsubscribes above 0.5%, a sign people didn\'t expect this email' });
    if (out.bounceRate != null && out.bounceRate >= 0.02) flags.push({ level: 'medium', text: 'Bounces above 2%, which points to old or unconfirmed addresses' });
    out.flags = flags;
    return out;
  });
}
