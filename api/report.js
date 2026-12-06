// ─────────────────────────────────────────────────────────────
// SENDWIZE — report.js v1.0
// The audit log behind the monthly report (public/report.html): every
// finding raised, fixed or dismissed, every send-day verdict, copy check,
// site sweep, list check and campaign approval, newest first, read
// straight from the records each tool already keeps.
//
//   GET ?action=audit                 JSON { events: [...] }
//   GET ?action=audit&format=csv      the same as a CSV download
//   optional &from=YYYY-MM-DD&to=YYYY-MM-DD
//
// v1.1 Evidence vault (public/evidence-vault.html, records shaped in _vault.js):
//   GET  ?action=vault [&q=&from=&to=&kind=]   every record that shows a check
//                                              was done, newest first, each sealed
//   POST ?action=pack  { ids[] } or { q, from, to, kind }
//                                            → the defence pack: each item in full,
//                                              the findings raised and what was done
//                                              about them, evidence confirmed, and a
//                                              fingerprint over every item's seal.
//   Each pack is logged in Evidence_Packs (UserID, CreatedAt, Scope,
//   ItemCount, Fingerprint) when that table exists; without it the pack
//   is still built and says it wasn't logged.
//
// Each source is best effort: a table that is missing or fails is left
// out and named in `skipped`, so one problem never empties the log.
// Works inside a client workspace like every other endpoint.
// ─────────────────────────────────────────────────────────────
import { atFetch, fq } from './_airtable.js';
import { requireAuth, isRecordId, CORS_HEADERS } from './_auth.js';
import { VAULT_TABLES, vaultItem, fixView, certView, matches, packFingerprint } from './_vault.js';

const MAX_PER_SOURCE = 500;

async function rows(table, userId) {
  const out = [];
  let offset = '';
  do {
    const url = `https://api.airtable.com/v0/${process.env.BASE_ID}/${encodeURIComponent(table)}?filterByFormula=${encodeURIComponent(`{UserID}=${fq(userId)}`)}&pageSize=100${offset ? `&offset=${offset}` : ''}`;
    const r = await atFetch(url, { headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` } });
    if (!r.ok) throw new Error(`${table}: Airtable ${r.status}`);
    const d = await r.json();
    out.push(...(d.records || []));
    offset = d.offset || '';
  } while (offset && out.length < MAX_PER_SOURCE);
  return out;
}

const day = v => { const s = String(v || ''); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : ''; };
const nice = s => { s = String(s || '').replace(/_/g, ' ').trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
const DISMISS = { not_applicable: 'not applicable to the business', false_positive: 'Sendwize got it wrong', accepted_risk: 'risk accepted (still counted as open)' };
const DONE_BY = { improved_on_rerun: 'confirmed by re-running the check', verified: 'confirmed by re-running the check', manual: 'marked fixed by hand', claims_bank: 'answered in Claims watched' };

// One source = a table and how its rows become events
const SOURCES = {
  fixes: { table: 'Compliance_Fixes', events: r => {
    const f = r.fields, what = nice(f.FixType), sev = f.Severity ? ` (${f.Severity})` : '', ev = [];
    const detail = String(f.Description || '').slice(0, 300);
    ev.push({ date: day(f.CreatedDate) || day(r.createdTime), area: f.Tool || 'Finding', event: 'Finding raised', item: what + sev, detail });
    if (f.Status === 'completed') ev.push({ date: day(f.CompletedDate), area: f.Tool || 'Finding', event: 'Finding fixed', item: what + sev, detail: DONE_BY[f.CompletionSource] || 'marked fixed' });
    if (f.Status === 'dismissed') ev.push({ date: day(f.DismissedDate), area: f.Tool || 'Finding', event: 'Finding dismissed', item: what + sev, detail: DISMISS[f.DismissReason] || 'no reason given' });
    return ev;
  } },
  verdicts: { table: 'Send_Verdicts', events: r => [{ date: day(r.fields.CreatedAt), area: 'Send-day verdict', event: 'Verdict: ' + (r.fields.Verdict || 'recorded'),
    item: r.fields.CampaignName || 'Campaign', detail: [r.fields.Channel, r.fields.ListName, r.fields.Fingerprint ? 'fingerprint ' + String(r.fields.Fingerprint).slice(0, 12) : ''].filter(Boolean).join(' · ') }] },
  copy: { table: 'AI_Compliance_Checks', events: r => [{ date: day(r.fields.CheckDate), area: 'Copy checker', event: 'Copy checked',
    item: r.fields.FileName || 'Copy check', detail: [r.fields.Verdict, r.fields.CriticalIssues != null ? `${r.fields.CriticalIssues} critical, ${r.fields.Warnings || 0} warnings` : ''].filter(Boolean).join(' · ') }] },
  sweeps: { table: 'Site_Sweeps', events: r => r.fields.LastSweptAt ? [{ date: day(r.fields.LastSweptAt), area: 'Site sweep', event: 'Website swept',
    item: r.fields.Domain || 'Website', detail: r.fields.RunCount ? `${r.fields.RunCount} sweep${r.fields.RunCount === 1 ? '' : 's'} so far` : '' }] : [] },
  lists: { table: 'List_Intelligence_Checks', events: r => [{ date: day(r.fields.CheckDate), area: 'List health', event: 'Contact list checked',
    item: r.fields.ListName || 'Contact list', detail: [r.fields.TotalContacts ? `${Number(r.fields.TotalContacts).toLocaleString('en-GB')} contacts` : '', r.fields.LiabilityCount ? `${r.fields.LiabilityCount} below the consent threshold` : ''].filter(Boolean).join(' · ') }] },
  campaigns: { table: 'Campaign_Dossiers', events: r => {
    const f = r.fields, ev = [];
    if (f.CreatedDate) ev.push({ date: day(f.CreatedDate), area: 'Campaign defence', event: 'Campaign record opened', item: f.CampaignTitle || 'Campaign', detail: f.OwnerName ? 'owner ' + f.OwnerName : '' });
    if (f.ApprovedAt) ev.push({ date: day(f.ApprovedAt), area: 'Campaign defence', event: 'Campaign approved', item: f.CampaignTitle || 'Campaign', detail: f.ApprovedBy ? 'approved by ' + f.ApprovedBy : '' });
    return ev;
  } },
};

const csvCell = v => { const s = String(v ?? ''); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"` : s; };

export async function auditLog(userId, { from = '', to = '' } = {}) {
  const keys = Object.keys(SOURCES), skipped = [];
  const results = await Promise.all(keys.map(k => rows(SOURCES[k].table, userId).catch(e => { skipped.push(SOURCES[k].table); console.warn('[report]', e.message); return []; })));
  const events = [];
  results.forEach((recs, i) => recs.forEach(r => { for (const e of SOURCES[keys[i]].events(r)) events.push(e); }));
  const inRange = e => (!from || (e.date && e.date >= from)) && (!to || (e.date && e.date <= to));
  return {
    events: events.filter(inRange).sort((a, b) => (b.date || '').localeCompare(a.date || '')),
    skipped,
  };
}


// ── Evidence vault ───────────────────────────────────────────
const okDate = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
const KINDS = ['copy', 'campaign', 'list', 'site', 'verdict'];

async function vaultItems(userId, { q = '', from = '', to = '', kind = '' } = {}) {
  const kinds = KINDS.includes(kind) ? [kind] : KINDS;
  const skipped = [];
  const lists = await Promise.all(kinds.map(k => rows(VAULT_TABLES[k], userId).catch(e => {
    // Send_Verdicts is retired; only say so when it was asked for
    if (k !== 'verdict' || kind === 'verdict') skipped.push(VAULT_TABLES[k]);
    console.warn('[vault]', e.message); return [];
  })));
  const items = [];
  lists.forEach((recs, i) => recs.forEach(r => { const it = vaultItem(kinds[i], r); if (it) items.push(it); }));
  const inRange = it => (!from || it.date >= from) && (!to || it.date <= to);
  return {
    items: items.filter(it => inRange(it) && matches(it, q)).sort((a, b) => String(b.recordedAt || b.date).localeCompare(String(a.recordedAt || a.date))),
    skipped,
  };
}

async function logPack(userId, scope, items, fingerprint) {
  try {
    const r = await atFetch(`https://api.airtable.com/v0/${process.env.BASE_ID}/Evidence_Packs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ records: [{ fields: { UserID: userId, CreatedAt: new Date().toISOString(), Scope: scope.slice(0, 500), ItemCount: items.length, Fingerprint: fingerprint } }] }),
    });
    if (!r.ok) { console.warn('[vault] Evidence_Packs not written:', r.status); return null; }
    return (await r.json()).records?.[0]?.id || null;
  } catch (e) { console.warn('[vault] pack log:', e.message); return null; }
}

async function buildPack(userId, body) {
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter(isRecordId))].slice(0, 80) : null;
  const filter = { q: String(body.q || '').slice(0, 100), from: okDate(body.from), to: okDate(body.to), kind: String(body.kind || '') };
  const all = await vaultItems(userId, ids ? {} : filter);
  let items = ids ? all.items.filter(it => ids.includes(it.id)) : all.items;
  items = items.slice(0, 80);
  // Oldest first reads as a story in a pack
  items.sort((a, b) => String(a.recordedAt || a.date).localeCompare(String(b.recordedAt || b.date)));

  // Findings and evidence attached to these records
  const want = new Set(items.map(i => i.id));
  const [fixes, certs] = await Promise.all([
    want.size ? rows(VAULT_TABLES.fix, userId).catch(() => []) : [],
    items.some(i => i.kind === 'copy') ? rows(VAULT_TABLES.certified, userId).catch(() => []) : [],
  ]);
  const fixBy = new Map(), certBy = new Map();
  for (const r of fixes) { const v = fixView(r); if (v.sourceId && want.has(v.sourceId)) { if (!fixBy.has(v.sourceId)) fixBy.set(v.sourceId, []); fixBy.get(v.sourceId).push(v); } }
  for (const r of certs) { const v = certView(r); if (v.checkId && want.has(v.checkId)) { if (!certBy.has(v.checkId)) certBy.set(v.checkId, []); certBy.get(v.checkId).push(v); } }
  const full = items.map(it => ({ ...it, fixes: fixBy.get(it.id) || [], evidenceConfirmed: certBy.get(it.id) || [] }));

  const fingerprint = packFingerprint(full);
  const scope = ids ? 'chosen from the vault' : [filter.q ? `matching "${filter.q}"` : 'all records', filter.from ? `from ${filter.from}` : '', filter.to ? `to ${filter.to}` : ''].filter(Boolean).join(' ');
  const logId = full.length ? await logPack(userId, scope, full, fingerprint) : null;
  const dates = full.map(i => i.date).filter(Boolean).sort();
  return {
    generatedAt: new Date().toISOString(), scope, fingerprint, logged: !!logId, logId,
    period: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
    totals: KINDS.reduce((o, k) => { const n = full.filter(i => i.kind === k).length; if (n) o[k] = n; return o; }, {}),
    items: full, skipped: all.skipped,
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const action = req.query.action;
  if (req.method !== 'GET' && !(req.method === 'POST' && action === 'pack')) return res.status(405).json({ error: 'GET only' });
  try {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    const userId = req.query.userId || req.body?.userId;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    if (action === 'vault') {
      const out = await vaultItems(userId, { q: String(req.query.q || '').slice(0, 100), from: okDate(req.query.from), to: okDate(req.query.to), kind: String(req.query.kind || '') });
      // The list doesn't need each record's full detail
      return res.json({ success: true, generatedAt: new Date().toISOString(), skipped: out.skipped, items: out.items.slice(0, 500).map(({ detail, ...it }) => it) });
    }
    if (action === 'pack') return res.json({ success: true, pack: await buildPack(userId, req.body || {}) });
    if (action !== 'audit') return res.status(400).json({ error: 'Use ?action=audit, vault or pack' });
    const log = await auditLog(userId, { from: okDate(req.query.from), to: okDate(req.query.to) });
    if (req.query.format === 'csv') {
      const head = ['Date', 'Area', 'Event', 'Item', 'Detail'];
      const body = log.events.map(e => [e.date || 'not recorded', e.area, e.event, e.item, e.detail].map(csvCell).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="sendwize-audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
      return res.status(200).send('﻿' + [head.join(','), ...body].join('\r\n'));
    }
    return res.json({ success: true, generatedAt: new Date().toISOString(), ...log });
  } catch (e) {
    console.error('report.js error:', e);
    return res.status(500).json({ error: 'Could not build the audit log' });
  }
}
