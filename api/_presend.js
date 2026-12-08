// ─────────────────────────────────────────────────────────────
// SENDWIZE — _presend.js v1.0 (Dec 2026)
// Underscore prefix: not an endpoint. Read by connections.js
// (?action=presend) and scripts/check-presend.mjs.
//
// The joined-up pre-send check. The Copy checker answers for the words.
// This adds the two things the words can't show:
//
//   1. Who it goes to   The email's list, matched by name to that list's
//                       latest List health check: people who opted out
//                       but are back on it, bought or partner data,
//                       contacts with no valid consent, and the contacts
//                       who never engage (what they cost each month).
//   2. Where it sends   The landing pages the email links to, through
//      people           the same page scan Campaign defence uses: drip
//                       pricing, urgency, reference prices, terms.
//
// Then one call for the send: the worst of words, list and pages. A part
// that couldn't be checked is said out loud, never shown as a Go.
//
// No £ is worked out here. The list's £ figure is the one the exposure
// engine stored with its List health check (ExposureJson), and the
// monthly saving is contactSavings() from _esp-cost.js.
// ─────────────────────────────────────────────────────────────

import { contactSavings } from './_esp-cost.js';

export const PRESEND_VERSION = '1.0';
export const MAX_PRESEND_PAGES = 3;
export const LIST_STALE_DAYS = 30;
const DAY = 86400000;

const CALL_RANK = { go: 0, fix_first: 1, hold: 2 };
export const CALL_LABELS = { go: 'Go', fix_first: 'Fix first', hold: 'Hold' };

// ── Links worth scanning ──
// Unsubscribe and preference links, the platform's own pages, social
// profiles, mail and phone links are not landing pages.
const SKIP_HOSTS = /(^|\.)(list-manage\.com|mailchimp\.com|mailchi\.mp|eepurl\.com|klaviyo\.com|klaviyomail\.com|hubspot\.com|hubspotlinks\.com|hs-sites\.com|hsforms\.com|facebook\.com|instagram\.com|threads\.net|whatsapp\.com|meta\.com|twitter\.com|x\.com|tiktok\.com|linkedin\.com|youtube\.com|youtu\.be|pinterest\.[a-z.]+|snapchat\.com|apps\.apple\.com|play\.google\.com)$/i;
const SKIP_WORDS = /unsubscribe|opt[-_ ]?out|preferences?|manage[-_ ]?subscription|update[-_ ]?profile|view[-_ ]?(it )?in[-_ ]?(your )?browser|web[-_ ]?version|forward[-_ ]?to[-_ ]?a[-_ ]?friend|privacy|cookie|terms/i;

export function pickLandingLinks(links = [], max = MAX_PRESEND_PAGES) {
  const out = [];
  const seen = new Set();
  for (const l of links || []) {
    const raw = typeof l === 'string' ? l : l?.url;
    const label = typeof l === 'string' ? '' : String(l?.text || '');
    let u;
    try { u = new URL(String(raw || '').trim()); } catch { continue; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
    if (SKIP_HOSTS.test(u.hostname)) continue;
    if (SKIP_WORDS.test(u.pathname + u.search) || SKIP_WORDS.test(label)) continue;
    // Same page with different tracking tags counts once
    const key = (u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '')).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url: u.toString(), label: label.slice(0, 80), type: 'landing_page' });
    if (out.length >= max) break;
  }
  return out;
}

// ── Who it goes to ──
const fmt = n => Number(n || 0).toLocaleString('en-GB');
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;

export function sameListName(a, b) {
  const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return !!norm(a) && norm(a) === norm(b);
}

// check: a List_Intelligence_Checks record's fields
export function audienceSummary(check, { now = Date.now(), listName = '' } = {}) {
  if (!check) {
    return {
      checked: false, call: null, listName,
      reason: listName
        ? `"${listName}" hasn't been through List health yet.`
        : 'The platform didn\'t say which list this email goes to.',
    };
  }
  let results = null, exposure = null;
  try { results = check.Results ? JSON.parse(check.Results) : null; } catch {}
  try { exposure = check.ExposureJson ? JSON.parse(check.ExposureJson) : null; } catch {}
  const ins = results?.insights || {};
  const real = ins.realList || {};
  const total = Number(real.total ?? check.TotalContacts ?? 0);
  const red = Number(real.red ?? check.LiabilityCount ?? 0);
  const leaks = Number(ins.leaks?.count || 0);
  const thirdParty = Number(ins.thirdParty || 0);
  const softBad = Number(ins.softOptIn?.noPurchase || 0);
  const checkTime = Date.parse(check.CheckDate || '');
  const daysOld = Number.isFinite(checkTime) ? Math.max(0, Math.floor((now - checkTime) / DAY)) : null;
  const never = Number(real.savings?.contacts || 0);
  const savings = contactSavings(never);

  const issues = [];
  if (leaks) issues.push({ call: 'hold', text: `${plural(leaks, 'person who unsubscribed is', 'people who unsubscribed are')} back on this list. Remove them before sending.` });
  if (thirdParty) issues.push({ call: 'hold', text: `${plural(thirdParty, 'contact came', 'contacts came')} from bought, rented or partner data. The ICO's most common PECR fines start here.` });
  if (softBad) issues.push({ call: 'fix_first', text: `${plural(softBad, 'contact is', 'contacts are')} on soft opt-in with no sale or quote on record. Check each one, or leave them out of this send.` });
  // Unsubscribed, bounced and never-subscribed contacts are left out by the
  // platform itself, so only expired consent is raised here: the platform
  // still sends to those people
  const expired = Number((ins.reasonCounts || {}).consent_expired || 0);
  if (expired) issues.push({ call: 'fix_first', text: `${plural(expired, 'contact has', 'contacts have')} had no sign-up or engagement within your consent period. Leave them out of this send, or send them a re-permission email instead.` });

  let call = issues.reduce((w, x) => (CALL_RANK[x.call] > CALL_RANK[w] ? x.call : w), 'go');
  const notes = [];
  if (daysOld != null && daysOld > LIST_STALE_DAYS) notes.push(`Checked ${daysOld} days ago. Pull the list again in List health for today's picture.`);

  // The £ figure the exposure engine stored with this check, if it was priced
  const priced = exposure && exposure.totalExposure != null && !exposure.needsRerun;
  return {
    checked: true, call, listName: check.ListName || listName, checkDate: check.CheckDate || null, daysOld,
    total, green: Number(real.green || 0), amber: Number(real.amber || 0), red,
    leaks, thirdParty, softBad, issues, notes,
    exposure: priced ? { likely: Math.round(exposure.totalExposure), low: exposure.totalLow != null ? Math.round(exposure.totalLow) : null, high: exposure.totalHigh != null ? Math.round(exposure.totalHigh) : null } : null,
    savings: { contacts: never, ...savings },
    headline: issues.length
      ? `${fmt(real.green || 0)} of ${fmt(total)} contacts are safe to email.`
      : `All ${fmt(total)} contacts checked have consent to email.`,
  };
}

// ── Where it sends people ──
const PAGE_CALL = { high: 'fix_first', medium: 'fix_first', low: 'go' };

export function pagesSummary(scan, picked = []) {
  if (!picked.length) return { checked: false, call: null, reason: 'No landing page links found in this email.', pages: [] };
  if (!scan) return { checked: false, call: null, reason: 'The linked pages could not be checked.', pages: [] };
  const pages = (scan.pages || []).map(p => {
    const findings = (p.findings || []).map(f => ({ title: f.title, detail: f.detail, severity: f.severity, regulator: f.regulator, ruleRef: f.ruleRef }));
    const scanned = p.verdict !== 'error';
    const call = !scanned ? null : findings.reduce((w, f) => (CALL_RANK[PAGE_CALL[f.severity] || 'go'] > CALL_RANK[w] ? PAGE_CALL[f.severity] : w), 'go');
    return { url: p.url, title: p.title || '', scanned, error: scanned ? null : (p.error || 'could not be opened'), call, findings };
  });
  const scanned = pages.filter(p => p.scanned);
  if (!scanned.length) return { checked: false, call: null, reason: 'None of the linked pages could be opened.', pages };
  const call = scanned.reduce((w, p) => (CALL_RANK[p.call] > CALL_RANK[w] ? p.call : w), 'go');
  return { checked: true, call, pages, skipped: pages.length - scanned.length };
}

// ── One call for the send ──
// copyCall: 'go' | 'fix_first' | 'hold' | null (not checked yet)
export function presendCall({ copyCall = null, audience = null, pages = null } = {}) {
  const parts = [
    { key: 'copy', name: 'the words', call: copyCall || null },
    { key: 'list', name: 'the list', call: audience?.checked ? audience.call : null },
    { key: 'pages', name: 'the linked pages', call: pages?.checked ? pages.call : null },
  ];
  const known = parts.filter(p => p.call);
  const missing = parts.filter(p => !p.call).map(p => p.name);
  const worst = known.reduce((w, p) => (CALL_RANK[p.call] > CALL_RANK[w] ? p.call : w), 'go');
  const verdict = known.length ? worst : null;
  const join = a => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
  const blame = known.filter(p => p.call === worst && worst !== 'go').map(p => p.name);
  let headline;
  if (!verdict) headline = 'Nothing could be checked yet.';
  else if (verdict === 'hold') headline = `Hold this send. Something in ${join(blame)} could put the campaign at risk.`;
  else if (verdict === 'fix_first') headline = `Fix ${join(blame)} first, then send.`;
  else headline = missing.length ? `Go on ${join(known.map(p => p.name))}.` : 'Go. The words, the list and the linked pages all check out.';
  if (missing.length && verdict) headline += ` Not checked: ${join(missing)}.`;
  return { verdict, label: verdict ? CALL_LABELS[verdict] : 'Not checked', headline, parts, missing };
}
