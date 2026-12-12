// ─────────────────────────────────────────────────────────────
// SENDWIZE — vault.js v1.0 (Dec 2026)
// Evidence vault. Logic in _vault.js.
//
// GET /api/vault?action=list&userId=…[&from=YYYY-MM-DD][&reg=ICO|ASA|CMA]
//     The timeline with a summary.
// GET /api/vault?action=gaps&userId=…
//     What a regulator would ask for that the vault can't show yet
//     (the Regulator simulator's checklist, Partly and Missing items).
// GET /api/vault?action=pack&userId=…[&from=…][&reg=…]
//     The defence pack: every entry up to now, the summary and a pack
//     code that fingerprints the whole pack.
// GET /api/vault?action=csv&userId=…[&from=…][&reg=…]
//     The same entries as a CSV file.
// GET /api/vault?action=verify&userId=…&code=SWV1.…
//     Rebuilds the pack a code came from and says whether the records
//     still match.
// ─────────────────────────────────────────────────────────────
import { atFetch, fq } from './_airtable.js';
import { setCors } from './_cors.js';
import { requireAuth, requireFeature, internalHeaders, CORS_HEADERS } from './_auth.js';
import { vaultEntries, filterEntries, summarise, packHash, packCode, parsePackCode, toCsv, KINDS, VAULT_VERSION } from './_vault.js';
import { gatherRecords, buildChecklist } from './_readiness.js';

const APP_URL = 'https://sendwize-backend.vercel.app';
const TOOL_NAMES = {
  'list-intelligence.html': 'List health', 'site-sweep.html': 'Site sweep', 'vendor-checker.html': 'Third parties',
  'ai-checker.html': 'Copy checker', 'campaign-defence.html': 'Campaign defence', 'ico-simulator.html': 'Regulator simulator',
};

async function businessName(userId) {
  try {
    const r = await atFetch(`https://api.airtable.com/v0/${process.env.BASE_ID}/User_Profile?maxRecords=1&filterByFormula=${encodeURIComponent(`{UserID}=${fq(userId)}`)}`,
      { headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` } });
    if (!r.ok) return '';
    const f = (await r.json()).records?.[0]?.fields || {};
    return String(f.CompanyName || f.BusinessName || '').slice(0, 120);
  } catch { return ''; }
}

const filtersFrom = q => ({
  from: /^\d{4}-\d{2}-\d{2}$/.test(q.from || '') ? q.from : '',
  reg: ['ICO', 'ASA', 'CMA'].includes(q.reg) ? q.reg : '',
});

export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  try {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    const userId = req.query.userId;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const action = req.query.action || 'list';

    if (action === 'list') {
      const entries = filterEntries(await vaultEntries(userId), filtersFrom(req.query));
      return res.json({ success: true, version: VAULT_VERSION, kinds: KINDS, summary: summarise(entries), entries });
    }

    // The one-click defence pack is on Pro and Agency; the timeline and
    // the CSV of a member's own records stay on every plan
    if (action === 'pack' && !(await requireFeature(req, res, auth, 'defence_pack'))) return;
    if (action === 'pack' || action === 'csv') {
      const filters = filtersFrom(req.query);
      // Whole seconds, so the pack code (which keeps seconds) rebuilds exactly the same pack
      const generatedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
      const [all, company] = await Promise.all([vaultEntries(userId), action === 'pack' ? businessName(userId) : '']);
      const entries = filterEntries(all, { ...filters, to: generatedAt });
      const hash = packHash(entries);
      const code = packCode(filters, generatedAt, hash);
      if (action === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="sendwize-evidence-${generatedAt.slice(0, 10)}.csv"`);
        return res.status(200).send('﻿' + toCsv(entries) + `\r\n\r\nPack code,${code}\r\nPack fingerprint (SHA-256),${hash}\r\n`);
      }
      return res.json({ success: true, version: VAULT_VERSION, generatedAt, company, filters, code, hash, summary: summarise(entries), entries });
    }

    if (action === 'verify') {
      const p = parsePackCode(req.query.code);
      if (!p) return res.status(400).json({ error: 'That doesn\'t look like a pack code. It starts SWV1 and is printed on the cover of the pack.' });
      const entries = filterEntries(await vaultEntries(userId), p);
      const hash = packHash(entries);
      const match = hash.startsWith(p.hash);
      return res.json({
        success: true, match, generatedAt: p.to, filters: { from: p.from, reg: p.reg }, count: entries.length,
        message: match
          ? `This pack matches Sendwize's records: the same ${entries.length} record${entries.length === 1 ? '' : 's'}, unchanged since it was exported.`
          : 'This pack no longer matches. A record it covers has been changed or removed since it was exported, or the code was typed wrongly. Export a fresh pack.',
      });
    }

    if (action === 'gaps') {
      const [fixesRes, rec] = await Promise.all([
        fetch(`${APP_URL}/api/fixes?action=get&userId=${encodeURIComponent(userId)}`, { headers: internalHeaders() }).catch(() => null),
        gatherRecords(userId),
      ]);
      const pending = fixesRes?.ok ? ((await fixesRes.json())?.fixes?.pending || []) : [];
      const items = buildChecklist(rec, pending);
      const gaps = items.filter(i => i.status !== 'available')
        .sort((a, b) => (a.status === 'missing' ? 0 : 1) - (b.status === 'missing' ? 0 : 1))
        .map(i => ({ id: i.id, name: i.name, status: i.status, detail: i.detail, regs: i.regs, tool: i.tool, toolName: TOOL_NAMES[i.tool] || 'Sendwize' }));
      return res.json({ success: true, ready: items.length - gaps.length, total: items.length, gaps });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('vault.js error:', e);
    return res.status(500).json({ error: 'The vault could not be loaded. Please try again.' });
  }
}
