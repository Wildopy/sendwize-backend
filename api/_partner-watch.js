// ─────────────────────────────────────────────────────────────
// SENDWIZE — _partner-watch.js v1.0  (Third parties: outside checks)
// Underscore prefix: not an endpoint. Read by third-parties.js and
// regulatory-feed-update.js.
//
// The Third parties page answers one question for a marketer: "could
// anyone I work with drag me into trouble?" Everything else on the page
// looks at the member (their site, their lists, their paperwork). This
// file looks at the third party itself, from the outside:
//
//   1. Their record     ICO, ASA and CMA action against them
//                       (Violation_Database first, then a web search
//                       on a first check only).
//   2. How they market  A light read of their public website, using
//                       Site Sweep's own marketing checks: sign-up
//                       consent, pop-ups, cookie banner, claims, fake
//                       urgency and reviews.
//   3. How they market  The sign-up page that collected the member's
//      you              contacts: does the consent name the member, is
//                       the box ticked already?
//   4. Their privacy    Their published privacy policy, read for the
//      policy           basics (sharing, retention, rights, the ICO).
//
// HOW WE READ OTHER PEOPLE'S SITES (agreed with the founder):
//   - Public pages only. Never log in, never get round a block.
//   - robots.txt is respected. Named user agent.
//   - At most 4 pages per check, one at a time.
//   - We keep findings and short quotes, never copies of pages.
//   - No Meta checks at all: facebook.com, instagram.com, threads.net,
//     whatsapp.com and meta.com are never fetched.
//
// Deterministic apart from the optional regulator web search.
// Not legal advice.
// ─────────────────────────────────────────────────────────────
import { createHmac, timingSafeEqual } from 'node:crypto';
import { fetchPage, htmlToText, extractSignals, extractLinks } from './_page-scan.js';
import { evaluateMarketing } from './_marketing-sweep.js';
import { claudeFetch } from './_claude.js';

export const WATCH_VERSION = '1.0';
export const BOT_NAME = 'SendwizeBot';
const BOT_UA = 'Mozilla/5.0 (compatible; SendwizeBot/1.0; +https://sendwize-backend.vercel.app/bot.html)';
const get = (url, opts = {}) => fetchPage(url, { ...opts, userAgent: BOT_UA });
const MAX_PAGES = 4;
const HISTORY_MAX = 25;
const DAY = 86400000;

const safeJSON = (s, fb) => { try { return s ? JSON.parse(s) : fb; } catch { return fb; } };
const lc = s => String(s || '').toLowerCase().trim();
const clip = (s, n = 220) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trim() + '…' : t; };
const today = () => new Date().toISOString().split('T')[0];

export const readWatch = f => {
  const w = safeJSON(f?.WatchJson, null);
  return w && typeof w === 'object' ? w : {};
};

// ── No Meta, ever ─────────────────────────────────────────────
const META_HOST = /(^|\.)(facebook\.com|fb\.com|fb\.me|fbcdn\.net|instagram\.com|instagr\.am|threads\.net|threads\.com|whatsapp\.com|meta\.com|messenger\.com)$/i;
export function isMetaUrl(raw) {
  try { return META_HOST.test(new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw).hostname); } catch { return false; }
}
export const isMetaName = name => /\b(meta( ads| pixel| platforms)?|facebook|instagram|whatsapp|threads)\b/i.test(String(name || ''));

// "brand.co.uk", "www.brand.co.uk/page" or "https://brand.co.uk" → https URL
export function normaliseUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) {
    if (/\s/.test(s) || !/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(s)) return null;
    s = 'https://' + s;
  }
  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol)) return null;
    u.hash = '';
    return u.toString();
  } catch { return null; }
}
export const siteOf = raw => { const u = normaliseUrl(raw); if (!u) return null; const x = new URL(u); return `${x.protocol}//${x.host}/`; };
export const hostOf = raw => { try { return new URL(normaliseUrl(raw)).hostname.replace(/^www\./, ''); } catch { return ''; } };

// A readable name from a domain: "leadpeakmedia.co.uk" → "Leadpeakmedia"
export function nameFromHost(host) {
  const core = String(host || '').replace(/^www\./, '').split('.')[0] || '';
  return core.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

// Company names compared without the legal suffix and punctuation
export function normaliseCompany(s) {
  return lc(s).replace(/&/g, ' and ').replace(/\b(ltd|limited|plc|llp|inc|uk|group|holdings|the|co)\b\.?/g, ' ').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}
// Clear match only: one name contains the other as whole words, and the
// shorter one is not a single short word.
export function sameCompany(a, b) {
  const x = normaliseCompany(a), y = normaliseCompany(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.replace(/ /g, '').length < 5) return false;
  return new RegExp(`(^| )${short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`).test(long);
}

// ── robots.txt ────────────────────────────────────────────────
async function robotsRules(origin) {
  const r = await get(origin + 'robots.txt', { allowText: true }).catch(() => null);
  if (!r || !r.ok) return [];
  const groups = [];
  let cur = null;
  for (const raw of String(r.html).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === 'user-agent') {
      if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
    } else if (cur && (k === 'disallow' || k === 'allow')) cur.rules.push({ allow: k === 'allow', path: v });
  }
  const mine = groups.filter(g => g.agents.some(a => a && BOT_NAME.toLowerCase().includes(a.replace(/\*/g, '')) && a !== '*'));
  const chosen = mine.length ? mine : groups.filter(g => g.agents.includes('*'));
  return chosen.flatMap(g => g.rules).filter(r => r.path || r.allow);
}
function robotsAllow(rules, path) {
  let best = null;
  for (const r of rules) {
    if (!r.path) continue;
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(path) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

// ── Which pages to read ───────────────────────────────────────
const SIGNUP_RX = /(sign[\s-]?up|subscribe|newsletter|register|join (us|now|free)|competition|giveaway|prize|\bwin\b|enter (now|here|to win)|free (sample|quote|guide)|get (a )?quote|offers? by email|vip|club)/i;
const PRIVACY_RX = /privacy/i;
function pickPages(homeHtml, homeUrl) {
  const host = new URL(homeUrl).hostname.replace(/^www\./, '');
  const seen = new Set([homeUrl.replace(/\/+$/, '')]);
  const same = extractLinks(homeHtml, homeUrl).filter(l => {
    try {
      const u = new URL(l.href);
      if (!/^https?:$/.test(u.protocol) || u.hostname.replace(/^www\./, '') !== host) return false;
      if (/\.(pdf|jpe?g|png|gif|svg|zip|docx?)$/i.test(u.pathname)) return false;
      return true;
    } catch { return false; }
  }).map(l => ({ ...l, href: l.href.split('#')[0] }));
  const take = (rx, n) => {
    const out = [];
    for (const l of same) {
      const key = l.href.replace(/\/+$/, '');
      if (seen.has(key)) continue;
      if (rx.test(l.text) || rx.test(new URL(l.href).pathname)) { seen.add(key); out.push(l.href); if (out.length >= n) break; }
    }
    return out;
  };
  return { privacy: take(PRIVACY_RX, 1)[0] || null, signup: take(SIGNUP_RX, 2) };
}

// ── Consent wording (shared with data.js consent-check) ───────
const GENERIC_CONSENT_PATTERNS = [
  /selected (third[- ])?partners/i, /carefully (chosen|selected)/i, /trusted partners/i,
  /third[- ]part(y|ies)/i, /group companies/i, /other (companies|organisations|organizations|brands)/i,
];
export function analyseConsentWording(wording, tradingName) {
  if (!wording || !tradingName) return { result: 'unchecked', reasons: ['Consent wording and trading name are both needed.'] };
  const w = wording.toLowerCase();
  const base = tradingName.toLowerCase().replace(/\b(ltd|limited|plc|llp|inc)\b\.?/g, '').replace(/\s+/g, ' ').trim();
  const named = !!base && w.includes(base);
  const channels = ['email', 'sms', 'text', 'phone', 'call', 'post'].filter(c => new RegExp(`\\b${c}`).test(w));
  const generic = GENERIC_CONSENT_PATTERNS.filter(rx => rx.test(wording)).map(rx => wording.match(rx)[0]);
  const reasons = [];
  if (!named) {
    reasons.push(`"${tradingName}" does not appear in the wording.`);
    if (generic.length) reasons.push(`It relies on generic wording ("${generic[0]}"), which does not cover your marketing.`);
    return { result: 'fail', named, channels, generic, reasons };
  }
  if (!channels.length) {
    reasons.push('Your organisation is named, but the wording does not say which channels (e.g. email, SMS) the consent covers.');
    return { result: 'warn', named, channels, generic, reasons };
  }
  if (generic.length) reasons.push(`Generic wording also present ("${generic[0]}"). Fine if your name is listed specifically alongside it.`);
  return { result: 'pass', named, channels, generic, reasons };
}

const CONSENT_SENTENCE = /(agree|consent|opt[\s-]?in|tick|marketing|offers|newsletter|partners|third[- ]part|contact you|send you|hear from|updates)/i;
// Read the sign-up form(s) on a page: what people agree to
export function consentFromPage(html, url, tradingName) {
  const forms = [...String(html || '').matchAll(/<form\b[\s\S]*?<\/form>/gi)].map(m => m[0])
    .filter(f => /type=["']?(email|tel)\b|name=["'][^"']*(email|phone|mobile)/i.test(f));
  const pre = extractSignals(html, url).signals.preTickedMarketingBoxes || [];
  if (!forms.length) return { found: false, url, preTicked: pre.slice(0, 2) };
  // The form with the most consent wording wins
  const scored = forms.map(f => {
    const t = htmlToText(f);
    const lines = t.split(/(?<=[.!?])\s+|\s{2,}/).filter(s => CONSENT_SENTENCE.test(s));
    return { t, wording: clip(lines.join(' '), 400), n: lines.length };
  }).sort((a, b) => b.n - a.n);
  const best = scored[0];
  const wording = best.wording || clip(best.t, 300);
  const a = analyseConsentWording(wording, tradingName || '');
  const reasons = [...(a.reasons || [])];
  let result = a.result;
  if (pre.length) { reasons.unshift('The marketing box is ticked already. Consent has to be a clear action, so a pre-ticked box never counts.'); result = 'fail'; }
  if (!best.n) { reasons.push('We found the sign-up form but no wording about marketing near it.'); if (result === 'pass') result = 'warn'; }
  return { found: true, url, wording, result, reasons, named: !!a.named, generic: a.generic || [], preTicked: pre.slice(0, 2) };
}

// ── Their privacy policy, read for the basics ─────────────────
const PRIV_CHECKS = [
  { key: 'sharing',   label: 'Says who they share data with', rx: /(share|disclose|pass|sell|provide)[^.]{0,120}(partners|third[- ]part|suppliers|service providers|other (companies|organisations|brands)|advertis)/i },
  { key: 'retention', label: 'Says how long they keep data', rx: /(retain|keep|store|hold)[^.]{0,120}(for (as long|up to|a period|\d+)|years?|months?|retention period)|retention (period|policy)/i },
  { key: 'rights',    label: 'Explains people\'s rights', rx: /(right to (object|erasure|be forgotten|access|rectif|restrict|portab)|withdraw (your )?consent|subject access)/i },
  { key: 'ico',       label: 'Mentions complaining to the ICO', rx: /(ico\.org\.uk|information commissioner)/i },
  { key: 'contact',   label: 'Gives a contact for data questions', rx: /(data protection officer|\bdpo\b|privacy@|dataprotection@|data@|contact us about (your|this))/i },
];
export function privacyFromText(text, url, tradingName) {
  const t = String(text || '');
  if (t.length < 600) return { found: false, url, status: 'unknown', answer: 'Could not read their privacy policy' };
  const items = PRIV_CHECKS.map(c => ({ key: c.key, label: c.label, ok: c.rx.test(t) }));
  const gaps = items.filter(i => !i.ok);
  const vague = GENERIC_CONSENT_PATTERNS.some(rx => rx.test(t));
  const namesYou = tradingName ? lc(t).includes(lc(tradingName).replace(/\b(ltd|limited|plc|llp)\b\.?/g, '').trim()) : null;
  return {
    found: true, url, items, gaps: gaps.map(g => g.label), vagueSharing: vague, namesYou,
    status: gaps.length >= 3 ? 'warn' : gaps.length ? 'warn' : 'ok',
    answer: gaps.length ? `${gaps.length} gap${gaps.length !== 1 ? 's' : ''}: ${gaps.map(g => g.label.toLowerCase()).join(', ')}` : 'Covers the basics',
  };
}

// ── Site Sweep's marketing checks, on their site ──────────────
function sweepFinding(key, checkId, category, severity, regulator, title, detail, ruleRef, opts = {}) {
  return { key, checkId, category, severity, regulator, title, detail, ruleRef, page: opts.page || '', excerpt: opts.excerpt || '', info: !!opts.info };
}
export function marketingFrom(pages) {
  const out = evaluateMarketing({ pages, finding: sweepFinding });
  const sev = { high: 0, medium: 1, low: 2 };
  const findings = out.findings.filter(f => !f.info).sort((a, b) => (sev[a.severity] ?? 3) - (sev[b.severity] ?? 3))
    .slice(0, 8).map(f => ({ id: f.checkId, title: f.title, detail: clip(f.detail, 260), page: f.page, excerpt: clip(f.excerpt, 160), severity: f.severity, regulator: f.regulator }));
  const high = findings.filter(f => f.severity === 'high').length;
  return {
    findings, status: high ? 'warn' : findings.length ? 'warn' : 'ok',
    answer: findings.length ? `${findings.length} thing${findings.length !== 1 ? 's' : ''} a regulator would pick up` : 'Nothing risky found on the pages we read',
  };
}

// ── Their record: ICO, ASA, CMA ───────────────────────────────
const MARKETING_ACTION = /(pecr|unsolicited|text|sms|email|call|marketing|consent|nuisance|spam|direct marketing|misleading|ad\b|advert|influencer|affiliate|price|pricing|urgency|review)/i;
export function recordFrom(items, now = Date.now()) {
  const list = (items || []).filter(Boolean).map(i => ({ ...i, ageDays: i.date ? Math.floor((now - new Date(i.date).getTime()) / DAY) : null }))
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const recent = list.filter(i => i.ageDays == null || i.ageDays <= 730);
  const serious = recent.filter(i => (i.ageDays == null || i.ageDays <= 365) && /ico|cma/i.test(i.regulator || '') && MARKETING_ACTION.test(i.summary || ''));
  return {
    items: list.slice(0, 6),
    status: serious.length ? 'bad' : recent.length ? 'warn' : 'ok',
    serious: serious.length,
    answer: !list.length ? 'No ICO, ASA or CMA action found'
      : `${list.length} regulator action${list.length !== 1 ? 's' : ''}${list[0].date ? `, latest ${list[0].date.slice(0, 7)}` : ''}`,
  };
}

const at = () => ({ base: `https://api.airtable.com/v0/${process.env.BASE_ID}`, h: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` } });
async function violationsFor(name) {
  const words = normaliseCompany(name).split(' ').filter(w => w.length > 3);
  if (!words.length || !process.env.BASE_ID) return [];
  const formula = `OR(${words.slice(0, 3).map(w => `FIND('${w.replace(/'/g, "\\'")}',LOWER({CompanyName}))`).join(',')})`;
  const { base, h } = at();
  const r = await fetch(`${base}/Violation_Database?maxRecords=20&filterByFormula=${encodeURIComponent(formula)}&sort[0][field]=DateOfAction&sort[0][direction]=desc`, { headers: h }).catch(() => null);
  if (!r || !r.ok) return [];
  const recs = (await r.json()).records || [];
  return recs.filter(x => sameCompany(x.fields.CompanyName, name)).map(x => ({
    regulator: x.fields.Regulator || '', date: x.fields.DateOfAction || null, summary: clip(x.fields.Violation, 240),
    fine: x.fields.FineAmount || null, url: x.fields.SourceUrl || x.fields.Source_URL || null, from: 'Sendwize regulator database',
  }));
}

async function webRecord(name, website) {
  if (!process.env.ANTHROPIC_API_KEY) return [];
  const who = website ? `"${name}" (website ${hostOf(website)})` : `"${name}"`;
  try {
    const r = await Promise.race([
      claudeFetch('https://api.anthropic.com/v1/messages', {
        body: JSON.stringify({
          max_tokens: 900,
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
          messages: [{ role: 'user', content: `Find UK regulator action against ${who}: ICO enforcement (fines, enforcement notices, reprimands), ASA rulings, and CMA cases. Only include actions against this exact company (or its parent or subsidiary), never a company with a similar name. Check ico.org.uk/action-weve-taken, asa.org.uk/codes-and-rulings/rulings and gov.uk/cma-cases.\n\nReturn ONLY a JSON array, newest first, at most 5:\n[{"regulator":"ICO|ASA|CMA","date":"YYYY-MM-DD","summary":"one plain sentence: what they did","fine":number_or_null,"url":"the regulator page"}]\nReturn [] if you find nothing.` }],
        }),
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 25000)),
    ]);
    if (!r.ok) return [];
    const data = await r.json();
    const text = data.content?.find(b => b.type === 'text')?.text || '';
    const m = text.match(/\[[\s\S]*\]/);
    const arr = m ? safeJSON(m[0], []) : [];
    return (Array.isArray(arr) ? arr : []).filter(x => x && /^(ICO|ASA|CMA)$/i.test(x.regulator || '') && x.summary)
      .slice(0, 5).map(x => ({ regulator: String(x.regulator).toUpperCase(), date: /^\d{4}-\d{2}-\d{2}$/.test(x.date || '') ? x.date : null, summary: clip(x.summary, 240), fine: Number(x.fine) || null, url: /^https:\/\//.test(x.url || '') ? x.url : null, from: 'Web search of regulator sites' }));
  } catch (e) { console.error('partner-watch web record non-fatal', e.message); return []; }
}

const sameAction = (a, b) => lc(a.regulator) === lc(b.regulator) && (a.date || '').slice(0, 7) === (b.date || '').slice(0, 7);
export function mergeRecord(...lists) {
  const out = [];
  for (const it of lists.flat().filter(Boolean)) if (!out.some(o => sameAction(o, it))) out.push(it);
  return out;
}

// ── One full outside check ────────────────────────────────────
// { name, kind: 'platform'|'partner'|'affiliate'|'quick', website,
//   signupUrl, tradingName, web: run the regulator web search,
//   previous: the last outside result (its record is kept) }
export async function runOutsideCheck({ name, kind = 'partner', website, signupUrl, tradingName, web = false, previous = null }) {
  const out = { checkedAt: new Date().toISOString(), version: WATCH_VERSION, pagesRead: [], skipped: [] };
  const home = siteOf(website);
  const wantsMarketing = kind !== 'platform';

  // 1. Record
  const [db, webItems] = await Promise.all([
    violationsFor(name).catch(() => []),
    web ? webRecord(name, home) : Promise.resolve([]),
  ]);
  out.record = recordFrom(mergeRecord(db, webItems, previous?.record?.items || []));

  // 2-4. Their website
  if (!home) {
    out.site = { status: 'none' };
  } else if (isMetaUrl(home)) {
    out.site = { status: 'skipped', reason: 'We do not check Facebook, Instagram or other Meta sites.' };
  } else {
    const origin = home;
    const rules = await robotsRules(origin).catch(() => []);
    const allowed = url => { try { return robotsAllow(rules, new URL(url).pathname); } catch { return false; } };
    const pages = [];
    const read = async (url, role) => {
      if (pages.length >= MAX_PAGES) return null;
      if (isMetaUrl(url)) { out.skipped.push({ url, why: 'Meta site' }); return null; }
      if (!allowed(url)) { out.skipped.push({ url, why: 'robots.txt asks us not to' }); return null; }
      const p = await get(url).catch(e => ({ ok: false, error: e.message }));
      if (!p.ok) { out.skipped.push({ url, why: p.error || 'Could not read' }); return null; }
      const sig = extractSignals(p.html, p.finalUrl || url);
      const page = { role, url: p.finalUrl || url, ok: true, html: p.html, text: sig.text, signals: sig.signals };
      pages.push(page);
      out.pagesRead.push(page.url);
      return page;
    };
    const homePage = await read(origin, 'home');
    if (!homePage) {
      out.site = { status: 'unreadable', reason: out.skipped[0]?.why || 'Could not read their website' };
    } else {
      out.site = { status: 'read' };
      const pick = pickPages(homePage.html, homePage.url);
      const signupFirst = signupUrl && !isMetaUrl(signupUrl) ? [signupUrl] : [];
      let signupPage = null;
      for (const u of [...signupFirst, ...pick.signup]) {
        const p = await read(u, 'signup');
        if (p && !signupPage) signupPage = p;
      }
      const privUrl = pick.privacy || homePage.signals?.privacyLink?.href || null;
      const privPage = privUrl ? await read(privUrl, 'privacy') : null;

      if (wantsMarketing) out.marketing = marketingFrom(pages.filter(p => p.role !== 'privacy'));
      out.privacy = privPage ? privacyFromText(privPage.text, privPage.url, tradingName) : { found: false, status: 'unknown', answer: 'No privacy policy link found on their home page' };

      // Consent: the sign-up page they gave us first, else any sign-up form we read
      if (wantsMarketing && tradingName) {
        const cands = [signupPage, ...pages.filter(p => p.role === 'home' || p.role === 'signup')].filter(Boolean);
        let consent = null;
        for (const p of cands) {
          const c = consentFromPage(p.html, p.url, tradingName);
          if (c.found) { consent = c; break; }
        }
        out.consent = consent || { found: false, result: 'unchecked', reasons: ['We could not find a sign-up form on the pages we read.'] };
        out.consent.fromSignupUrl = !!(signupUrl && consent && consent.url && hostOf(consent.url) === hostOf(signupUrl));
      }
    }
  }
  return out;
}

// Consent read from one sign-up page the member points us at (trace).
// The page can be on any host (a competition microsite, a landing page).
export async function traceSignup(url, tradingName) {
  const u = normaliseUrl(url);
  if (!u) return { ok: false, error: 'That does not look like a web address' };
  if (isMetaUrl(u)) return { ok: false, error: 'We do not check Facebook, Instagram or other Meta pages. Paste the sign-up wording instead.' };
  const origin = siteOf(u);
  const rules = await robotsRules(origin).catch(() => []);
  if (!robotsAllow(rules, new URL(u).pathname)) return { ok: false, error: 'That site asks automated tools not to read this page. Paste the sign-up wording instead.' };
  const p = await get(u).catch(e => ({ ok: false, error: e.message }));
  if (!p.ok) return { ok: false, error: p.error || 'Could not read that page' };
  const c = consentFromPage(p.html, p.finalUrl || u, tradingName);
  if (!c.found) return { ok: false, error: 'We read the page but found no sign-up form on it. If the form loads later, paste the wording instead.' };
  return { ok: true, consent: { ...c, checkedAt: today(), title: extractSignals(p.html, u).signals.title || '' } };
}

// ── What changed since last time → alerts ────────────────────
export function diffOutside(prev, next, name) {
  const out = [];
  const now = today();
  if (!prev) return out;
  for (const it of next.record?.items || []) {
    if (!(prev.record?.items || []).some(p => sameAction(p, it))) {
      out.push({ at: now, kind: 'record', tone: /ico|cma/i.test(it.regulator) ? 'r' : 'y', title: `${it.regulator} action against ${name}`, text: it.summary, url: it.url || null });
    }
  }
  const pf = new Set((prev.marketing?.findings || []).map(f => f.id));
  const nf = new Set((next.marketing?.findings || []).map(f => f.id));
  const added = (next.marketing?.findings || []).filter(f => !pf.has(f.id));
  const gone = (prev.marketing?.findings || []).filter(f => !nf.has(f.id));
  if (added.length && next.site?.status === 'read') out.push({ at: now, kind: 'marketing', tone: 'y', title: `New on ${name}'s website: ${added[0].title}`, text: added[0].detail });
  if (gone.length && next.site?.status === 'read') out.push({ at: now, kind: 'fixed', tone: 'g', title: `${name} fixed ${gone.length === 1 ? 'an issue' : gone.length + ' issues'} on their website`, text: gone.map(g => g.title).slice(0, 2).join('; ') });
  const pc = prev.consent?.result, nc = next.consent?.result;
  if (pc && nc && pc !== nc) {
    if (nc === 'fail') out.push({ at: now, kind: 'consent', tone: 'r', title: `${name}'s sign-up form no longer covers you`, text: (next.consent.reasons || [])[0] || '' });
    if (nc === 'pass' && pc === 'fail') out.push({ at: now, kind: 'fixed', tone: 'g', title: `${name}'s sign-up form now names you`, text: 'Consent collected from now on covers your marketing.' });
  }
  return out;
}
export function pushHistory(watch, entries) {
  if (!entries?.length) return watch;
  watch.history = [...entries, ...(watch.history || [])].slice(0, HISTORY_MAX);
  return watch;
}

// ── The partner's own fix list (self-check link) ─────────────
export function fixList(outside, { brand = 'us', livePages = null, site = null } = {}) {
  const items = [];
  const abs = p => { if (!p) return null; try { return new URL(p, site || undefined).toString(); } catch { return /^https?:/.test(p) ? p : null; } };
  const o = outside || {};
  if (o.consent?.found && o.consent.result === 'fail') {
    if ((o.consent.preTicked || []).length) items.push({ key: 'preticked', title: 'Untick the marketing box by default', detail: 'Consent has to be a clear action. A box that starts ticked never counts (PECR and UK GDPR).', page: o.consent.url });
    if (!o.consent.named) items.push({ key: 'name', title: `Name ${brand} on your sign-up form`, detail: `Consent only covers ${brand}'s marketing if people saw ${brand}'s name when they signed up. "Selected partners" is not enough.`, page: o.consent.url });
  }
  for (const f of o.marketing?.findings || []) items.push({ key: 'mk-' + f.id, title: f.title, detail: f.detail, page: f.page });
  for (const g of o.privacy?.gaps || []) items.push({ key: 'pv-' + g.toLowerCase().replace(/[^a-z]+/g, '-'), title: `Privacy policy: ${g.charAt(0).toLowerCase() + g.slice(1)}`, detail: 'A UK privacy notice has to cover this (UK GDPR Articles 13 and 14).', page: o.privacy.url });
  for (const p of (livePages || []).filter(x => x.read && !x.adLabel)) items.push({ key: 'ad-' + p.url, title: `Add an ad label to your post about ${brand}`, detail: 'Paid posts must be obviously identifiable as ads, for example "#ad" at the start (CAP Code 2.1).', page: p.url });
  return items.slice(0, 10).map(i => ({ ...i, page: abs(i.page) }));
}

// ── Signed self-check links (no table needed) ────────────────
const b64 = s => Buffer.from(s).toString('base64url');
const unb64 = s => { try { return Buffer.from(s, 'base64url').toString(); } catch { return ''; } };
function sig(payload) {
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) throw new Error('INTERNAL_API_SECRET not set');
  return createHmac('sha256', secret).update('partner-check|' + payload).digest('base64url').slice(0, 32);
}
export function signPartnerLink(type, recordId, days = 60) {
  const payload = `${type}.${recordId}.${Date.now() + days * DAY}`;
  return `${b64(payload)}.${sig(payload)}`;
}
export function readPartnerLink(token) {
  const [p, s] = String(token || '').split('.');
  const payload = unb64(p || '');
  if (!payload || !s) return null;
  let good = false;
  try { const a = Buffer.from(sig(payload)), b = Buffer.from(s); good = a.length === b.length && timingSafeEqual(a, b); } catch { good = false; }
  if (!good) return null;
  const [type, recordId, exp] = payload.split('.');
  if (!type || !recordId || !(Number(exp) > Date.now())) return null;
  return { type, recordId };
}

// ── Same-day regulator alerts (regulatory-feed-update.js) ─────
// A new ICO / ASA / CMA action is matched against every register name.
// Clear matches only (sameCompany). Each match gets the action added to
// its record and a "What changed" alert. Returns the members to email.
const REGISTERS = [
  { type: 'platform', table: 'Vendor_Register', field: 'VendorName' },
  { type: 'partner', table: 'Partner_Register', field: 'PartnerName' },
  { type: 'affiliate', table: 'Affiliate_Register', field: 'AffiliateName' },
];
export async function flagThirdParties(item, atFetchFn) {
  const company = String(item?.companyName || '').trim();
  const words = normaliseCompany(company).split(' ').filter(w => w.length > 3);
  if (!company || !words.length || !process.env.BASE_ID) return [];
  const action = { regulator: String(item.regulator || '').toUpperCase(), date: item.publishedDate || today(), summary: clip(item.rulingSummary, 240), fine: item.fineAmount || null, url: item.url || item.sourceUrl || null, from: 'Regulator feed' };
  const { base, h } = at();
  const hits = [];
  for (const reg of REGISTERS) {
    const formula = `FIND('${words[0].replace(/'/g, "\\'")}',LOWER({${reg.field}}))`;
    const r = await atFetchFn(`${base}/${reg.table}?maxRecords=100&filterByFormula=${encodeURIComponent(formula)}`, { headers: h }).catch(() => null);
    if (!r || !r.ok) continue;
    for (const rec of (await r.json()).records || []) {
      const name = rec.fields[reg.field];
      if (!sameCompany(name, company) || /^Hidden by member/i.test(rec.fields.Notes || '')) continue;
      const w = readWatch(rec.fields);
      const prev = w.outside?.record?.items || [];
      if (prev.some(p => sameAction(p, action))) continue;
      w.outside = { ...(w.outside || {}), record: recordFrom(mergeRecord([action], prev)) };
      pushHistory(w, [{ at: today(), kind: 'record', tone: /ICO|CMA/.test(action.regulator) ? 'r' : 'y', title: `${action.regulator} action against ${name}`, text: action.summary, url: action.url }]);
      const p = await atFetchFn(`${base}/${reg.table}/${rec.id}`, { method: 'PATCH', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { WatchJson: JSON.stringify(w) } }) }).catch(() => null);
      if (p && p.ok) hits.push({ userId: rec.fields.UserID, name, type: reg.type, recordId: rec.id, action });
    }
  }
  return hits;
}
