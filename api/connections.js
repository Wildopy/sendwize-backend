// ─────────────────────────────────────────────────────────────
// SENDWIZE — connections.js v1.3 (Dec 2026)
// v1.3b: next-sends (the dashboard's "Your next sends": everything scheduled
//       in the next 7 days, each with Go, Fix first or Hold, see
//       _next-sends.js). presend takes the email's sourceRef and saves its
//       list and page parts so the dashboard can show the whole call.
// v1.3: one-click fixes from the pre-send check. Changes are off until
//       the member switches on "Allow changes" for a connection (opt-in,
//       per platform, can be switched off at any time).
//   POST ?action=allow-write  { provider, allow, apiKey? }
//                       → turns changes on or off. apiKey replaces the saved
//                         key (Klaviyo needs a key with full access to Lists
//                         and Campaigns; read-only keys can't make changes)
//   POST ?action=fix-suppress { provider, id, groups: { unconsented, dead } }
//                       → pulls the email's list fresh, picks the contacts
//                         List health would flag (_suppress.js), saves them
//                         as a new list (Klaviyo) or tag (Mailchimp) and
//                         keeps it out of the draft
//   POST ?action=fix-subject  { provider, id, subject }
//                       → puts a new subject line on the draft; answers with
//                         the previous one so the page can undo
//   Connections fields, new: WriteAccess (checkbox), WriteSince (date time),
//   LastWrite (long text: what the last fix changed)
// v1.2: plan tiers. Starter connects one email platform at a time (403
//       upgrade_required for a second); status says how many the plan allows.
// v1.1: drafts-all (every platform in one list), list names on draft,
//       presend (the list and linked pages, with one call for the send)
// Connect Klaviyo or Mailchimp with a read-only API key (HubSpot with a
// private app token), then pull
// contacts (List health), campaign results (Audience read) and how
// people responded to recent sends (Campaign defence) without exporting
// CSVs. Pulled data comes back shaped like the platform's own export and
// goes through the same analysis as an upload. Nothing is stored except
// the encrypted key.
//
//   GET  ?action=status                          → connected platforms
//   POST ?action=connect    { provider, apiKey } → checks the key, saves it encrypted
//   POST ?action=disconnect { provider }         → deletes the saved key
//   GET  ?action=lists      provider             → lists / audiences
//   POST ?action=pull-contacts  { provider, listId } → { headers, rows, truncated }
//   POST ?action=pull-campaigns { provider }         → { headers, rows }
//   GET  ?action=responses  [provider]           → recent sends with rates and flags
//   GET  ?action=drafts     provider             → emails not sent yet (drafts and
//                                                  scheduled), each with its last
//                                                  Copy Checker answer, if any
//   GET  ?action=drafts-all                      → the same, from every connected platform
//   POST ?action=draft      { provider, id }     → one email as text for the Copy Checker
//                                                  (with its list's name where it can be found)
//   POST ?action=presend    { listName, links, copy, copyCall }
//                                                → who it goes to (the list's latest List
//                                                  health check) and the linked landing
//                                                  pages (page scan), plus one call for the
//                                                  send. Logic in _presend.js
//   GET  ?action=next-sends                      → emails scheduled in the next 7 days
//                                                  on every connected platform, each
//                                                  with one call for the send
//   GET  ?action=send-watch (cron)               → emails each member has scheduled
//                                                  in the next 30 hours without a Go
//                                                  get one reminder email per member
//
// Pre-send checks are matched to the email by AI_Compliance_Checks.SourceRef
// ("mailchimp:<campaign id>"), which analyze-copy writes when the Copy
// Checker ran on a pulled email. Without that field the list still works,
// matched by the check's name instead.
//
// Airtable table: Connections
//   UserID, Provider, KeyEnc (long text), KeyMask, Account, ConnectedAt,
//   LastUsedAt
//          AI_Compliance_Checks: SourceRef (single line text), new
// Env: CONNECTIONS_SECRET (recommended; falls back to INTERNAL_API_SECRET)
// ─────────────────────────────────────────────────────────────

import { atFetch } from './_airtable.js';
import { setCors } from './_cors.js';
import { requireAuth, requireInternal, memberTier, CORS_HEADERS } from './_auth.js';
import { connectionCap, upgradeBody, tiersOn } from './_plans.js';
import { checkLimit } from './_limits.js';
import { PROVIDERS, sealKey, openKey, maskKey, responseSummary, draftOrder } from './_esp.js';
import { sendCall } from './_send-call.js';
import { sendEmail, emailLayout, escHtml, memberEmail } from './_email.js';
import { scanCampaignPages } from './_page-scan.js';
import { PRESEND_VERSION, pickLandingLinks, audienceSummary, pagesSummary, presendCall, sameListName } from './_presend.js';
import { nextSends, loadParts, saveParts, validRef } from './_next-sends.js';
import { contactsFromPull, pickSuppress, consentMonthsFrom, suppressListName, cleanSubject, PULL_MAPPING } from './_suppress.js';

const TABLE = 'Connections';
const esc = s => String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const nowIso = () => new Date().toISOString();
// Campaign defence asks for recent sends each time a live case file opens:
// keep them for 10 minutes per warm function so that doesn't use up pulls
const RESP_CACHE = new Map();
const RESP_TTL_MS = 10 * 60 * 1000;

function ctx() {
  const base = `https://api.airtable.com/v0/${process.env.BASE_ID}`;
  const token = process.env.AIRTABLE_TOKEN;
  return { base, h: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}
const setupError = () => Object.assign(new Error('Connections need a "Connections" table in Airtable with the fields UserID, Provider, KeyEnc, KeyMask, Account, ConnectedAt, LastUsedAt.'), { setup: true });

async function findAll(userId) {
  const c = ctx();
  const r = await atFetch(`${c.base}/${TABLE}?filterByFormula=${encodeURIComponent(`{UserID}='${esc(userId)}'`)}&maxRecords=20`, { headers: c.h });
  if (r.status === 404 || r.status === 403 || r.status === 422) throw setupError();
  if (!r.ok) throw new Error(`Airtable ${r.status}`);
  return (await r.json()).records || [];
}
async function findOne(userId, provider) {
  return (await findAll(userId)).find(x => x.fields.Provider === provider) || null;
}
const view = rec => ({ provider: rec.fields.Provider, name: PROVIDERS[rec.fields.Provider]?.name || rec.fields.Provider, account: rec.fields.Account || '', keyMask: rec.fields.KeyMask || '', connectedAt: rec.fields.ConnectedAt || null, lastUsedAt: rec.fields.LastUsedAt || null,
  write: !!rec.fields.WriteAccess, writeSince: rec.fields.WriteSince || null, canWrite: Object.keys(PROVIDERS[rec.fields.Provider]?.writes || {}) });

function providerOf(raw) {
  const p = String(raw || '').toLowerCase();
  if (!PROVIDERS[p]) throw Object.assign(new Error('Choose Klaviyo, Mailchimp or HubSpot.'), { userFacing: true, status: 400 });
  return p;
}

// Opens the saved key for a member's platform and records the use
async function keyFor(userId, provider) {
  const rec = await findOne(userId, provider);
  if (!rec) throw Object.assign(new Error(`Connect ${PROVIDERS[provider].name} first.`), { userFacing: true, status: 404 });
  let key;
  try { key = openKey(rec.fields.KeyEnc); } catch { throw Object.assign(new Error(`Your ${PROVIDERS[provider].name} connection needs reconnecting.`), { userFacing: true, status: 409 }); }
  const c = ctx();
  atFetch(`${c.base}/${TABLE}/${rec.id}`, { method: 'PATCH', headers: c.h, body: JSON.stringify({ fields: { LastUsedAt: nowIso() } }) }).catch(() => {});
  return key;
}

async function handleConnect(req, res, userId, auth) {
  const provider = providerOf(req.body?.provider);
  const P = PROVIDERS[provider];
  const key = String(req.body?.apiKey || '').trim();
  if (!key) return res.status(400).json({ error: `Paste your ${P.name} API key.` });
  if (!P.checkFormat(key)) return res.status(400).json({ error: `That doesn't look like a ${P.name} API key. ${P.keyHint}` });
  // Plan cap: Starter connects one platform (replacing its own key is fine)
  if (tiersOn()) {
    const tier = await memberTier(auth);
    const cap = connectionCap(tier);
    let others = [];
    try { others = (await findAll(userId)).filter(x => x.fields.Provider !== provider); } catch (e) { if (!e.setup) throw e; }
    if (others.length >= cap) {
      const names = others.map(x => PROVIDERS[x.fields.Provider]?.name || x.fields.Provider).join(' and ');
      return res.status(403).json({ ...upgradeBody('connections', tier),
        error: `Your plan connects ${cap} email platform${cap === 1 ? '' : 's'}, and ${names} is already connected. Disconnect it first, or move to Pro to connect all three.` });
    }
  }
  const { account } = await P.verify(key);

  const c = ctx();
  const fields = { UserID: userId, Provider: provider, KeyEnc: sealKey(key), KeyMask: maskKey(key), Account: String(account).slice(0, 120), ConnectedAt: nowIso() };
  const existing = await findOne(userId, provider);
  // A new key starts read-only again: changes are switched on separately
  if (existing?.fields?.WriteAccess) fields.WriteAccess = false;
  const r = existing
    ? await atFetch(`${c.base}/${TABLE}/${existing.id}`, { method: 'PATCH', headers: c.h, body: JSON.stringify({ fields }) })
    : await atFetch(`${c.base}/${TABLE}`, { method: 'POST', headers: c.h, body: JSON.stringify({ fields }) });
  if (r.status === 422) throw setupError();
  if (!r.ok) throw new Error(`Airtable ${r.status}`);
  return res.json({ success: true, connection: view(await r.json()) });
}

async function handleDisconnect(req, res, userId) {
  const provider = providerOf(req.body?.provider);
  const rec = await findOne(userId, provider);
  if (rec) {
    const c = ctx();
    const r = await atFetch(`${c.base}/${TABLE}/${rec.id}`, { method: 'DELETE', headers: c.h });
    if (!r.ok) throw new Error(`Airtable ${r.status}`);
    RESP_CACHE.delete(`${userId}:${provider}`);
  }
  return res.json({ success: true });
}


// ── Pre-send checks ──────────────────────────────────────────
const APP_URL = 'https://sendwize-backend.vercel.app';
// The name the Copy Checker saves a pulled email under (kept in step with
// ai-checker.html), used to match checks saved before SourceRef existed
export const checkName = (provider, d) => `${PROVIDERS[provider]?.name || provider}: ${d.name || d.subject || 'Email'}`.slice(0, 120);

// Latest Copy Checker answer for each of the member's pulled emails
async function lastChecks(userId, provider) {
  const c = ctx();
  const get = async formula => {
    const url = `${c.base}/AI_Compliance_Checks?filterByFormula=${encodeURIComponent(formula)}&pageSize=100&sort%5B0%5D%5Bfield%5D=CheckDate&sort%5B0%5D%5Bdirection%5D=desc`;
    const r = await atFetch(url, { headers: c.h });
    if (!r.ok) return null;
    return (await r.json()).records || [];
  };
  const name = PROVIDERS[provider].name;
  const recs = (await get(`AND({UserID}='${esc(userId)}',OR(FIND('${esc(provider)}:',{SourceRef}&'')=1,FIND('${esc(name)}: ',{FileName}&'')=1))`))
    ?? (await get(`AND({UserID}='${esc(userId)}',FIND('${esc(name)}: ',{FileName}&'')=1)`)) ?? [];
  const byRef = new Map(), byName = new Map();
  for (const r of recs) {
    const f = r.fields || {};
    let violations = [];
    try { violations = JSON.parse(f.Analysis || '{}').violations || []; } catch {}
    const call = sendCall(violations);
    const v = { checkId: r.id, call: call.verdict, label: call.label, checkedAt: r.createdTime || f.CheckDate || null };
    // Newest first, so the first one seen wins
    if (f.SourceRef && !byRef.has(f.SourceRef)) byRef.set(f.SourceRef, v);
    if (f.FileName && !byName.has(f.FileName)) byName.set(f.FileName, v);
  }
  return d => byRef.get(`${provider}:${d.id}`) || byName.get(checkName(provider, d)) || null;
}

async function draftsWithChecks(userId, provider, key) {
  const drafts = (await PROVIDERS[provider].drafts(key)).sort(draftOrder);
  let match = () => null;
  try { match = await lastChecks(userId, provider); } catch (e) { console.warn('[connections] last checks:', e.message); }
  return drafts.map(d => ({ ...d, checkName: checkName(provider, d), lastCheck: match(d) }));
}

// The list's latest List health check, matched by name (any case)
async function presendAudience(userId, listName) {
  if (!listName) return audienceSummary(null, { listName });
  const c = ctx();
  const url = `${c.base}/List_Intelligence_Checks?filterByFormula=${encodeURIComponent(`AND({UserID}='${esc(userId)}',LOWER(TRIM({ListName}))='${esc(listName.toLowerCase())}')`)}&maxRecords=1&sort%5B0%5D%5Bfield%5D=CheckDate&sort%5B0%5D%5Bdirection%5D=desc`;
  const r = await atFetch(url, { headers: c.h });
  if (!r.ok) { console.warn('[presend] list check lookup', r.status); return audienceSummary(null, { listName }); }
  const rec = ((await r.json()).records || []).find(x => sameListName(x.fields?.ListName, listName));
  return audienceSummary(rec ? rec.fields : null, { listName });
}

// ── One-click fixes (changes in the platform, opt-in) ────────
const writeOffError = name => Object.assign(new Error(`Changes in ${name} are switched off. Switch on "Allow changes" for ${name} first.`), { userFacing: true, status: 403, code: 'write_off' });
const writeSetupError = () => Object.assign(new Error('One-click fixes need three new fields in the Airtable Connections table: WriteAccess (checkbox), WriteSince (date time) and LastWrite (long text).'), { setup: true });

async function writeKeyFor(userId, provider) {
  const rec = await findOne(userId, provider);
  if (!rec) throw Object.assign(new Error(`Connect ${PROVIDERS[provider].name} first.`), { userFacing: true, status: 404 });
  if (!rec.fields.WriteAccess) throw writeOffError(PROVIDERS[provider].name);
  return { rec, key: await keyFor(userId, provider) };
}
// What the last fix changed, kept on the connection for the member's record
function noteWrite(rec, text) {
  const c = ctx();
  return atFetch(`${c.base}/${TABLE}/${rec.id}`, { method: 'PATCH', headers: c.h, body: JSON.stringify({ fields: { LastWrite: `${nowIso()} ${text}`.slice(0, 2000) } }) }).catch(() => {});
}

async function handleAllowWrite(req, res, userId) {
  const provider = providerOf(req.body?.provider);
  const P = PROVIDERS[provider];
  if (!P.writes) return res.status(400).json({ error: `Sendwize can't make changes in ${P.name} yet.` });
  const allow = req.body?.allow === true || req.body?.allow === 'true';
  const rec = await findOne(userId, provider);
  if (!rec) return res.status(404).json({ error: `Connect ${P.name} first.` });
  const fields = { WriteAccess: allow, WriteSince: allow ? nowIso() : null };
  const apiKey = String(req.body?.apiKey || '').trim();
  if (allow && apiKey) {
    if (!P.checkFormat(apiKey)) return res.status(400).json({ error: `That doesn't look like a ${P.name} API key. ${P.keyHint}` });
    const { account } = await P.verify(apiKey);
    Object.assign(fields, { KeyEnc: sealKey(apiKey), KeyMask: maskKey(apiKey), Account: String(account).slice(0, 120) });
  }
  const c = ctx();
  const r = await atFetch(`${c.base}/${TABLE}/${rec.id}`, { method: 'PATCH', headers: c.h, body: JSON.stringify({ fields }) });
  if (r.status === 422) throw writeSetupError();
  if (!r.ok) throw new Error(`Airtable ${r.status}`);
  return res.json({ success: true, connection: view(await r.json()) });
}

// Members' earlier opt-outs (List health's register), as email hashes
async function optoutKeys(userId) {
  const c = ctx();
  const keys = new Set();
  const r = await atFetch(`${c.base}/List_Optouts?filterByFormula=${encodeURIComponent(`{UserID}='${esc(userId)}'`)}&pageSize=60&fields%5B%5D=Hashes`, { headers: c.h });
  if (!r.ok) return null;
  for (const rec of (await r.json()).records || []) for (const k of String(rec.fields?.Hashes || '').split(',')) if (k.length === 12) keys.add(k);
  return keys;
}
async function listCheckFields(userId, listName) {
  if (!listName) return null;
  const c = ctx();
  const url = `${c.base}/List_Intelligence_Checks?filterByFormula=${encodeURIComponent(`AND({UserID}='${esc(userId)}',LOWER(TRIM({ListName}))='${esc(listName.toLowerCase())}')`)}&maxRecords=1&sort%5B0%5D%5Bfield%5D=CheckDate&sort%5B0%5D%5Bdirection%5D=desc`;
  const r = await atFetch(url, { headers: c.h });
  if (!r.ok) return null;
  return ((await r.json()).records || [])[0]?.fields || null;
}

async function handleFixSuppress(req, res, userId, auth) {
  const provider = providerOf(req.body?.provider);
  const P = PROVIDERS[provider];
  if (!P.writes?.suppress || !PULL_MAPPING[provider]) return res.status(400).json({ error: `Leaving contacts out in one click works with Klaviyo and Mailchimp. In ${P.name}, use the list's suppression settings.` });
  const { rec, key } = await writeKeyFor(userId, provider);
  if (!(await checkLimit(req, res, auth, 'esp_pull'))) return;
  const g = req.body?.groups || {};
  const groups = { unconsented: g.unconsented !== false, dead: g.dead !== false };
  if (!groups.unconsented && !groups.dead) return res.status(400).json({ error: 'Choose at least one group to leave out.' });

  const email = await P.draft(key, req.body?.id);
  // A scheduled email still gets the list or tag; exclude() then says
  // how to add it, since platforms won't change a scheduled email
  // The email's lists (Klaviyo audiences can be segments: only lists can be pulled)
  const lists = await P.lists(key);
  const ids = (email.listIds || []).filter(id => lists.some(l => String(l.id) === String(id))).slice(0, 3);
  if (!ids.length) return res.status(400).json({ error: `${P.name} didn't say which list this email goes to, or it goes to a segment. Leave the contacts out from List health instead.` });
  const listName = lists.find(l => String(l.id) === String(ids[0]))?.name || email.list || '';

  // Pull every list the email goes to, within one time budget
  const deadline = Date.now() + 38000;
  const pull = { headers: null, rows: [], ids: [] };
  let truncated = false;
  for (const id of ids) {
    if (Date.now() > deadline) { truncated = true; break; }
    const p = await P.contacts(key, id, { deadline });
    pull.headers = p.headers; pull.rows.push(...p.rows);
    if (p.ids) pull.ids.push(...p.ids); else pull.ids.push(...p.rows.map(() => null));
    truncated = truncated || p.truncated;
  }
  const { contacts, mapping } = contactsFromPull(provider, pull);
  const [check, keys] = await Promise.all([listCheckFields(userId, listName).catch(() => null), optoutKeys(userId).catch(() => null)]);
  const pick = pickSuppress(contacts, { mapping, consentMonths: consentMonthsFrom(check), optoutKeys: keys, groups });
  const base = { success: true, provider, listName, checked: pick.total, count: pick.count, reasons: pick.reasons, consentMonths: pick.consentMonths, truncated };
  if (!pick.count) return res.json({ ...base, made: null, excluded: false, note: `Nobody on ${listName ? `"${listName}"` : 'this list'} needs leaving out.` });

  const name = suppressListName(listName);
  const made = await P.writes.suppress(key, { name, picked: pick.picked, listId: ids[0] });
  let ex = { excluded: false, note: null };
  try { ex = await P.writes.exclude(key, email.id, made.id, made.name); }
  catch (e) { if (!e.userFacing) throw e; ex = { excluded: false, note: `The ${provider === 'klaviyo' ? 'list' : 'tag'} "${made.name}" was made, but ${P.name} wouldn't change the email: ${e.message}` }; }
  noteWrite(rec, `Left out ${made.added} contacts of "${listName}" as "${made.name}"${ex.excluded ? ` and kept them out of "${email.name}"` : ''}.`);
  return res.json({ ...base, made, excluded: ex.excluded, note: ex.note, emailName: email.name });
}

async function handleFixSubject(req, res, userId) {
  const provider = providerOf(req.body?.provider);
  const P = PROVIDERS[provider];
  if (!P.writes?.subject) return res.status(400).json({ error: `Sendwize can't change subject lines in ${P.name} yet.` });
  const s = cleanSubject(req.body?.subject);
  if (s.error) return res.status(400).json({ error: s.error });
  const { rec, key } = await writeKeyFor(userId, provider);
  const out = await P.writes.subject(key, req.body?.id, s.subject);
  noteWrite(rec, `Subject of ${provider}:${req.body?.id} changed from "${out.previous}" to "${out.subject}".`);
  return res.json({ success: true, provider, name: P.name, ...out });
}

// Daily: anything scheduled to send in the next 30 hours that has no Go
const WATCH_HOURS = 30;
async function sendWatch(res) {
  const c = ctx();
  const conns = [];
  let offset = '';
  do {
    const r = await atFetch(`${c.base}/${TABLE}?pageSize=100${offset ? `&offset=${offset}` : ''}`, { headers: c.h });
    if (!r.ok) return res.json({ success: true, members: 0, note: `Connections table not readable (${r.status})` });
    const d = await r.json();
    conns.push(...(d.records || []));
    offset = d.offset || '';
  } while (offset && conns.length < 1000);

  const deadline = Date.now() + 50000;
  const now = Date.now(), until = now + WATCH_HOURS * 3600e3;
  const byUser = new Map();
  for (const rec of conns) {
    const f = rec.fields || {};
    if (!f.UserID || !PROVIDERS[f.Provider]) continue;
    if (!byUser.has(f.UserID)) byUser.set(f.UserID, []);
    byUser.get(f.UserID).push(rec);
  }
  const report = { members: byUser.size, emailed: 0, skipped: 0, errors: 0 };
  const queue = [...byUser.entries()];
  const worker = async () => {
    while (queue.length && Date.now() < deadline) {
      const [userId, recs] = queue.shift();
      try {
        const due = [];
        for (const rec of recs) {
          const provider = rec.fields.Provider;
          let key; try { key = openKey(rec.fields.KeyEnc); } catch { continue; }
          const list = await draftsWithChecks(userId, provider, key).catch(() => []);
          for (const d of list) {
            const t = Date.parse(d.sendAt || '');
            if (d.status !== 'scheduled' || !(t > now && t <= until)) continue;
            if (d.lastCheck?.call === 'go') continue;
            due.push({ ...d, provider: PROVIDERS[provider].name });
          }
        }
        if (!due.length) { report.skipped++; continue; }
        const who = await memberEmail(userId);
        if (!who?.email) { report.skipped++; continue; }
        const r = await sendEmail({ to: who.email, ...watchEmail(due, userId) });
        if (r.sent) report.emailed++; else report.skipped++;
      } catch (e) { report.errors++; console.warn('[send-watch]', e.message); }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  report.unfinished = queue.length;
  return res.json({ success: true, ...report });
}

function watchEmail(due, userId) {
  const when = s => new Date(s).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
  const state = d => (!d.lastCheck ? 'Not checked yet' : `${d.lastCheck.label} when last checked`);
  const rows = due.slice(0, 12).map(d => `<tr><td style="padding:8px 10px;border-bottom:1px solid #eee"><strong>${escHtml(d.name)}</strong><br><span style="color:#777;font-size:13px">${escHtml(d.provider)} · sends ${escHtml(when(d.sendAt))}</span></td><td style="padding:8px 10px;border-bottom:1px solid #eee;white-space:nowrap;color:${d.lastCheck ? '#b45309' : '#555'};font-weight:600">${escHtml(state(d))}</td></tr>`).join('');
  const n = due.length;
  return {
    subject: `${n} email${n === 1 ? '' : 's'} sending soon without a Go from Sendwize`,
    html: emailLayout({
      heading: `${n === 1 ? 'An email is' : `${n} emails are`} about to send`,
      bodyHtml: `<p style="margin:0 0 14px;color:#444;font-size:14px">These are scheduled in the next ${WATCH_HOURS} hours and haven't had a Go on the copy. Open the Copy Checker, choose <strong>Check an email before it sends</strong>, and check each one. It takes about a minute.</p><table style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>${n > 12 ? `<p style="color:#777;font-size:13px">And ${n - 12} more.</p>` : ''}`,
      ctaText: 'Check them now', ctaUrl: `${APP_URL}/ai-checker.html?userId=${encodeURIComponent(userId)}&drafts=1`,
      footnote: 'You get this because an email platform is connected to Sendwize. Not legal advice.',
    }),
  };
}

export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;
  try {
    if (action === 'send-watch') {
      if (!(await requireInternal(req, res))) return;
      return await sendWatch(res);
    }
    const auth = await requireAuth(req, res);
    if (!auth) return;
    const userId = req.query.userId || req.body?.userId;
    if (!userId) return res.status(400).json({ error: 'Missing userId' });

    if (req.method === 'GET' && action === 'status') {
      const cap = tiersOn() ? connectionCap(await memberTier(auth)) : 3;
      try { return res.json({ success: true, connections: (await findAll(userId)).map(view), cap }); }
      catch (e) { if (e.setup) return res.json({ success: true, connections: [], setupRequired: true }); throw e; }
    }
    if (req.method === 'POST' && action === 'connect') return await handleConnect(req, res, userId, auth);
    if (req.method === 'POST' && action === 'disconnect') return await handleDisconnect(req, res, userId);
    if (req.method === 'POST' && action === 'allow-write') return await handleAllowWrite(req, res, userId);
    if (req.method === 'POST' && action === 'fix-suppress') return await handleFixSuppress(req, res, userId, auth);
    if (req.method === 'POST' && action === 'fix-subject') return await handleFixSubject(req, res, userId);

    if (req.method === 'GET' && action === 'lists') {
      const provider = providerOf(req.query.provider);
      return res.json({ success: true, lists: await PROVIDERS[provider].lists(await keyFor(userId, provider)) });
    }
    if (req.method === 'POST' && (action === 'pull-contacts' || action === 'pull-campaigns')) {
      if (!(await checkLimit(req, res, auth, 'esp_pull'))) return;
      const provider = providerOf(req.body?.provider);
      const key = await keyFor(userId, provider);
      if (action === 'pull-campaigns') {
        const out = await PROVIDERS[provider].campaigns(key);
        return res.json({ success: true, provider, ...out });
      }
      const listId = String(req.body?.listId || '');
      if (!/^[A-Za-z0-9_-]{2,40}$/.test(listId)) return res.status(400).json({ error: 'Choose a list' });
      const { ids, ...out } = await PROVIDERS[provider].contacts(key, listId);
      return res.json({ success: true, provider, ...out });
    }
    if (req.method === 'GET' && action === 'drafts') {
      const provider = providerOf(req.query.provider);
      const key = await keyFor(userId, provider);
      return res.json({ success: true, provider, name: PROVIDERS[provider].name, drafts: await draftsWithChecks(userId, provider, key) });
    }
    // Every connected platform's unsent emails in one list, soonest first
    if (req.method === 'GET' && (action === 'drafts-all' || action === 'next-sends')) {
      let conns = [];
      try { conns = await findAll(userId); } catch (e) {
        if (!e.setup) throw e;
        return res.json({ success: true, setupRequired: true, connections: [], drafts: [], errors: [], ...(action === 'next-sends' ? nextSends([]) : {}) });
      }
      const errors = [];
      const lists = await Promise.all(conns.filter(r => PROVIDERS[r.fields.Provider]).map(async r => {
        const provider = r.fields.Provider;
        try {
          const key = await keyFor(userId, provider);
          return (await draftsWithChecks(userId, provider, key)).map(d => ({ ...d, provider, providerName: PROVIDERS[provider].name }));
        } catch (e) { errors.push({ provider, name: PROVIDERS[provider].name, error: e.userFacing ? e.message : `Couldn't read ${PROVIDERS[provider].name} just now.` }); return []; }
      }));
      const drafts = lists.flat().sort(draftOrder);
      if (action === 'drafts-all') return res.json({ success: true, connections: conns.map(view), drafts, errors });
      // The dashboard's "Your next sends"
      const saved = await loadParts(userId, drafts.filter(d => d.status === 'scheduled').map(d => `${d.provider}:${d.id}`).slice(0, 60));
      return res.json({ success: true, connections: conns.map(view), errors, ...nextSends(drafts, saved) });
    }
    if (req.method === 'POST' && action === 'draft') {
      if (!(await checkLimit(req, res, auth, 'esp_pull'))) return;
      const provider = providerOf(req.body?.provider);
      const key = await keyFor(userId, provider);
      const email = await PROVIDERS[provider].draft(key, req.body?.id);
      // Klaviyo and HubSpot give list ids, not names: look the names up so
      // the pre-send check can find the list's List health check
      if (!email.list && email.listIds?.length && PROVIDERS[provider].lists) {
        try {
          const all = await PROVIDERS[provider].lists(key);
          const names = email.listIds.map(id => all.find(l => String(l.id) === String(id))?.name).filter(Boolean);
          if (names.length) { email.list = names[0]; email.lists = names; }
        } catch (e) { console.warn('[connections] list names:', e.message); }
      }
      return res.json({ success: true, provider, name: PROVIDERS[provider].name, sourceRef: `${provider}:${email.id}`, checkName: checkName(provider, email), email });
    }
    // The rest of the pre-send check: who it goes to and the pages it links to
    if (req.method === 'POST' && action === 'presend') {
      const listName = String(req.body?.listName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const picked = pickLandingLinks(Array.isArray(req.body?.links) ? req.body.links.slice(0, 60) : []);
      const audience = await presendAudience(userId, listName);
      let scan = null;
      if (picked.length && (await checkLimit(req, res, auth, 'campaign_build'))) {
        const copy = String(req.body?.copy || '').slice(0, 6000);
        scan = await scanCampaignPages(picked, { campaignCopy: copy }).catch(e => { console.warn('[presend] page scan:', e.message); return null; });
      } else if (picked.length && res.headersSent) return;
      const pages = pagesSummary(scan, picked);
      const copyCall = ['go', 'fix_first', 'hold'].includes(req.body?.copyCall) ? req.body.copyCall : null;
      // A pulled email: keep the list and page parts for "Your next sends"
      if (validRef(req.body?.sourceRef)) await saveParts(userId, req.body.sourceRef, { audience, pages });
      return res.json({ success: true, version: PRESEND_VERSION, audience, pages, call: presendCall({ copyCall, audience, pages }) });
    }
    if (req.method === 'GET' && action === 'responses') {
      let conns = [];
      try { conns = await findAll(userId); } catch (e) { if (!e.setup) throw e; }
      const rec = req.query.provider ? conns.find(x => x.fields.Provider === req.query.provider) : conns[0];
      if (!rec || !PROVIDERS[rec.fields.Provider]) return res.json({ success: true, connected: false, sends: [] });
      const provider = rec.fields.Provider;
      const ck = `${userId}:${provider}`, hit = RESP_CACHE.get(ck);
      if (hit && Date.now() - hit.at < RESP_TTL_MS) return res.json(hit.body);
      if (!(await checkLimit(req, res, auth, 'esp_pull'))) return;
      const campaigns = await PROVIDERS[provider].campaigns(await keyFor(userId, provider));
      const body = { success: true, connected: true, provider, name: PROVIDERS[provider].name, sends: responseSummary(campaigns, 30) };
      RESP_CACHE.set(ck, { at: Date.now(), body });
      return res.json(body);
    }
    return res.status(400).json({ error: 'Unknown action. Use status, connect, disconnect, lists, pull-contacts, pull-campaigns, responses, drafts, drafts-all, next-sends, draft, presend, allow-write, fix-suppress or fix-subject.' });
  } catch (e) {
    if (e.setup) return res.status(503).json({ error: e.message, code: 'setup_required' });
    if (e.userFacing) return res.status(e.status || 400).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
    console.error('connections.js error:', e);
    return res.status(500).json({ error: `Connection error: ${String(e.message || e).slice(0, 200)}` });
  }
}
