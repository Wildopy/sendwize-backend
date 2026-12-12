// ─────────────────────────────────────────────────────────────
// SENDWIZE — _next-sends.js v1.0 (Dec 2026)
// "Your next sends", the top of the dashboard: every email scheduled in
// the next 7 days on the member's connected Klaviyo, Mailchimp and
// HubSpot, each with one call (Go, Fix first or Hold) from the pre-send
// check.
//
// The call is the same one the Copy Checker gives for a pulled email:
//   the words      the email's latest Copy Checker answer (lastCheck,
//                  matched by SourceRef in connections.js)
//   the list       its latest List health check   } saved by the presend
//   linked pages   the page scan                  } action, see below
// combined by presendCall (_presend.js), the worst part wins.
//
// The list and page parts are saved in Redis per email when the presend
// action is given the email's sourceRef (30 days). Without Redis, or
// before the email has been through the pre-send check, the call is the
// copy's alone and says what wasn't checked.
//
// Pure apart from the Redis helpers at the bottom. Tests:
// scripts/check-next-sends.mjs
// ─────────────────────────────────────────────────────────────

import { presendCall } from './_presend.js';
import { redis, redisPipeline, redisConfigured } from './_redis.js';

export const NEXT_SENDS_DAYS = 7;
const SAVED_DAYS = 30;
const CALLS = ['go', 'fix_first', 'hold'];

// One saved presend answer, cut to what the call needs
export function savedParts(body = {}) {
  const part = p => (p && p.checked && CALLS.includes(p.call) ? { checked: true, call: p.call } : { checked: false, call: null });
  return { audience: part(body.audience), pages: part(body.pages), listName: String(body.audience?.listName || '').slice(0, 80), at: body.at || new Date().toISOString() };
}

// One row: the email, its call and what that call rests on
export function sendRow(d, saved = null) {
  const copyCall = d.lastCheck && CALLS.includes(d.lastCheck.call) ? d.lastCheck.call : null;
  const call = presendCall({ copyCall, audience: saved?.audience || null, pages: saved?.pages || null });
  // Not checked at all, or only partly: the copy is the part a member has to run
  const state = !copyCall ? 'unchecked' : call.verdict;
  return {
    provider: d.provider, providerName: d.providerName, id: d.id, sourceRef: `${d.provider}:${d.id}`,
    name: d.name || d.subject || 'Email', subject: d.subject || '', list: d.list || saved?.listName || '',
    sendAt: d.sendAt, state, call: copyCall ? call.verdict : null, label: copyCall ? call.label : 'Not checked',
    headline: copyCall ? call.headline : 'Not checked yet. Check the words, the list and the linked pages before it sends.',
    missing: copyCall ? call.missing : ['the words', 'the list', 'the linked pages'],
    checkId: d.lastCheck?.checkId || null, checkedAt: d.lastCheck?.checkedAt || null, partsAt: saved?.at || null,
  };
}

// The scheduled emails in the window, soonest first, with a count per call
export function nextSends(drafts = [], saved = {}, { now = Date.now(), days = NEXT_SENDS_DAYS } = {}) {
  const until = now + days * 864e5;
  const rows = drafts
    .filter(d => d.status === 'scheduled')
    .filter(d => { const t = Date.parse(d.sendAt || ''); return t > now && t <= until; })
    .sort((a, b) => String(a.sendAt).localeCompare(String(b.sendAt)))
    .map(d => sendRow(d, saved[`${d.provider}:${d.id}`] || null));
  const counts = { go: 0, fix_first: 0, hold: 0, unchecked: 0 };
  for (const r of rows) counts[r.state]++;
  const later = drafts.filter(d => d.status === 'scheduled' && Date.parse(d.sendAt || '') > until).length;
  const unscheduled = drafts.filter(d => d.status !== 'scheduled').length;
  return { days, sends: rows, counts, later, drafts: unscheduled };
}

// ── Redis: the list and page parts per email ──
const keyOf = (userId, ref) => `sw:presend:${userId}:${ref}`;
export const validRef = ref => /^(mailchimp|klaviyo|hubspot):[A-Za-z0-9_-]{2,40}$/.test(String(ref || ''));

export async function saveParts(userId, ref, body) {
  if (!redisConfigured() || !validRef(ref)) return false;
  try { await redis(['SET', keyOf(userId, ref), JSON.stringify(savedParts(body)), 'EX', SAVED_DAYS * 86400]); return true; }
  catch (e) { console.warn('[next-sends] save', e.message); return false; }
}

export async function loadParts(userId, refs = []) {
  if (!redisConfigured() || !refs.length) return {};
  try {
    const got = await redisPipeline(refs.map(r => ['GET', keyOf(userId, r)]));
    const out = {};
    refs.forEach((r, i) => { try { if (got[i]) out[r] = JSON.parse(got[i]); } catch {} });
    return out;
  } catch (e) { console.warn('[next-sends] load', e.message); return {}; }
}
