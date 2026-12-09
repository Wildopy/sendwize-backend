// ─────────────────────────────────────────────────────────────
// SENDWIZE — site-sweep.js v1.4
// v1.4: always-on marketing checks (_marketing-sweep.js): sign-up forms
//   and pop-ups, cookie-banner dark patterns, countdowns that reset and
//   urgency that never ends, always-on claims in the header and footer,
//   reviews under the DMCCA, and influencer pages with no ad label. The
//   sweep now also reads the sale/offer page and any partner page. Every
//   finding is enriched (_sweep-enrich.js) with the exact element, a real
//   published case, a £ figure from the exposure engine and a
//   ready-to-paste fix. New score category 'marketing'.
// v1.3: terms checks (_terms-check.js): what a consumer seller's terms
//   should cover (14-day cancellation, returns, statutory rights, trader,
//   subscriptions) and where the site promises something the terms
//   contradict. New score category 'terms'. Sweeps run when the member
//   asks, plus an optional monthly re-sweep (SweepCadence).
// v1.2: each sweep records `trackers` (one entry per vendor: fired before
// consent, seen in source) and passes them to the Commercial Relationships
// register (data.js sweep-trackers), which marks the matching vendors'
// cookie checks with verified evidence.
// v1.1: every request authenticated via _auth.js (verified member id
// replaces any userId from the browser); internal calls carry the secret.
//
// One-off, site-wide compliance sweep of a VERIFIED domain.
// Flags major gaps, scores the site, and feeds the dashboard
// through the existing fix pipeline (/api/generate-fix → £ exposure).
//
// Actions:
//   POST ?action=start   { userId, domain }  → record + verification instructions (idempotent)
//   POST ?action=verify  { userId, domain }  → checks meta tag, /.well-known file, DNS TXT
//   POST ?action=email-link { domain, email } → emails a confirm link to an address AT the domain
//   POST ?action=send-steps { domain, email } → emails the tag/file/DNS steps to whoever runs the site
//   GET  ?action=confirm  (public, signed link) → marks the domain verified
//
// OWNERSHIP, IN ORDER OF EFFORT (no code needed for the first two):
//   1. Signed up with an address at the domain, and Memberstack has
//      confirmed that inbox → verified automatically on start.
//   2. A link emailed to any address at the domain (you@, info@, a
//      colleague) → one click. The link is signed, so no extra fields.
//   3. Meta tag, file or DNS record, or "send these steps" to whoever
//      runs the website, for any platform.
//   POST ?action=run     { userId, domain }  → runs the sweep (verified domains only)
//   GET  ?action=get     userId[, domain]    → latest result (for the page and dashboard)
//   POST ?action=cadence { userId, domain, cadence: 'monthly'|'' } → turn the monthly re-check on/off
//   GET  ?action=scheduled (cron/internal only) → re-runs verified domains set to
//        'monthly' whose last sweep is 30+ days old (up to 20 a day), and emails
//        the member only when the re-check finds something new
//
// RUNS ON REQUEST: a sweep only ever runs when the member presses Run, or
// when they have switched on the monthly re-check for that domain.
//
// CHECK OWNERSHIP (no duplication with Campaign Defence):
//   Site Sweep owns site-wide checks: cookies and trackers, privacy
//   and cookie notices, sign-up consent (pre-ticked boxes, privacy
//   link at capture, pop-ups), business identity, reviews, and (v1.4)
//   what the site does all the time: timers that reset, urgency that
//   never ends, claims in the header/footer, unlabelled partner pages.
//   Campaign Defence's page scan owns each campaign's own offer and
//   claim checks (pricing, a campaign's urgency and scarcity, claim
//   conflicts, ad disclosure on pages the campaign links to).
//
// IDEMPOTENT RE-RUNS:
//   One record per user + domain. Every finding has a stable key
//   (check id, plus page path for per-page checks). Keys that have
//   already produced a fix are stored in FixKeysJson, so running the
//   sweep again — the same day or a month later — never adds a fix
//   twice. Re-runs report what is new and what has been resolved.
//   A run lock stops two sweeps on the same domain running at once.
//
// DETERMINISTIC BY DESIGN:
//   No AI judgement in the sweep itself. Same site in, same findings
//   out, so re-runs do not flip-flop and every finding is explainable.
//
// Optional headless browser (recommended) for the cookie test:
//   npm i @sparticuz/chromium puppeteer-core
//   Without it, cookie behaviour is assessed from page source only and
//   the result says so. Set SITE_SWEEP_BROWSER=off to disable.
//
// Airtable table: Site_Sweeps
//   UserID, Domain, VerificationToken, VerificationMethod, VerifiedAt,
//   Status, SweepJson (long text), FixKeysJson (long text), SiteScore
//   (number), LastSweptAt, RunStartedAt, RunCount (number), CreatedAt,
//   SweepCadence (single line text, optional: 'monthly' or empty)
// ─────────────────────────────────────────────────────────────
import { promises as dns } from 'node:dns';
import { setCors } from './_cors.js';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { atFetch } from './_airtable.js';
import { requireAuth, requireFeature, internalHeaders, CORS_HEADERS, memberLogin } from './_auth.js';
import { sendEmail, emailLayout, escHtml, isEmail } from './_email.js';
import { checkLimit } from './_limits.js';
import { fetchPage, extractSignals, extractLinks, isSafePublicUrl, resolvesPublic } from './_page-scan.js';
import { sweepTrackers } from './_processor-rules.js';
import { evaluateTerms } from './_terms-check.js';
import { evaluateMarketing } from './_marketing-sweep.js';
import { enrichFindings, brandFrom } from './_sweep-enrich.js';
import { memberEmail } from './_email.js';

const APP_URL       = 'https://sendwize-backend.vercel.app';
const TABLE         = 'Site_Sweeps';
const SWEEP_VERSION = '1.4';
const MAX_PAGES     = 10;
const RELOAD_GAP_MS = 4000; // second load of pages with a countdown
const RUN_LOCK_MS   = 3 * 60 * 1000;
const META_NAME     = 'sendwize-verification';
const DNS_PREFIX    = 'sendwize-verification=';
const FILE_PATH     = '/.well-known/sendwize-verification.txt';

// Fix types this tool emits. The six marked NEW are mapped by
// generate-fix.js v7.4 onto existing ICO ranges (consent_missing /
// data_quality). Give them their own ranges later if you want.
export const SITE_FIX_MAP = {
  cookies_trackers_before_consent: 'cookie_trackers_before_consent', // NEW
  cookies_no_consent_banner:       'cookie_banner_missing',          // NEW
  cookies_no_reject_option:        'cookie_reject_missing',          // NEW
  cookies_no_policy:               'cookie_policy_missing',          // NEW
  privacy_no_notice:               'no_privacy_policy',
  privacy_notice_unreachable:      'no_privacy_policy',
  privacy_notice_incomplete:       'privacy_notice_incomplete',      // NEW
  capture_pre_ticked:              'invalid_consent_mechanism',
  capture_no_privacy_link:         'privacy_notice_at_capture',      // NEW
  // v1.3 terms checks (_terms-check.js), all on the CMA consumer-law range
  terms_missing:                   'consumer_terms',
  terms_no_cancellation:           'consumer_terms',
  terms_no_returns:                'consumer_terms',
  terms_excludes_rights:           'consumer_terms',
  terms_subscription:              'consumer_terms',
  terms_mismatch_free_returns:     'consumer_terms',
  terms_mismatch_return_days:      'consumer_terms',
  terms_mismatch_guarantee:        'consumer_terms',
  // v1.4 marketing checks (_marketing-sweep.js)
  cookies_reject_layer_down:       'cookie_reject_missing',
  cookies_reject_less_prominent:   'cookie_reject_missing',
  signup_sms_wording:              'invalid_consent_mechanism',
  signup_purpose_unclear:          'invalid_consent_mechanism',
  signup_discount_terms:           'missing_terms',
  popup_hidden_decline:            'invalid_consent_mechanism',
  urgency_timer_resets:            'fake_urgency',
  urgency_never_ends:              'fake_urgency',
  scarcity_never_changes:          'fake_scarcity',
  claim_superlative_claim:         'misleading_claim',
  claim_credential_claim:          'misleading_claim',
  claim_green_claim:               'misleading_claim',
  claim_performance_claim:         'misleading_claim',
  claim_medicinal_claim:           'unauthorised_health_claim',
  reviews_only_top:                'fake_reviews',
  reviews_no_check_statement:      'fake_reviews',
  ad_label_missing:                'affiliate_ad_disclosure',
};

const SCORE_CATEGORIES = [
  { id: 'cookies',   label: 'Cookies & tracking',      max: 25 },
  { id: 'privacy',   label: 'Privacy notice',          max: 15 },
  { id: 'capture',   label: 'Data capture',            max: 15 },
  { id: 'marketing', label: 'Marketing on your site',  max: 20, covers: ['marketing', 'reviews'] },
  { id: 'terms',     label: 'Terms & consumer rights', max: 15 },
  { id: 'identity',  label: 'Business identity',       max: 10 },
];

// ── Small helpers ─────────────────────────────────────────────
const esc = s => String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const nowIso = () => new Date().toISOString();
const CADENCE_MS = 30 * 24 * 60 * 60 * 1000;
const SCHEDULED_MAX = 20;

function airtableCtx() {
  const token = process.env.AIRTABLE_TOKEN;
  const base = `https://api.airtable.com/v0/${process.env.BASE_ID}`;
  return { token, base, authH: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}

export function normaliseDomain(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return null;
  if (!/^https?:\/\//.test(s)) s = 'https://' + s;
  let host;
  try { host = new URL(s).hostname; } catch { return null; }
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  if (!/^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(host)) return null;
  if (!isSafePublicUrl('https://' + host).ok) return null;
  return host;
}

function hostMatches(href, domain) {
  try {
    const h = new URL(href).hostname.toLowerCase().replace(/^www\./, '');
    return h === domain || h.endsWith('.' + domain);
  } catch { return false; }
}

function pathOf(url) {
  try { const u = new URL(url); return (u.pathname || '/').replace(/\/+$/, '') || '/'; } catch { return '/'; }
}

function safeJson(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }

// Turns an Airtable error response into a thrown error with a message a
// person can act on. Without this, a missing field or table surfaced as a
// bare "Internal server error" (or the raw Airtable status) in the browser.
async function airtableError(r, step) {
  const body = await r.text().catch(() => '');
  let type = '', message = '';
  try {
    const j = JSON.parse(body);
    type = j?.error?.type || (typeof j?.error === 'string' ? j.error : '');
    message = j?.error?.message || '';
  } catch { /* not JSON */ }
  let hint;
  if (r.status === 404 || r.status === 403 || type === 'TABLE_NOT_FOUND' || type === 'INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND') {
    hint = `The ${TABLE} table could not be found in Airtable. Check it exists in the base and the token can access it.`;
  } else if (type === 'UNKNOWN_FIELD_NAME' || type === 'INVALID_FILTER_BY_FORMULA' || type === 'INVALID_SORT_FIELD' || /unknown field/i.test(message)) {
    hint = `The ${TABLE} table in Airtable is missing a field the Site sweep needs (${message || type}). Fields needed: ${REQUIRED_FIELDS.join(', ')}.`;
  } else if (type === 'INVALID_VALUE_FOR_COLUMN' || type === 'INVALID_MULTIPLE_CHOICE_OPTIONS') {
    hint = `A field in the ${TABLE} table has the wrong type in Airtable (${message || type}).`;
  } else {
    hint = `Airtable error ${r.status}${message ? `: ${message}` : ''}`;
  }
  console.error(`site-sweep Airtable ${step} failed:`, r.status, body.slice(0, 500));
  const e = new Error(hint);
  e.setup = true;
  return e;
}

const REQUIRED_FIELDS = [
  'UserID', 'Domain', 'VerificationToken', 'VerificationMethod', 'VerifiedAt', 'Status',
  'SweepJson', 'FixKeysJson', 'SiteScore', 'LastSweptAt', 'RunStartedAt', 'RunCount', 'CreatedAt',
];

async function findRecord(ctx, userId, domain) {
  const formula = encodeURIComponent(`AND({UserID}='${esc(userId)}',{Domain}='${esc(domain)}')`);
  const r = await atFetch(`${ctx.base}/${TABLE}?filterByFormula=${formula}&maxRecords=1`, { headers: { Authorization: `Bearer ${ctx.token}` } });
  if (!r.ok) throw await airtableError(r, 'lookup');
  return (await r.json()).records?.[0] || null;
}

// typecast lets Airtable add a missing single-select option (e.g. a Status
// of "running") instead of rejecting the whole write with a 422
async function patchRecord(ctx, id, fields) {
  const r = await atFetch(`${ctx.base}/${TABLE}/${id}`, { method: 'PATCH', headers: ctx.authH, body: JSON.stringify({ fields, typecast: true }) });
  if (!r.ok) throw await airtableError(r, 'update');
  return r.json();
}

function verificationInstructions(domain, token) {
  return {
    token,
    meta: { tag: `<meta name="${META_NAME}" content="${token}">`, where: `Add to the <head> of https://${domain}/` },
    dns:  { type: 'TXT', host: domain, value: `${DNS_PREFIX}${token}` },
    file: { url: `https://${domain}${FILE_PATH}`, contents: token },
  };
}

// ── Email confirmation (no code needed) ───────────────────────
// Addresses on shared platform domains can't prove ownership of a site
// hosted there (anyone@netlify.app would match every Netlify site).
const SHARED_HOSTS = ['netlify.app', 'vercel.app', 'webflow.io', 'myshopify.com', 'wixsite.com', 'squarespace.com',
  'github.io', 'wordpress.com', 'pages.dev', 'herokuapp.com', 'framer.website', 'carrd.co', 'godaddysites.com'];
// Second-level suffixes nobody can have an inbox on (a@co.uk must not match brand.co.uk)
const PUBLIC_SUFFIX = /^(co|org|me|ltd|plc|net|ac|gov|com|nhs|sch|police|mod)\.[a-z]{2}$/;

export function emailMatchesDomain(email, domain) {
  if (!isEmail(email) || !domain) return false;
  const ed = email.trim().toLowerCase().split('@').pop().replace(/^www\./, '');
  if (SHARED_HOSTS.includes(ed) || PUBLIC_SUFFIX.test(ed) || !ed.includes('.')) return false;
  // you@brand.co.uk for brand.co.uk or shop.brand.co.uk; you@mail.brand.co.uk for brand.co.uk
  return ed === domain || domain.endsWith('.' + ed) || ed.endsWith('.' + domain);
}

const LINK_TTL_MS = 48 * 60 * 60 * 1000;
function linkSig(recordId, email, exp) {
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) throw new Error('INTERNAL_API_SECRET not set');
  return createHmac('sha256', secret).update(`site-sweep-confirm|${recordId}|${email.toLowerCase()}|${exp}`).digest('hex').slice(0, 40);
}
function sigOk(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

async function getRecordById(ctx, id) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(String(id || ''))) return null;
  const r = await atFetch(`${ctx.base}/${TABLE}/${id}`, { headers: { Authorization: `Bearer ${ctx.token}` } });
  if (r.status === 404) return null;
  if (!r.ok) throw await airtableError(r, 'lookup');
  return r.json();
}

// Verified automatically when the member's confirmed sign-in email is at the domain
async function tryLoginEmail(ctx, record, userId) {
  if (record.fields.VerifiedAt || !String(userId).startsWith('mem_')) return { record, loginEmail: null };
  const login = await memberLogin(userId);
  const matches = login?.email && emailMatchesDomain(login.email, record.fields.Domain);
  if (matches && login.verified) {
    const updated = await patchRecord(ctx, record.id, { VerificationMethod: 'login_email', VerifiedAt: nowIso(), Status: record.fields.SweepJson ? 'complete' : 'verified' });
    return { record: updated, loginEmail: login.email };
  }
  return { record, loginEmail: matches ? login.email : null };
}

function publicView(record) {
  const f = record.fields || {};
  return {
    sweepId: record.id,
    domain: f.Domain,
    status: f.Status || 'unverified',
    verified: !!f.VerifiedAt,
    verifiedAt: f.VerifiedAt || null,
    verificationMethod: f.VerificationMethod || null,
    verification: f.VerifiedAt ? null : verificationInstructions(f.Domain, f.VerificationToken),
    lastSweptAt: f.LastSweptAt || null,
    cadence: f.SweepCadence === 'monthly' ? 'monthly' : '',
    nextCheckAt: f.SweepCadence === 'monthly' && f.LastSweptAt ? new Date(Date.parse(f.LastSweptAt) + CADENCE_MS).toISOString() : null,
    runCount: f.RunCount || 0,
    siteScore: typeof f.SiteScore === 'number' ? f.SiteScore : null,
    sweep: withTrackers(safeJson(f.SweepJson, null)),
  };
}

// Sweeps saved before v1.2 have no `trackers`: rebuild them from the
// tracker names (seen only, since the live-test detail was not kept)
function withTrackers(sweep) {
  if (!sweep || Array.isArray(sweep.trackers)) return sweep;
  return { ...sweep, trackers: sweepTrackers({ seenInSource: sweep.thirdParties || [] }) };
}

// Tell the register which trackers the sweep found, so vendors there get
// verified evidence on their cookie checks. Non-fatal.
async function syncRegister(userId, domain, sweep) {
  try {
    const r = await fetch(`${APP_URL}/api/data?action=sweep-trackers`, {
      method: 'POST', headers: internalHeaders(),
      body: JSON.stringify({ userId, domain, sweptAt: sweep.completedAt, trackers: sweep.trackers || [] }),
    });
    if (!r.ok) throw new Error(`data ${r.status}`);
    return await r.json();
  } catch (e) {
    console.error('Register sync failed (non-fatal):', e.message);
    return null;
  }
}

// ── Verification ──────────────────────────────────────────────
async function fetchSmallText(rawUrl) {
  let current = rawUrl;
  for (let hop = 0; hop < 4; hop++) {
    const safe = isSafePublicUrl(current);
    if (!safe.ok) return { ok: false, error: safe.reason };
    const dnsOk = await resolvesPublic(new URL(safe.url).hostname);
    if (!dnsOk.ok) return { ok: false, error: dnsOk.reason };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const r = await fetch(safe.url, { redirect: 'manual', signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Sendwize-Verify/1.0)' } });
      if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { current = new URL(r.headers.get('location'), safe.url).toString(); continue; }
      if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
      return { ok: true, text: (await r.text()).slice(0, 2000) };
    } catch (e) {
      return { ok: false, error: e.name === 'AbortError' ? 'Timed out' : e.message };
    } finally { clearTimeout(timer); }
  }
  return { ok: false, error: 'Too many redirects' };
}

async function checkMeta(domain, token) {
  let reached = false, otherCode = false;
  for (const u of [`https://${domain}/`, `https://www.${domain}/`]) {
    const p = await fetchPage(u);
    if (!p.ok) continue;
    reached = true;
    const nameRe = new RegExp(`name=["']?${META_NAME}["']?`, 'i');
    const tags = (p.html.match(/<meta\b[^>]*>/gi) || []).filter(m => nameRe.test(m));
    if (tags.some(m => m.includes(token))) return { ok: true };
    if (tags.length) otherCode = true;
  }
  if (otherCode) return { ok: false, reason: 'We found the Sendwize tag on your homepage, but with a different code. Each website address has its own code, so copy the one shown here for this address.' };
  return { ok: false, reason: reached ? 'We reached your homepage but the Sendwize tag isn\'t on it yet. If you just published it, wait a minute and try again.' : `We couldn't reach https://${domain}/. Check the address is right and the site is live.` };
}

async function checkFile(domain, token) {
  for (const u of [`https://${domain}${FILE_PATH}`, `https://www.${domain}${FILE_PATH}`]) {
    const r = await fetchSmallText(u);
    if (r.ok && r.text.trim().includes(token)) return { ok: true };
  }
  return { ok: false, reason: 'Verification file not found or does not contain the code.' };
}

async function checkDns(domain, token) {
  try {
    const recs = await dns.resolveTxt(domain);
    if (recs.map(r => r.join('').trim()).includes(DNS_PREFIX + token)) return { ok: true };
    return { ok: false, reason: 'TXT record not found yet. DNS changes can take up to an hour to appear.' };
  } catch (e) {
    return { ok: false, reason: ['ENODATA', 'ENOTFOUND'].includes(e.code) ? 'No TXT record found yet.' : 'DNS lookup failed.' };
  }
}

// ── Headless cookie test (optional) ───────────────────────────
const TRACKER_REQUESTS = [
  ['Google Analytics',  /google-analytics\.com\/(g\/)?collect|region\d+\.google-analytics\.com|analytics\.google\.com\/g\/collect/i],
  ['Google Ads',        /googleadservices\.com|doubleclick\.net|googlesyndication\.com/i],
  ['Meta Pixel',        /facebook\.com\/tr[/?]/i],
  ['TikTok Pixel',      /analytics\.tiktok\.com\/api/i],
  ['Microsoft Ads',     /bat\.bing\.com\/action/i],
  ['Microsoft Clarity', /\.clarity\.ms\/collect/i],
  ['Hotjar',            /hotjar\.(com|io)/i],
  ['LinkedIn Insight',  /px\.ads\.linkedin\.com/i],
  ['Pinterest Tag',     /ct\.pinterest\.com/i],
  ['Snap Pixel',        /tr\.snapchat\.com/i],
  ['Criteo',            /criteo\.(com|net)/i],
  ['X (Twitter) Ads',   /analytics\.twitter\.com|t\.co\/i\/adsct/i],
];
const TRACKING_COOKIE = /^(_ga|_gid|_gat|_gcl_|_fbp|_fbc|_ttp|_tt_|_uet|_hj|_clck|_clsk|_pin_|_scid|_rdt_|li_|bcookie|lidc|IDE$|test_cookie$|MUID$|personalization_id$)/;

async function browserCookieTest(url) {
  if (process.env.SITE_SWEEP_BROWSER === 'off') return { status: 'unavailable', reason: 'Browser check disabled' };
  let chromium, puppeteer;
  try {
    chromium = (await import('@sparticuz/chromium')).default;
    puppeteer = (await import('puppeteer-core')).default;
  } catch {
    return { status: 'unavailable', reason: 'Headless browser not installed' };
  }
  let browser;
  try {
    browser = await puppeteer.launch({
      args: chromium.args, defaultViewport: { width: 1280, height: 900 },
      executablePath: await chromium.executablePath(), headless: true,
    });
    const page = await browser.newPage();
    const hits = new Map();
    page.on('request', req => {
      const u = req.url();
      for (const [name, re] of TRACKER_REQUESTS) if (re.test(u) && !hits.has(name)) hits.set(name, u.slice(0, 140));
    });
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 20000 });
    await new Promise(r => setTimeout(r, 2500)); // let late tags fire — no clicks, so nothing is consented
    const client = await page.target().createCDPSession();
    const { cookies } = await client.send('Network.getAllCookies');
    const trackingCookies = [...new Set((cookies || []).map(c => c.name).filter(n => TRACKING_COOKIE.test(n)))];
    const banner = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]'));
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const shown = els.filter(visible)
        .map(el => ({ t: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().toLowerCase(), r: el.getBoundingClientRect() }))
        .filter(x => x.t && x.t.length < 40);
      const texts = shown.map(x => x.t);
      // v1.4: on-screen size of the first accept and reject, to compare prominence
      const area = re => { const x = shown.find(y => re.test(y.t)); return x ? Math.round(x.r.width * x.r.height) : 0; };
      return {
        sizes: { accept: area(/\b(accept|allow|agree)\b/), reject: area(/\b(reject|decline|deny|refuse|necessary only|only necessary|essential only|only essential)\b/) },
        accept: texts.filter(t => /\b(accept|allow|agree|got it)\b/.test(t)).slice(0, 3),
        reject: texts.filter(t => /\b(reject|decline|deny|refuse|necessary only|only necessary|essential only|only essential|strictly necessary|continue without)\b/.test(t)).slice(0, 3),
        manage: texts.filter(t => /\b(manage|preferences|settings|customi[sz]e|options)\b/.test(t)).slice(0, 3),
      };
    });
    return { status: 'ok', preConsentTrackers: [...hits].map(([name, sample]) => ({ name, sample })), trackingCookies, banner };
  } catch (e) {
    return { status: 'failed', reason: String(e.message || e).slice(0, 200) };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

// ── Page discovery ────────────────────────────────────────────
const PAGE_ROLES = [
  ['privacy', /privacy/i],
  ['cookies', /cookie/i],
  ['terms',   /terms|conditions|t\s?&\s?c/i],
  ['returns', /returns|refund/i],
  ['signup',  /sign[\s-]?up|register|newsletter|subscribe|join|create[\s-]?account/i],
  ['contact', /contact|about/i],
  // v1.4: where always-on urgency and partner content live
  ['offers',  /\bsale\b|offers?|deals?|black[\s-]?friday|cyber[\s-]?monday|clearance|promo/i],
  ['partner', /partner|picks|collab|influencer|ambassador|affiliate|['’]s edit|gift[\s-]?guide/i],
];

function discoverPages(homeHtml, homeUrl, domain) {
  const links = extractLinks(homeHtml, homeUrl).filter(l => hostMatches(l.href, domain));
  const chosen = new Map(); // role -> url
  for (const [role, re] of PAGE_ROLES) {
    const hit = links.find(l => re.test(l.text) || re.test(pathOf(l.href)));
    if (hit) {
      const clean = hit.href.split('#')[0];
      if (clean !== homeUrl.split('#')[0]) chosen.set(role, clean);
    }
  }
  return chosen;
}

// ── Deterministic checks ──────────────────────────────────────
const PRIVACY_ELEMENTS = [
  ['controller', 'Who the controller is and how to contact them', /data controller|\bcontroller\b|who we are|contact us/i],
  ['purposes',   'What personal data is used for',               /purposes?|how we use|we use (your|the) (personal )?(data|information)/i],
  ['lawful',     'Lawful basis for each use',                    /lawful basis|legal basis|legitimate interests?/i],
  ['retention',  'How long data is kept',                        /retain|retention|how long we (keep|store|hold)/i],
  ['rights',     'Individual rights',                            /your rights|right (of|to) access|right to (erasure|be forgotten|object|rectification)|data subject rights/i],
  ['complaint',  'Right to complain to the ICO',                 /information commissioner|ico\.org\.uk|\bico\b/i],
  ['sharing',    'Who data is shared with',                      /third part(y|ies)|recipients|processors?|share (your|personal)/i],
  ['transfers',  'International transfers',                      /international (data )?transfers?|outside (the )?(uk|united kingdom|eea|european economic area)|adequacy|standard contractual clauses|\bidta\b/i],
];
const COMPANY_NO = /\b(company|registration|reg\.?|registered)\s*(no\.?|number|num)?\.?\s*:?\s*(SC|NI|OC|SO|NC|R0)?\d{6,8}\b|registered in (england|scotland|northern ireland|wales)/i;
const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/;

function finding(key, checkId, category, severity, regulator, title, detail, ruleRef, opts = {}) {
  return {
    key, checkId, category, severity, regulator, title, detail, ruleRef,
    page: opts.page || '', excerpt: opts.excerpt || '',
    evidenceType: opts.evidenceType || 'page_observed',
    confidence: opts.confidence || 'medium',
    // v1.4: richer detail (element, evidence lines, Copy Checker issue, a pinned case)
    ...(opts.element ? { element: opts.element } : {}),
    ...(opts.evidence?.length ? { evidence: opts.evidence.slice(0, 4) } : {}),
    ...(opts.issue ? { issue: opts.issue } : {}),
    ...(opts.caseId ? { caseId: opts.caseId } : {}),
    ...(opts.info ? { info: true } : {}),
    ...(opts.noCase ? { noCase: true } : {}),
  };
}

export function evaluateSite({ domain, pages, browser, sector = null, reloads = {}, previous = null, now = Date.now() }) {
  const findings = [];
  const notes = [];
  const ok = pages.filter(p => p.ok);
  const byRole = role => ok.find(p => p.role === role);
  const union = key => [...new Set(ok.flatMap(p => p.signals[key] || []))];

  const staticTrackers = union('trackersInSource');
  const cmps = union('consentPlatformInSource');
  const reviews = union('reviewWidgets');
  const browserTrackers = browser?.status === 'ok' ? browser.preConsentTrackers.map(t => t.name) : [];
  const thirdParties = [...new Set([...staticTrackers, ...browserTrackers])];

  // ── Cookies & tracking ──
  const privacyPage = byRole('privacy');
  const cookiesPage = byRole('cookies');
  const cookieInfoInPrivacy = privacyPage ? (privacyPage.text.match(/cookie/gi) || []).length >= 3 : false;

  if (browser?.status === 'ok') {
    const pre = browser.preConsentTrackers;
    const cks = browser.trackingCookies;
    if (pre.length || cks.length) {
      findings.push(finding('cookies_trackers_before_consent', 'cookies_trackers_before_consent', 'cookies', 'high', 'ICO',
        'Tracking starts before a consent choice',
        `With no consent given, the homepage ${pre.length ? `sent data to ${pre.map(t => t.name).join(', ')}` : ''}${pre.length && cks.length ? ' and ' : ''}${cks.length ? `set tracking cookies (${cks.slice(0, 6).join(', ')})` : ''}. Non-essential cookies and similar technologies need consent before they are used.`,
        'PECR Reg 6', { page: '/', confidence: 'high' }));
    }
    const hasBanner = browser.banner.accept.length || browser.banner.reject.length;
    if (!hasBanner) {
      if (cmps.length) notes.push(`A consent tool (${cmps.join(', ')}) was detected, but its banner could not be read automatically. Check the reject option manually.`);
      else if (thirdParties.length || cks.length) {
        findings.push(finding('cookies_no_consent_banner', 'cookies_no_consent_banner', 'cookies', 'high', 'ICO',
          'No cookie consent banner identified',
          `Tracking technologies were found (${thirdParties.concat(cks).slice(0, 6).join(', ')}) but no consent banner with accept or reject options was identified on the homepage.`,
          'PECR Reg 6', { page: '/', confidence: 'medium' }));
      }
    } else if (browser.banner.accept.length && !browser.banner.reject.length) {
      findings.push(finding('cookies_no_reject_option', 'cookies_no_reject_option', 'cookies', 'medium', 'ICO',
        'No reject option alongside accept',
        `The consent banner offers "${browser.banner.accept[0]}" but no equally prominent way to reject was identified${browser.banner.manage.length ? ` (only "${browser.banner.manage[0]}")` : ''}. Refusing should be as easy as accepting.`,
        'PECR Reg 6; ICO guidance on cookies', { page: '/', confidence: 'medium' }));
    }
  } else {
    notes.push(browser?.status === 'failed'
      ? `The live cookie test could not complete (${browser.reason}). Cookie behaviour was assessed from page source only.`
      : 'The live cookie test is not enabled, so cookie behaviour was assessed from page source only.');
    if (staticTrackers.length && !cmps.length) {
      findings.push(finding('cookies_consent_tool_not_evidenced', 'cookies_consent_tool_not_evidenced', 'cookies', 'medium', 'ICO',
        'Tracking tags with no consent tool in page source',
        `Tracking tags were found (${staticTrackers.join(', ')}) but no consent management platform was detected in the page source. A consent tool loaded through a tag manager would not be visible to this check.`,
        'PECR Reg 6', { page: '/', confidence: 'low' }));
    }
  }

  if (!cookiesPage && !cookieInfoInPrivacy) {
    const anyTracking = thirdParties.length || (browser?.trackingCookies || []).length;
    findings.push(finding('cookies_no_policy', 'cookies_no_policy', 'cookies', anyTracking ? 'medium' : 'low', 'ICO',
      'No cookie information identified',
      'No cookie policy page was found and the privacy notice does not explain cookies. Users must be given clear information about the cookies a site uses.',
      'PECR Reg 6(2)'));
  }

  // ── Privacy notice ──
  const privacyLinked = ok.some(p => p.signals.privacyLink.found);
  const privacyAttempt = pages.find(p => p.role === 'privacy');
  if (!privacyLinked && !privacyAttempt) {
    findings.push(finding('privacy_no_notice', 'privacy_no_notice', 'privacy', 'high', 'ICO',
      'No privacy notice identified',
      'No link to a privacy notice was found on the pages reviewed. People must be told how their personal data is used when it is collected.',
      'UK GDPR Art 13-14'));
  } else if (privacyAttempt && !privacyAttempt.ok) {
    findings.push(finding('privacy_notice_unreachable', 'privacy_notice_unreachable', 'privacy', 'medium', 'ICO',
      'Privacy notice could not be opened',
      `A privacy link was found but the page could not be loaded (${privacyAttempt.error}).`,
      'UK GDPR Art 13-14', { page: pathOf(privacyAttempt.url) }));
  } else if (privacyPage) {
    const missing = PRIVACY_ELEMENTS.filter(([, , re]) => !re.test(privacyPage.text));
    if (missing.length) {
      const serious = missing.some(([id]) => ['lawful', 'rights', 'complaint'].includes(id)) || missing.length >= 3;
      findings.push(finding('privacy_notice_incomplete', 'privacy_notice_incomplete', 'privacy', serious ? 'medium' : 'low', 'ICO',
        'Privacy notice: required information not evidenced',
        `The notice text does not appear to cover: ${missing.map(([, label]) => label.toLowerCase()).join('; ')}. This is a keyword check, so review the notice to confirm.`,
        'UK GDPR Art 13-14', { page: pathOf(privacyPage.url) }));
    }
  }

  // ── Data capture ──
  const formPages = ok.filter(p => p.signals.emailSignupForms > 0);
  for (const p of formPages) {
    const path = pathOf(p.url);
    if (p.signals.preTickedMarketingBoxes.length) {
      findings.push(finding(`capture_pre_ticked|${path}`, 'capture_pre_ticked', 'capture', 'high', 'ICO',
        'Pre-ticked marketing consent box',
        'A checkbox that appears to relate to marketing is ticked by default. Consent needs a clear affirmative action, so a pre-ticked box does not provide valid consent.',
        'PECR Reg 22; UK GDPR Art 4(11)', { page: path, excerpt: p.signals.preTickedMarketingBoxes[0], confidence: 'high' }));
    }
    if (!p.signals.privacyLink.found) {
      findings.push(finding(`capture_no_privacy_link|${path}`, 'capture_no_privacy_link', 'capture', 'medium', 'ICO',
        'Sign-up form without a privacy link',
        'An email sign-up form was found but no link to the privacy notice was identified on the same page.',
        'UK GDPR Art 13', { page: path }));
    }
  }
  if (!formPages.length) notes.push('No email sign-up forms were found on the pages reviewed.');

  // ── Business identity ──
  const allText = ok.map(p => p.text).join(' ');
  if (!COMPANY_NO.test(allText)) {
    findings.push(finding('identity_company_details', 'identity_company_details', 'identity', 'low', 'Companies House',
      'Company registration details not identified',
      'No company number or place of registration was found. Limited companies must show their registered name, number, place of registration and registered office on their website.',
      'Companies (Trading Disclosures) Regs 2008'));
  }
  if (!UK_POSTCODE.test(allText)) {
    findings.push(finding('identity_no_address', 'identity_no_address', 'identity', 'low', 'Trading Standards',
      'No geographic address identified',
      'No UK postal address was found on the pages reviewed. Online traders must give a geographic address.',
      'E-Commerce Regs 2002 reg 6'));
  }

  // ── Terms and consumer rights (v1.3, _terms-check.js) ──
  const termsResult = evaluateTerms({ pages, sector, finding });
  findings.push(...termsResult.findings);
  notes.push(...termsResult.notes);

  // ── Marketing on the site (v1.4, _marketing-sweep.js) ──
  const mk = evaluateMarketing({ pages, finding, reloads, previous, browser, now });
  // The live browser test already reported a missing reject option
  const hasNoReject = findings.some(x => x.checkId === 'cookies_no_reject_option');
  findings.push(...mk.findings.filter(x => !(hasNoReject && x.category === 'cookies')));
  notes.push(...mk.notes);

  // ── Reviews (informational, when no specific review issue was found) ──
  if (reviews.length && !findings.some(x => x.category === 'reviews')) {
    findings.push(finding('reviews_displayed', 'reviews_displayed', 'reviews', 'low', 'CMA',
      'Customer reviews displayed',
      `Review content detected (${reviews.join(', ')}). Businesses must take reasonable steps to prevent and remove fake reviews and reviews with concealed incentives.`,
      'DMCCA 2024 Sch 20 (fake reviews)', { confidence: 'medium', info: true }));
  }

  // ── Score ──
  const RANK = { high: 3, medium: 2, low: 1 };
  const breakdown = SCORE_CATEGORIES.map(cat => {
    const fs = findings.filter(x => (cat.covers || [cat.id]).includes(x.category) && x.confidence !== 'low' && !x.info);
    const worst = fs.reduce((w, x) => Math.max(w, RANK[x.severity] || 0), 0);
    const factor = worst === 3 ? 0 : worst === 2 ? 0.5 : worst === 1 ? 0.8 : 1;
    let note = '';
    if (cat.id === 'cookies' && browser?.status !== 'ok') note = 'Assessed from page source only';
    if (cat.id === 'capture' && !formPages.length) note = 'No sign-up forms found';
    if (cat.id === 'terms' && !termsResult.checked) note = 'Not a consumer checkout';
    return {
      id: cat.id, label: cat.label, max: cat.max, score: Math.round(cat.max * factor),
      status: worst >= 2 ? 'Needs attention' : worst === 1 ? 'Minor gaps' : note && cat.id === 'cookies' ? 'Partly tested' : 'Passed',
      note,
    };
  });
  const score = breakdown.reduce((s, b) => s + b.score, 0);
  const totals = { findings: findings.length, high: 0, medium: 0, low: 0 };
  for (const x of findings) totals[x.severity]++;

  // Per-vendor tracker evidence for the Commercial Relationships register
  const trackers = sweepTrackers({ seenInSource: staticTrackers, firedBeforeConsent: browserTrackers, browserTested: browser?.status === 'ok' });

  return { findings, notes, thirdParties, trackers, score, breakdown, totals, urgencySnapshot: mk.snapshot };
}

// ── Sweep orchestration ───────────────────────────────────────
// opts: { sector, revenueBand, previous (last sweep), browserTest, fetch (tests) }
export async function runSweep(domain, opts = {}) {
  const get = opts.fetch || fetchPage;
  const startedAt = nowIso();
  let home = await get(`https://${domain}/`);
  if (!home.ok) home = await get(`https://www.${domain}/`);
  if (!home.ok) { const e = new Error(`The homepage could not be reached (${home.error}).`); e.userFacing = true; throw e; }
  const homeAt = Date.now();

  const homeUrl = home.finalUrl;
  const roles = discoverPages(home.html, homeUrl, domain);
  const targets = [];
  const seen = new Set([homeUrl.split('#')[0]]);
  for (const [role, url] of roles) {
    if (seen.has(url) || targets.length >= MAX_PAGES - 1) continue;
    seen.add(url);
    targets.push({ role, url });
  }

  const [fetched, browser] = await Promise.all([
    Promise.all(targets.map(async t => {
      const p = await get(t.url);
      if (!p.ok) return { ...t, ok: false, error: p.error };
      const { signals, text } = extractSignals(p.html, p.finalUrl);
      return { ...t, url: p.finalUrl, ok: true, signals, text, html: p.html, fetchedAt: Date.now() };
    })),
    (opts.browserTest || browserCookieTest)(homeUrl),
  ]);

  const homeSig = extractSignals(home.html, homeUrl);
  const pages = [{ role: 'home', url: homeUrl, ok: true, signals: homeSig.signals, text: homeSig.text, html: home.html, fetchedAt: homeAt }, ...fetched];

  // Load every page with a countdown a second time, a few seconds later,
  // to see whether the timer really counts down (v1.4)
  const timed = pages.filter(p => p.ok && p.signals?.countdownTimer);
  const reloads = {};
  if (timed.length) {
    const wait = Math.max(0, RELOAD_GAP_MS - (Date.now() - Math.min(...timed.map(p => p.fetchedAt || Date.now()))));
    if (wait) await new Promise(r => setTimeout(r, opts.reloadWaitMs ?? wait));
    await Promise.all(timed.map(async p => {
      const again = await get(p.url);
      if (again.ok) reloads[p.url] = { html: again.html, at: Date.now() };
    }));
  }

  // Roles that share a page (e.g. privacy + cookies on one URL) resolve to the same fetch
  const evaluation = evaluateSite({ domain, pages, browser, sector: opts.sector || null, reloads, previous: opts.previous || null });
  evaluation.findings = enrichFindings(evaluation.findings, {
    fixMap: SITE_FIX_MAP, revenueBand: opts.revenueBand || null, sector: opts.sector || null,
    brand: brandFrom(homeSig.signals.title, domain), domain,
  });

  return {
    version: SWEEP_VERSION, domain, startedAt, completedAt: nowIso(), homepage: homeUrl,
    pages: pages.map(p => ({ role: p.role, url: p.url, ok: p.ok, error: p.error || null, title: p.signals?.title || '' })),
    browserCheck: { status: browser?.status || 'unavailable', reason: browser?.reason || null },
    ...evaluation,
  };
}

// ── Idempotent fix emission ───────────────────────────────────
async function emitNewFixes({ userId, domain, recordId, findings, fixKeys }) {
  const emitted = [];
  const eligible = findings.filter(f => SITE_FIX_MAP[f.checkId] && f.severity !== 'low' && f.confidence !== 'low' && !fixKeys[f.key]);
  await Promise.all(eligible.map(async f => {
    const fixType = SITE_FIX_MAP[f.checkId];
    try {
      const r = await fetch(`${APP_URL}/api/generate-fix`, {
        method: 'POST', headers: internalHeaders(),
        body: JSON.stringify({
          userId, fixType, tool: 'Site Sweep', severity: f.severity, sourceRecordId: recordId,
          description: `Site Sweep: ${f.title} — ${domain}${f.page && f.page !== '/' ? f.page : ''}`.slice(0, 250),
        }),
      });
      if (!r.ok) throw new Error(`generate-fix ${r.status}`);
      const d = await r.json().catch(() => ({}));
      fixKeys[f.key] = { fixType, fixId: d.fixId || null, status: d.skipped ? 'duplicate_skipped' : 'created', at: nowIso() };
      emitted.push({ key: f.key, fixType, status: fixKeys[f.key].status });
    } catch (e) {
      // Not recorded, so the next run retries it
      console.error('Site Sweep fix emission failed (non-fatal):', f.key, e.message);
    }
  }));
  return emitted;
}

// ── Handlers ──────────────────────────────────────────────────
async function handleStart(req, res) {
  const { userId, domain: raw } = req.body ?? {};
  if (!userId) return res.status(400).json({ error: 'Missing userId' });
  const domain = normaliseDomain(raw);
  if (!domain) return res.status(400).json({ error: 'Enter a valid website domain, e.g. yourbrand.co.uk' });

  const ctx = airtableCtx();
  const existing = await findRecord(ctx, userId, domain);
  if (existing) {
    const { record, loginEmail } = await tryLoginEmail(ctx, existing, userId);
    return res.json({ success: true, ...publicView(record), suggestedEmail: loginEmail });
  }

  const r = await atFetch(`${ctx.base}/${TABLE}`, {
    method: 'POST', headers: ctx.authH,
    body: JSON.stringify({ typecast: true, records: [{ fields: {
      UserID: userId, Domain: domain, VerificationToken: randomBytes(12).toString('hex'),
      Status: 'unverified', RunCount: 0, CreatedAt: nowIso(),
    } }] }),
  });
  if (!r.ok) throw await airtableError(r, 'create');
  const created = (await r.json()).records?.[0];
  const { record, loginEmail } = await tryLoginEmail(ctx, created, userId);
  return res.json({ success: true, ...publicView(record), suggestedEmail: loginEmail });
}

async function handleEmailLink(req, res, auth) {
  const { userId, domain: raw, email } = req.body ?? {};
  if (!userId) return res.status(400).json({ error: 'Missing userId' });
  const domain = normaliseDomain(raw);
  if (!domain) return res.status(400).json({ error: 'Invalid domain' });
  if (!isEmail(email)) return res.status(400).json({ error: 'Enter an email address' });
  if (!emailMatchesDomain(email, domain)) {
    return res.status(400).json({ error: `Use an address that ends in @${domain}, so we know the site is yours.` });
  }
  const ctx = airtableCtx();
  const record = await findRecord(ctx, userId, domain);
  if (!record) return res.status(404).json({ error: 'Start the sweep for this domain first' });
  if (record.fields.VerifiedAt) return res.json({ success: true, verified: true, ...publicView(record) });
  if (!(await checkLimit(req, res, auth, 'sweep_email'))) return;

  const to = email.trim().toLowerCase();
  const exp = Date.now() + LINK_TTL_MS;
  const link = `${APP_URL}/api/site-sweep?action=confirm&r=${record.id}&e=${encodeURIComponent(to)}&x=${exp}&s=${linkSig(record.id, to, exp)}`;
  const sent = await sendEmail({
    to, subject: `Confirm ${domain} for your Sendwize site sweep`,
    html: emailLayout({
      heading: `Is ${domain} your website?`,
      bodyHtml: `<p style="font-size:14px;line-height:1.6;color:#333">Someone using Sendwize asked to review <b>${escHtml(domain)}</b> for cookie, privacy and sign-up issues. Press the button to confirm it's your site. The link works for 48 hours.</p><p style="font-size:13px;color:#666">If you didn't expect this, ignore this email and nothing happens.</p>`,
      ctaText: 'Confirm it’s our website', ctaUrl: link,
    }),
  });
  if (!sent.sent) {
    console.error('Site sweep confirm email failed:', sent.reason);
    return res.status(503).json({ error: 'We could not send the email just now. Try again in a minute, or use one of the other options.' });
  }
  return res.json({ success: true, sent: true, to });
}

async function handleSendSteps(req, res, auth) {
  const { userId, domain: raw, email } = req.body ?? {};
  if (!userId) return res.status(400).json({ error: 'Missing userId' });
  const domain = normaliseDomain(raw);
  if (!domain) return res.status(400).json({ error: 'Invalid domain' });
  if (!isEmail(email)) return res.status(400).json({ error: 'Enter their email address' });
  const ctx = airtableCtx();
  const record = await findRecord(ctx, userId, domain);
  if (!record) return res.status(404).json({ error: 'Start the sweep for this domain first' });
  if (record.fields.VerifiedAt) return res.json({ success: true, verified: true, ...publicView(record) });
  if (!(await checkLimit(req, res, auth, 'sweep_email'))) return;

  const v = verificationInstructions(domain, record.fields.VerificationToken);
  const login = String(userId).startsWith('mem_') ? await memberLogin(userId) : null;
  const pre = s => `<pre style="background:#f6f6f6;padding:10px 12px;border-radius:6px;font-size:12px;white-space:pre-wrap;word-break:break-all">${escHtml(s)}</pre>`;
  const sent = await sendEmail({
    to: email.trim(), replyTo: login?.email || undefined,
    subject: `A 2-minute website change for ${domain}`,
    html: emailLayout({
      heading: `Please add one line to ${domain}`,
      bodyHtml: `<p style="font-size:14px;line-height:1.6;color:#333">${login?.email ? escHtml(login.email) : 'A colleague'} is using Sendwize to check ${escHtml(domain)} for cookie and privacy issues, and needs to confirm the site is yours. Any <b>one</b> of these does it:</p>
<p style="font-size:14px;margin:16px 0 4px"><b>1. Add this tag inside the &lt;head&gt; of the homepage</b>, then publish:</p>${pre(v.meta.tag)}
<p style="font-size:14px;margin:16px 0 4px"><b>2. Or upload a file</b> at ${escHtml(v.file.url)} containing only:</p>${pre(v.file.contents)}
<p style="font-size:14px;margin:16px 0 4px"><b>3. Or add a DNS TXT record</b> on ${escHtml(v.dns.host)} with the value:</p>${pre(v.dns.value)}
<p style="font-size:13px;color:#666;margin-top:16px">The tag does nothing for visitors and can be removed once the site is confirmed. Reply to this email if you have questions.</p>`,
    }),
  });
  if (!sent.sent) {
    console.error('Site sweep steps email failed:', sent.reason);
    return res.status(503).json({ error: 'We could not send the email just now. Try again in a minute.' });
  }
  return res.json({ success: true, sent: true });
}

// The emailed link: public, so it works from any device, but signed and time-limited
async function handleConfirm(req, res) {
  const { r: id, e: email, x, s: sig } = req.query;
  const page = (title, msg, ok) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(ok ? 200 : 400).send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title><style>body{font-family:system-ui,sans-serif;background:#faf8f5;color:#1a1a1a;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}div{background:#fff;border:1px solid #eee;border-radius:12px;padding:32px;max-width:440px}h1{font-size:20px;margin:0 0 10px}p{font-size:15px;line-height:1.6;color:#444;margin:0}</style></head><body><div><h1>${escHtml(title)}</h1><p>${escHtml(msg)}</p></div></body></html>`);
  };
  const exp = Number(x);
  if (!id || !isEmail(email) || !Number.isFinite(exp) || !sig) return page('Link not recognised', 'This confirmation link is incomplete. Ask for a new one from the Site sweep page.', false);
  if (Date.now() > exp) return page('Link expired', 'This link has expired. Ask for a new one from the Site sweep page in Sendwize.', false);
  if (!sigOk(sig, linkSig(id, String(email), exp))) return page('Link not recognised', 'This confirmation link is not valid. Ask for a new one from the Site sweep page.', false);
  const ctx = airtableCtx();
  const record = await getRecordById(ctx, id);
  if (!record || !emailMatchesDomain(String(email), record.fields.Domain)) return page('Link not recognised', 'We could not find this site. Ask for a new link from the Site sweep page.', false);
  if (!record.fields.VerifiedAt) {
    await patchRecord(ctx, record.id, { VerificationMethod: 'email', VerifiedAt: nowIso(), Status: record.fields.SweepJson ? 'complete' : 'verified' });
  }
  return page(`${record.fields.Domain} is confirmed`, 'Thanks. Go back to Sendwize: the Site sweep page updates by itself, and you can run the sweep now.', true);
}

async function handleVerify(req, res) {
  const { userId, domain: raw } = req.body ?? {};
  if (!userId) return res.status(400).json({ error: 'Missing userId' });
  const domain = normaliseDomain(raw);
  if (!domain) return res.status(400).json({ error: 'Invalid domain' });

  const ctx = airtableCtx();
  const record = await findRecord(ctx, userId, domain);
  if (!record) return res.status(404).json({ error: 'Start the sweep for this domain first' });
  if (record.fields.VerifiedAt) return res.json({ success: true, verified: true, ...publicView(record) });

  const token = record.fields.VerificationToken;
  const [meta, file, txt] = await Promise.all([checkMeta(domain, token), checkFile(domain, token), checkDns(domain, token)]);
  const method = meta.ok ? 'meta' : file.ok ? 'file' : txt.ok ? 'dns' : null;
  if (!method) {
    return res.json({ success: true, verified: false, checks: { meta: meta.reason, file: file.reason, dns: txt.reason }, ...publicView(record) });
  }
  const updated = await patchRecord(ctx, record.id, {
    VerificationMethod: method, VerifiedAt: nowIso(),
    Status: record.fields.SweepJson ? 'complete' : 'verified',
  });
  return res.json({ success: true, verified: true, method, ...publicView(updated) });
}

async function handleRun(req, res, auth) {
  const { userId, domain: raw } = req.body ?? {};
  const scheduled = auth?.kind === 'internal' && req.body?.scheduled === true;
  if (!userId) return res.status(400).json({ error: 'Missing userId' });
  const domain = normaliseDomain(raw);
  if (!domain) return res.status(400).json({ error: 'Invalid domain' });

  const ctx = airtableCtx();
  const record = await findRecord(ctx, userId, domain);
  if (!record) return res.status(404).json({ error: 'Start the sweep for this domain first' });
  const f = record.fields;
  if (!f.VerifiedAt) return res.status(403).json({ error: 'Verify you own this domain before running the sweep' });

  const started = f.RunStartedAt ? Date.parse(f.RunStartedAt) : 0;
  if (f.Status === 'running' && Date.now() - started < RUN_LOCK_MS) {
    return res.status(409).json({ error: 'A sweep of this site is already running. It will finish in a minute or two.' });
  }
  const previousStatus = f.SweepJson ? 'complete' : 'verified';
  await patchRecord(ctx, record.id, { Status: 'running', RunStartedAt: nowIso() });

  let sweep;
  try {
    const member = await memberEmail(userId).catch(() => null);
    sweep = await runSweep(domain, { sector: member?.sector || null, revenueBand: member?.revenueBand || null, previous: safeJson(f.SweepJson, null) });
  } catch (e) {
    await patchRecord(ctx, record.id, { Status: previousStatus }).catch(() => {});
    console.error('Site sweep run failed:', domain, e);
    return res.status(e.userFacing ? 422 : 500).json({ error: e.userFacing ? e.message : `Site sweep failed: ${String(e.message || e).slice(0, 200)}` });
  }

  // What changed since the last run
  const previous = safeJson(f.SweepJson, null);
  const prevKeys = new Map((previous?.findings || []).map(x => [x.key, x]));
  const curKeys = new Set(sweep.findings.map(x => x.key));
  sweep.changes = {
    isFirstRun: !previous,
    previousSweptAt: previous?.completedAt || null,
    newKeys: previous ? sweep.findings.filter(x => !prevKeys.has(x.key)).map(x => x.key) : [],
    resolved: previous ? [...prevKeys.values()].filter(x => !curKeys.has(x.key)).map(x => ({ key: x.key, title: x.title, page: x.page })) : [],
  };

  // Only findings that have never produced a fix are emitted
  const fixKeys = safeJson(f.FixKeysJson, {});
  const emitted = await emitNewFixes({ userId, domain, recordId: record.id, findings: sweep.findings, fixKeys });
  sweep.fixesAdded = emitted.filter(e => e.status === 'created').length;

  const sync = await syncRegister(userId, domain, sweep);
  if (sync) sweep.registerSync = { vendorsUpdated: sync.updated || 0, notInRegister: sync.notInRegister || [] };

  let sweepJson = JSON.stringify(sweep);
  if (sweepJson.length > 95000) sweepJson = JSON.stringify({ ...sweep, pages: sweep.pages.slice(0, MAX_PAGES), truncated: true });

  const updated = await patchRecord(ctx, record.id, {
    Status: 'complete', SweepJson: sweepJson, SiteScore: sweep.score,
    FixKeysJson: JSON.stringify(fixKeys), LastSweptAt: sweep.completedAt,
    RunCount: (f.RunCount || 0) + 1,
  });
  if (scheduled && sweep.changes.newKeys.length) await emailNewFindings(userId, domain, sweep).catch(e => console.error('Site sweep re-check email failed (non-fatal):', e.message));
  return res.json({ success: true, ...publicView(updated) });
}

// Monthly re-check found something new: tell the member. No email when
// nothing changed, so the re-check stays quiet unless it matters.
async function emailNewFindings(userId, domain, sweep) {
  const member = await memberEmail(userId);
  if (!member?.email) return;
  const fresh = sweep.findings.filter(x => sweep.changes.newKeys.includes(x.key));
  const items = fresh.slice(0, 8).map(x => `<li style="margin:0 0 6px">${escHtml(x.title)}${x.page && x.page !== '/' ? ` <span style="color:#888">(${escHtml(x.page)})</span>` : ''}</li>`).join('');
  const more = fresh.length > 8 ? `<p style="font-size:13px;color:#666">And ${fresh.length - 8} more.</p>` : '';
  const resolved = sweep.changes.resolved.length ? `<p style="font-size:13px;color:#2e7d32">${sweep.changes.resolved.length} earlier issue${sweep.changes.resolved.length === 1 ? ' has' : 's have'} cleared since last time.</p>` : '';
  await sendEmail({
    to: member.email,
    subject: `Your monthly site check found ${fresh.length} new item${fresh.length === 1 ? '' : 's'} on ${domain}`,
    html: emailLayout({
      heading: `New on ${domain} since last month`,
      bodyHtml: `<p style="font-size:14px;line-height:1.6;color:#333">Your monthly Site sweep re-checked <b>${escHtml(domain)}</b> and found ${fresh.length} potential area${fresh.length === 1 ? '' : 's'} requiring review that weren't there last time:</p><ul style="font-size:14px;line-height:1.5;color:#333;padding-left:18px">${items}</ul>${more}${resolved}<p style="font-size:13px;color:#666">Site score: ${sweep.score}/100.</p>`,
      ctaText: 'See the full results', ctaUrl: `${APP_URL}/site-sweep.html?domain=${encodeURIComponent(domain)}`,
    }),
  });
}

async function handleCadence(req, res) {
  const { userId, domain: raw, cadence } = req.body ?? {};
  if (!userId) return res.status(400).json({ error: 'Missing userId' });
  const domain = normaliseDomain(raw);
  if (!domain) return res.status(400).json({ error: 'Invalid domain' });
  const value = cadence === 'monthly' ? 'monthly' : '';
  const ctx = airtableCtx();
  const record = await findRecord(ctx, userId, domain);
  if (!record) return res.status(404).json({ error: 'Start the sweep for this domain first' });
  if (value && !record.fields.VerifiedAt) return res.status(403).json({ error: 'Confirm you own this website before turning on the monthly re-check' });
  try {
    const updated = await patchRecord(ctx, record.id, { SweepCadence: value });
    return res.json({ success: true, ...publicView(updated) });
  } catch (e) {
    if (/SweepCadence|UNKNOWN_FIELD/i.test(String(e.message))) {
      return res.status(503).json({ error: 'The monthly re-check needs a SweepCadence field (single line text) on the Site_Sweeps table in Airtable.', code: 'setup_required' });
    }
    throw e;
  }
}

// Cron: re-run the domains whose owners asked for a monthly re-check.
// Each run is its own function call (same lock, limits and fix
// de-duplication as a member's run); this waits for them so the logs
// show the outcome, and stops waiting before its own time limit.
async function handleScheduled(req, res) {
  const ctx = airtableCtx();
  const formula = encodeURIComponent(`AND({SweepCadence}='monthly',{VerifiedAt}!='')`);
  const r = await atFetch(`${ctx.base}/${TABLE}?filterByFormula=${formula}&pageSize=100`, { headers: { Authorization: `Bearer ${ctx.token}` } });
  if (!r.ok) {
    if (r.status === 422) return res.json({ success: true, ran: 0, note: 'SweepCadence field not set up yet' });
    throw await airtableError(r, 'scheduled');
  }
  const now = Date.now();
  const due = ((await r.json()).records || [])
    .filter(x => x.fields.UserID && x.fields.Domain && x.fields.Status !== 'running')
    .filter(x => !x.fields.LastSweptAt || now - Date.parse(x.fields.LastSweptAt) >= CADENCE_MS)
    .sort((a, b) => (Date.parse(a.fields.LastSweptAt || 0) || 0) - (Date.parse(b.fields.LastSweptAt || 0) || 0))
    .slice(0, SCHEDULED_MAX);

  const results = await Promise.allSettled(due.map(async x => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 55000);
    try {
      const resp = await fetch(`${APP_URL}/api/site-sweep?action=run`, {
        method: 'POST', headers: internalHeaders(), signal: ac.signal,
        body: JSON.stringify({ userId: x.fields.UserID, domain: x.fields.Domain, scheduled: true }),
      });
      return { domain: x.fields.Domain, status: resp.status };
    } finally { clearTimeout(t); }
  }));
  const out = results.map((r, i) => r.status === 'fulfilled' ? r.value : { domain: due[i].fields.Domain, status: 'pending', note: String(r.reason?.message || r.reason).slice(0, 80) });
  return res.json({ success: true, ran: due.length, results: out });
}

async function handleGet(req, res) {
  const { userId, domain: raw } = req.query;
  if (!userId) return res.status(400).json({ error: 'Missing userId' });
  const ctx = airtableCtx();
  if (raw) {
    const domain = normaliseDomain(raw);
    if (!domain) return res.status(400).json({ error: 'Invalid domain' });
    const record = await findRecord(ctx, userId, domain);
    return res.json({ success: true, sweep: record ? publicView(record) : null });
  }
  const formula = encodeURIComponent(`{UserID}='${esc(userId)}'`);
  const r = await atFetch(`${ctx.base}/${TABLE}?filterByFormula=${formula}&sort[0][field]=CreatedAt&sort[0][direction]=desc&maxRecords=10`, { headers: { Authorization: `Bearer ${ctx.token}` } });
  if (!r.ok) throw await airtableError(r, 'list');
  const records = (await r.json()).records || [];
  return res.json({ success: true, sweeps: records.map(publicView) });
}

// ── Router ────────────────────────────────────────────────────
export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;
  try {
    // Identity: the verified member id replaces any userId sent by the browser
    // allowUnpaid: the Site sweep stays free for prospects without a paid
    // plan (launch plan billing gate); the daily limit still applies
    const auth = await requireAuth(req, res, { allowUnpaid: true, publicActions: ['confirm'] });
    if (!auth) return;
    if (req.method === 'POST' && action === 'run' && !(await checkLimit(req, res, auth, 'site_sweep'))) return;
    if (req.method === 'POST' && action === 'start')  return await handleStart(req, res);
    if (req.method === 'GET'  && action === 'confirm') return await handleConfirm(req, res);
    if (req.method === 'POST' && action === 'verify') return await handleVerify(req, res);
    if (req.method === 'POST' && action === 'email-link') return await handleEmailLink(req, res, auth);
    if (req.method === 'POST' && action === 'send-steps') return await handleSendSteps(req, res, auth);
    if (req.method === 'POST' && action === 'run')    return await handleRun(req, res, auth);
    // A sweep stays open to every plan (and free for prospects); the monthly
    // re-sweep is on Pro and Agency, with Site guard. Turning it off is always allowed.
    if (req.method === 'POST' && action === 'cadence' && req.body?.cadence === 'monthly' && !(await requireFeature(req, res, auth, 'site_monitoring'))) return;
    if (req.method === 'POST' && action === 'cadence') return await handleCadence(req, res);
    if (action === 'scheduled') {
      if (auth.kind !== 'internal') return res.status(401).json({ error: 'Not allowed', code: 'internal_only' });
      return await handleScheduled(req, res);
    }
    if (req.method === 'GET'  && action === 'get')    return await handleGet(req, res);
    return res.status(400).json({ error: 'Unknown action. Use start, verify, email-link, send-steps, run, cadence or get.' });
  } catch (e) {
    console.error('site-sweep.js error:', e);
    // Setup problems (Airtable table or fields) say exactly what to fix
    if (e.setup) return res.status(503).json({ error: e.message, code: 'setup_required' });
    return res.status(500).json({ error: `Site sweep hit an error: ${String(e.message || e).slice(0, 200)}` });
  }
}
