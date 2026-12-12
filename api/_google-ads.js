// ─────────────────────────────────────────────────────────────
// SENDWIZE: _google-ads.js  v1.0  (12 Dec 2026)
// Google Ads responsive search ads, checked in the Copy Checker.
//
// A responsive search ad is not one piece of copy. Google picks up to 3
// of its (up to 15) headlines and up to 2 of its (up to 4) descriptions
// and shows them in whatever order it predicts will do best. Only text
// pinned to Headline 1, Headline 2 or Description 1 is sure to show.
// So a condition written in Description 3 can be left out of the ad that
// carries the "FREE" headline it qualifies. The ASA judges the ad that
// people saw, not the one in the account (CAP Code 3.9 / 3.10).
//
// This file reads the ad's assets and finds, by code:
//   1. Conditions that can be split from the claim they qualify (legal).
//   2. Google's own editorial rules: length, symbols, emoji, repeated
//      punctuation, capitals, phone numbers in the text (platform only:
//      these get the ad disapproved, not fined).
//   3. Google's advertiser verification for UK financial services and
//      gambling ads (platform only: confirm you are verified).
// The rest of the copy (claims, prices, urgency, sector rules) is read by
// the AI with the same rules as every other channel.
//
// Sources (checked Dec 2026):
//   support.google.com/google-ads/answer/7684791  (assets, limits, pinning)
//   support.google.com/adspolicy/answer/14847994  (punctuation and symbols)
//   support.google.com/adspolicy/answer/14848200  (phone number in ad text)
//   support.google.com/adspolicy/answer/10773943  (UK financial services)
// ─────────────────────────────────────────────────────────────

export const LIMITS = { headline: 30, description: 90, path: 15, headlines: 15, descriptions: 4, minHeadlines: 3, minDescriptions: 2 };
// Pinned to these, an asset shows in every version of the ad
const ALWAYS_SHOWN = new Set(['H1', 'H2', 'D1']);

const PLATFORM = 'Google Ads editorial policy (not a legal requirement)';
const PIN = /^\s*(?:\[?\s*(H[123]|D[12])\s*\]?\s*[:\-–]\s*)/i;

// One asset per line. "H1: ..." or "[D1] ..." marks it as pinned there.
function assets(list, kind) {
  const raw = Array.isArray(list) ? list : String(list || '').split(/\r?\n/);
  return raw.map(x => String(x ?? '')).map(s => s.trim()).filter(Boolean).map((line, i) => {
    const m = line.match(PIN);
    let pin = m ? m[1].toUpperCase() : '';
    if (pin && pin[0] !== kind[0].toUpperCase()) pin = '';   // "D1:" on a headline is just text
    return { n: i + 1, kind, text: m ? line.slice(m[0].length).trim() : line, pin };
  }).filter(a => a.text);
}

export function parseGoogleAd(input) {
  if (!input || typeof input !== 'object') return null;
  const headlines = assets(input.headlines, 'headline').slice(0, 20);
  const descriptions = assets(input.descriptions, 'description').slice(0, 8);
  const paths = (Array.isArray(input.paths) ? input.paths : []).map(p => String(p || '').trim().replace(/^\/+|\/+$/g, '')).filter(Boolean).slice(0, 2);
  const finalUrl = /^https?:\/\/[^\s]+$/i.test(String(input.finalUrl || '').trim()) ? String(input.finalUrl).trim().slice(0, 300) : '';
  if (!headlines.length && !descriptions.length) return null;
  return { headlines, descriptions, paths, finalUrl };
}

// The same ad pasted as text ("Headlines:" then one per line, "Descriptions:" ...)
export function parseGoogleAdText(text) {
  const t = String(text || '');
  if (!/^\s*headlines:?\s*$/im.test(t)) return null;
  const parts = { headlines: [], descriptions: [], paths: [], finalUrl: '' };
  let section = '';
  for (const line of t.split(/\r?\n/)) {
    if (/^\s*headlines:?\s*$/i.test(line)) { section = 'headlines'; continue; }
    if (/^\s*descriptions:?\s*$/i.test(line)) { section = 'descriptions'; continue; }
    const url = line.match(/^\s*final url:\s*(\S+)/i); if (url) { parts.finalUrl = url[1]; continue; }
    const path = line.match(/^\s*display path:\s*(\S+)/i); if (path) { parts.paths = path[1].split('/').filter(Boolean); continue; }
    if (section && line.trim()) parts[section].push(line.replace(/^\s*(\d+[.)]|[-•])\s*/, ''));
  }
  return parseGoogleAd(parts);
}

const label = a => `${a.kind === 'headline' ? 'Headline' : 'Description'} ${a.n}${a.pin ? ` (pinned to ${a.pin})` : ''}`;
const shownAlways = a => ALWAYS_SHOWN.has(a.pin);

// The ad as text: what the AI reads, what is saved, what the rewrite follows
export function googleAdText(ad) {
  if (!ad) return '';
  const lines = ['Google Ads responsive search ad'];
  if (ad.finalUrl) lines.push(`Final URL: ${ad.finalUrl}`);
  if (ad.paths.length) lines.push(`Display path: /${ad.paths.join('/')}`);
  lines.push('', 'Headlines:');
  for (const h of ad.headlines) lines.push(`${h.pin ? `${h.pin}: ` : ''}${h.text}`);
  lines.push('', 'Descriptions:');
  for (const d of ad.descriptions) lines.push(`${d.pin ? `${d.pin}: ` : ''}${d.text}`);
  return lines.join('\n');
}

// ── Claims that need their condition next to them ──
// Each claim with the words that qualify it: a condition only counts for
// the kind of claim it is about ("orders over £50" says nothing about "#1").
const TERMS = 't\\s?&\\s?cs?|terms( and conditions)?( apply)?|conditions apply|exclusions? apply|subject to';
const C = s => new RegExp(`\\b(${s})`, 'i');
const NEEDS_CONDITION = [
  { re: /\bfree trial\b|\btry (it )?free\b/i, what: 'a free trial', cond: C(`${TERMS}|then £|per month after|cancel (any ?time|before)|auto[- ]?renew`) },
  { re: /\bfree\b/i, what: 'a "free"', cond: C(`${TERMS}|min(imum)?\\.? (spend|order|purchase)|orders? (over|above) £|when you (spend|buy)|with (any|every|your) (order|purchase)|new customers only|while stocks last|selected`) },
  { re: /\b\d{1,3}\s?%\s?off\b|\bup to\s+\d{1,3}\s?%|\bhalf price\b|\bsave\s+(up to\s+)?£\s?\d/i, what: 'a discount', cond: C(`${TERMS}|selected (lines|items|products|styles|ranges)|min(imum)?\\.? (spend|order|purchase)|orders? (over|above) £|when you spend|ends \\d|until \\d|new customers only|while stocks last`) },
  { re: /\b0\s?%\s?(apr|finance|interest)\b|\binterest[- ]free\b|\bbuy now,? pay later\b/i, what: 'a credit', cond: C(`${TERMS}|representative|apr\\b|credit subject|min(imum)?\\.? (spend|term)`) },
  { re: /\bno\.? ?1\b|#1(?!\d)|\bnumber one\b|\b(best|cheapest|fastest|lowest|leading)\b/i, what: 'a top-of-the-market', cond: C('source:|according to|voted|rated .{0,20}by|based on|verified by|survey') },
  { re: /\b(guarantee[ds]?|money[- ]back)\b/i, what: 'a guarantee', cond: C(`${TERMS}|within \\d+ days|\\d+[- ]day`) },
  { re: /\bfrom\s+£\s?\d|£\s?\d[\d,]*(\.\d{2})?\b/i, what: 'a price', cond: C('ex\\.? vat|exc(l|luding)?\\.? vat|plus (delivery|vat|fees?)|\\+ ?vat|per (month|week)|monthly') },
];
const conditionFor = a => NEEDS_CONDITION.find(c => c.re.test(a.text));
// Any wording that states a condition or limit (for the sample combinations)
const CONDITION = new RegExp(NEEDS_CONDITION.map(c => c.cond.source).join('|'), 'i');

function conditionFindings(ad) {
  const out = [];
  const all = [...ad.headlines, ...ad.descriptions];
  // An asterisk points to small print. A search ad has none, and nothing
  // but a pinned asset is sure to show beside the claim.
  for (const a of all) {
    if (!/\*(?!\s*(hotel|star|rated|\d))/.test(a.text) || /\b\d\s?\*/.test(a.text)) continue;
    out.push({
      regulation: 'CAP Code 3.9 / 3.10', severity: 'high', requiresEvidence: false, issue_type: 'hidden_conditions', _fromContext: true, _source: 'Google Ads',
      issue: `${label(a)} uses an asterisk ("${a.text}"). A search ad has no small print for it to point to, and Google may show this ${a.kind} without the text that explains it.`,
      location: label(a),
      recommendation: 'Remove the asterisk and put the condition in the same headline or description. If it will not fit, pin the condition to Headline 1 or Description 1 so it shows in every version of the ad.',
    });
  }
  // Claims whose condition is somewhere else in the ad, but not where it
  // will always show. One finding per condition, naming every claim it qualifies.
  const byCondition = new Map();
  for (const a of all) {
    const claim = conditionFor(a);
    if (!claim || claim.cond.test(a.text)) continue;
    const elsewhere = all.filter(c => c !== a && claim.cond.test(c.text));
    if (!elsewhere.length || elsewhere.some(shownAlways)) continue;
    const c = elsewhere[0];
    if (!byCondition.has(c)) byCondition.set(c, []);
    byCondition.get(c).push({ a, claim });
  }
  for (const [c, claims] of byCondition) {
    const list = claims.map(({ a, claim }) => `${label(a)} (${claim.what} claim: "${a.text}")`);
    const many = claims.length > 1;
    out.push({
      regulation: 'CAP Code 3.9 / 3.10', severity: 'high', requiresEvidence: false, issue_type: 'hidden_conditions', _fromContext: true, _source: 'Google Ads',
      issue: `${many ? `${claims.length} claims depend` : `${list[0]} depends`} on a condition in ${label(c)} ("${c.text}")${many ? `: ${list.join('; ')}` : ''}. Google mixes headlines and descriptions, so people can see ${many ? 'these claims' : 'the claim'} without the condition. The ASA judges the version people saw.`,
      location: [...claims.map(x => label(x.a)), label(c)].join(', '),
      recommendation: `Pin "${c.text}" to Description 1 (or Headline 1 or 2) so it shows every time, or put the condition into the same line as each claim.`,
    });
  }
  return out;
}

// ── Google's editorial rules (the ad is disapproved, not fined) ──
const EMOJI = /\p{Extended_Pictographic}/u;
const GIMMICK = /[★☆✓✔✗✘•►▶→←⇒➜♥❤☀✨⚡]|(?:\b[A-Za-z]\.){3,}/u;
const REPEATED = /([!?.,])\1+|!\?|\?!/;
const PHONE = /(?:\+44\s?\(?0?\)?|\b0)(?:\d[\s-]?){9,10}\b|\b0[3589]00[\s-]?\d{3}[\s-]?\d{3,4}\b/;
// Shouting: a common word in capitals. Acronyms (UK, VAT, ISA, NHS) are fine.
const SHOUT = /\b(FREE|SALE|NOW|BEST|NEW|HUGE|LAST|CHANCE|TODAY|ONLY|SAVE|CHEAP|DEALS?|BUY|SHOP|LIMITED|OFFER|HURRY|CLICK|CALL|AMAZING|GUARANTEED|BIG|OFF|EXCLUSIVE|BONUS|WIN)\b/;

function platformFindings(ad) {
  const out = [];
  const f = (severity, issue, location, recommendation, extra = {}) => out.push({
    regulation: PLATFORM, severity, requiresEvidence: false, issue_type: 'ad_platform', _fromContext: true, _source: 'Google Ads', _noCase: true, issue, location, recommendation, ...extra });

  const tooLong = [...ad.headlines.filter(h => [...h.text].length > LIMITS.headline), ...ad.descriptions.filter(d => [...d.text].length > LIMITS.description)];
  for (const a of tooLong) {
    const max = a.kind === 'headline' ? LIMITS.headline : LIMITS.description;
    f('medium', `${label(a)} is ${[...a.text].length} characters. Google allows ${max}, so it won't be accepted as it is.`, label(a), `Cut it to ${max} characters or fewer.`);
  }
  ad.paths.forEach((p, i) => { if (p.length > LIMITS.path) f('medium', `Display path ${i + 1} ("${p}") is ${p.length} characters. Google allows ${LIMITS.path}.`, `Display path ${i + 1}`, `Cut it to ${LIMITS.path} characters or fewer.`); });
  if (ad.headlines.length > LIMITS.headlines) f('low', `The ad has ${ad.headlines.length} headlines. Google takes up to ${LIMITS.headlines}.`, 'Headlines', `Keep your best ${LIMITS.headlines}.`);
  if (ad.descriptions.length > LIMITS.descriptions) f('low', `The ad has ${ad.descriptions.length} descriptions. Google takes up to ${LIMITS.descriptions}.`, 'Descriptions', `Keep your best ${LIMITS.descriptions}.`);
  if (ad.headlines.length && ad.headlines.length < LIMITS.minHeadlines) f('low', `The ad has ${ad.headlines.length} headline${ad.headlines.length === 1 ? '' : 's'}. Google needs at least ${LIMITS.minHeadlines}.`, 'Headlines', `Add headlines until there are at least ${LIMITS.minHeadlines}.`);
  if (ad.descriptions.length && ad.descriptions.length < LIMITS.minDescriptions) f('low', `The ad has ${ad.descriptions.length} description. Google needs at least ${LIMITS.minDescriptions}.`, 'Descriptions', `Add a second description.`);

  const pins = {};
  for (const a of [...ad.headlines, ...ad.descriptions]) if (a.pin) (pins[a.pin] = pins[a.pin] || []).push(a);
  if (['H1', 'H2', 'H3'].every(p => pins[p]) && ad.headlines.some(h => !h.pin)) f('low', 'Every headline position is pinned, so Google will never show your unpinned headlines.', 'Pinning', 'Leave at least one headline position unpinned, or remove the headlines that can never show.');

  // One finding per rule, naming every asset it covers
  const rule = (test, severity, issue, recommendation) => {
    const hits = [...ad.headlines, ...ad.descriptions].filter(a => test(a.text));
    if (hits.length) f(severity, `${issue} ${hits.map(a => `${label(a)} ("${a.text}")`).join('; ')}.`, hits.map(label).join(', '), recommendation);
  };
  rule(t => PHONE.test(t), 'medium', 'Google doesn\'t allow phone numbers in the ad text:', 'Take the number out and add it as a call asset instead.');
  rule(t => EMOJI.test(t), 'medium', 'Google doesn\'t allow emoji in search ads:', 'Remove the emoji.');
  rule(t => GIMMICK.test(t), 'medium', 'Google disapproves symbols used for decoration rather than their meaning:', 'Use plain words and standard punctuation.');
  rule(t => REPEATED.test(t), 'medium', 'Google doesn\'t allow repeated punctuation such as "!!":', 'Use one punctuation mark at a time.');
  rule(t => SHOUT.test(t), 'medium', 'Google disapproves words in capitals used for emphasis (acronyms are fine):', 'Write the word in normal case, for example "Free" rather than "FREE".');
  return out;
}

// ── Advertiser verification Google asks for before ads can run ──
const FINANCE = /\b(loans?|lend(er|ing)|mortgages?|credit cards?|\bapr\b|invest(ing|ment|ments)?|isas?|pensions?|savings? accounts?|insurance|trading|forex|crypto\w*|wealth management|financial advice|debt|remortgage|equity release)\b/i;
const GAMBLING = /\b(casino|betting|bets?|bookmaker|slots|bingo|poker|lottery|free spins|odds)\b/i;

function verificationFindings(ad, { sector = '' } = {}) {
  const text = [...ad.headlines, ...ad.descriptions].map(a => a.text).join(' ');
  const out = [];
  const ev = (issue, recommendation) => out.push({ regulation: 'Google Ads advertiser verification (platform rule)', severity: 'medium', requiresEvidence: true, issue_type: 'ad_platform',
    _fromContext: true, _source: 'Google Ads', _noCase: true, issue, location: 'Google Ads account', recommendation });
  if (sector === 'finance' || FINANCE.test(text)) {
    ev('Google only shows financial services ads to people in the UK from advertisers it has verified as authorised by the FCA (or exempt). Unverified, this ad won\'t run.',
      'Confirm your Google Ads account has passed UK financial services verification. Separately, a financial promotion still needs FCA approval under s.21 FSMA.');
  }
  if (sector === 'gambling' || GAMBLING.test(text)) {
    ev('Google only shows gambling ads in the UK from advertisers it has certified, who also hold a UK Gambling Commission licence.',
      'Confirm your Google Ads account holds UK gambling certification and the ad targets only people over 18.');
  }
  return out;
}

export function googleAdsFindings(ad, opts = {}) {
  if (!ad) return [];
  return [...conditionFindings(ad), ...platformFindings(ad), ...verificationFindings(ad, opts)];
}

// What a searcher might see: the first combination that leaves a
// condition out, else the one Google is most likely to show.
export function sampleCombinations(ad) {
  if (!ad || !ad.headlines.length) return [];
  const pinned = p => ad.headlines.find(h => h.pin === p) || ad.descriptions.find(d => d.pin === p);
  const free = list => list.filter(a => !a.pin);
  // Pinned assets take their slot; the rest fill the open slots in order
  const fill = (slots, list) => { const q = [...list]; return slots.map(p => pinned(p) || q.shift()).filter(Boolean).map(a => a.text); };
  const build = (heads, descs) => ({ headlines: fill(['H1', 'H2', 'H3'], heads), descriptions: fill(['D1', 'D2'], descs), path: ad.paths, finalUrl: ad.finalUrl });
  const combos = [build(free(ad.headlines), free(ad.descriptions))];
  // A version with the claim and without its condition, if there is one
  const claimAsset = [...ad.headlines, ...ad.descriptions].find(a => conditionFor(a) && !conditionFor(a).cond.test(a.text) && !a.pin);
  if (claimAsset) {
    const heads = free(ad.headlines).filter(h => !CONDITION.test(h.text));
    const descs = free(ad.descriptions).filter(d => !CONDITION.test(d.text));
    const order = list => [claimAsset, ...list.filter(a => a !== claimAsset)];
    const risky = build(claimAsset.kind === 'headline' ? order(heads) : heads, claimAsset.kind === 'description' ? order(descs) : descs);
    const hasAllConditions = [...risky.headlines, ...risky.descriptions].some(t => CONDITION.test(t));
    if (!hasAllConditions && JSON.stringify(risky) !== JSON.stringify(combos[0])) combos.push({ ...risky, risky: true });
  }
  return combos;
}

// Checks the rewrite keeps to Google's lengths. Returns the assets that are over.
export function rewriteOverLimits(text) {
  const over = [];
  let section = '';
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^\s*headlines:?\s*$/i.test(line)) { section = 'headline'; continue; }
    if (/^\s*descriptions:?\s*$/i.test(line)) { section = 'description'; continue; }
    const t = line.replace(PIN, '').replace(/^\s*(\d+[.)]|[-•])\s*/, '').trim();
    if (!section || !t) continue;
    const max = section === 'headline' ? LIMITS.headline : LIMITS.description;
    if ([...t.replace(/\[check: ([^\]]*)\]/g, '$1')].length > max) over.push({ kind: section, text: t, max });
  }
  return over;
}
