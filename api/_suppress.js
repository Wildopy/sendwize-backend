// ─────────────────────────────────────────────────────────────
// SENDWIZE — _suppress.js v1.0 (Dec 2026)
// Underscore prefix: not an endpoint. Read by connections.js
// (?action=fix-suppress) and scripts/check-one-click-fixes.mjs.
//
// One-click fix from the pre-send check: which contacts on the email's
// list to leave out. The list is pulled fresh from the platform and every
// contact goes through the same classifyContact() List health uses, so
// the people left out are exactly the ones List health would flag today.
//
// Two groups, each one the member can switch off:
//   unconsented  no valid basis to email them: opted out on another list
//                but back on this one, bought or partner data, never
//                subscribed, consent period run out, soft opt-in with no
//                sale on record
//   dead         still on the list but no open, click or purchase in 12
//                months (they cost money each month and hurt delivery)
//
// Unsubscribed, bounced and invalid addresses are left alone: the
// platform already doesn't send to them.
// ─────────────────────────────────────────────────────────────

import { normaliseListRow } from './_normalise.js';
import { classifyContact, capabilities, DEFAULT_CONSENT_MONTHS, REASONS } from './_list-insights.js';

export const SUPPRESS_VERSION = '1.0';
export const GROUPS = {
  unconsented: ['leak', 'third_party', 'not_subscribed', 'consent_expired', 'soft_optin_no_purchase'],
  dead: ['dormant'],
};
// Already left out by the platform itself
const GONE = new Set(['invalid', 'disposable', 'opted_out', 'bounced']);

// The columns each platform's pull gives (see _esp.js), mapped to the
// fields List health reads. Fixed, so no column detection is needed.
export const PULL_MAPPING = {
  klaviyo: {
    'Email': 'email', 'First Active': 'date_added', 'Last Active': 'last_engagement',
    'Email Marketing Consent': 'marketing_consent', 'Consent Timestamp': 'optin_time',
    'Initial Source': 'source', 'Consent Basis': 'consent_basis', 'Unsubscribed': 'unsubscribed_flag',
    'Historic Customer Lifetime Value': 'order_value', 'Historic Number of Orders': 'order_count',
  },
  mailchimp: {
    'Email Address': 'email', 'Status': 'status', 'Date Added': 'date_added', 'OPTIN_TIME': 'optin_time',
    'OPTIN_IP': 'optin_ip', 'CONFIRM_TIME': 'confirm_time', 'MEMBER_RATING': 'engagement_score',
    'Source': 'source', 'Total Revenue': 'order_value', 'Number of Orders': 'order_count',
  },
};

// Pulled { headers, rows (arrays), ids? } → contacts List health can read.
// ids (Klaviyo profile ids) ride along so the fix can add them to a list.
export function contactsFromPull(provider, pull) {
  const mapping = PULL_MAPPING[provider];
  if (!mapping) throw new Error(`No pull mapping for ${provider}`);
  const headers = pull.headers || [];
  const out = [];
  const seen = new Set();
  (pull.rows || []).forEach((arr, i) => {
    const raw = {};
    headers.forEach((h, j) => { raw[h] = arr[j]; });
    const c = normaliseListRow(raw, mapping);
    delete c._raw;
    if (!c.email || seen.has(c.email)) return;
    seen.add(c.email);
    c.originalIndex = i;
    if (pull.ids && pull.ids[i]) c.platformId = String(pull.ids[i]);
    out.push(c);
  });
  return { contacts: out, mapping };
}

// groups: { unconsented: bool, dead: bool }
export function pickSuppress(contacts, { mapping, consentMonths = DEFAULT_CONSENT_MONTHS, optoutKeys = null, charity = false, groups = { unconsented: true, dead: true }, now = Date.now() } = {}) {
  const months = Math.min(120, Math.max(6, Number(consentMonths) || DEFAULT_CONSENT_MONTHS));
  const validityDays = Math.round(months * 30.44);
  const has = capabilities(mapping);
  const want = new Set([...(groups.unconsented ? GROUPS.unconsented : []), ...(groups.dead ? GROUPS.dead : [])]);
  const picked = [];
  const byReason = {};
  for (const c of contacts) {
    const v = classifyContact(c, { now, validityDays, has, optoutKeys, charity });
    if (v.reasons.some(r => GONE.has(r))) continue;
    const hit = v.reasons.filter(r => want.has(r));
    if (!hit.length) continue;
    picked.push({ email: c.email, id: c.platformId || null, reason: hit[0] });
    byReason[hit[0]] = (byReason[hit[0]] || 0) + 1;
  }
  const reasons = Object.entries(byReason).sort((a, b) => b[1] - a[1])
    .map(([code, count]) => ({ code, count, label: REASONS[code]?.label || code, group: GROUPS.dead.includes(code) ? 'dead' : 'unconsented' }));
  return { total: contacts.length, count: picked.length, picked, reasons, consentMonths: months };
}

// The consent period the member used on this list's last List health check
export function consentMonthsFrom(checkFields) {
  try { const r = JSON.parse(checkFields?.Results || '{}'); return Number(r.insights?.consentMonths) || DEFAULT_CONSENT_MONTHS; } catch { return DEFAULT_CONSENT_MONTHS; }
}

export function suppressListName(listName, now = new Date()) {
  const d = new Date(now).toISOString().slice(0, 10);
  return `Sendwize: leave out${listName ? ` of ${String(listName).slice(0, 50)}` : ''} (${d})`.slice(0, 90);
}

// The subject line from a Copy Checker rewrite, when it wrote one. The
// rewrite keeps the "Subject: …" line the check was given.
export function subjectFromRewrite(fixed) {
  const m = String(fixed || '').match(/^\s*Subject(?: line)?\s*:\s*(.+)$/im);
  const s = m ? m[1].trim().replace(/^["“']|["”']$/g, '').trim() : '';
  return s && s.length <= 200 ? s : '';
}

export function cleanSubject(raw) {
  const s = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!s) return { error: 'The subject line is empty.' };
  if (s.length > 150) return { error: 'Keep the subject line under 150 characters.' };
  return { subject: s };
}

