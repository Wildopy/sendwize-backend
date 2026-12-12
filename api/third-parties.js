// ─────────────────────────────────────────────────────────────
// SENDWIZE — third-parties.js v1.0
// The Third parties page (public/vendor-checker.html), risk first.
//
// GET  ?action=load           Everything the page shows. First adds the
//                             third parties Sendwize can see for itself
//                             (clear matches only, see _third-parties.js):
//                             Site Sweep trackers → Platforms, named List
//                             health sources → Lead & data partners or
//                             Affiliates. Then gives every one a verdict
//                             (Keep / Fix this / Stop using), its risks,
//                             a £ figure and the best next action.
// POST ?action=hide           { type, recordId } A found third party the
//                             member does not use. Kept, marked hidden,
//                             so it is never added again.
// POST ?action=answer         { recordId, key, value } Member's answer to
//                             a platform question (own use, where held).
// POST ?action=live-pages     { recordId, urls } Affiliate / influencer
//                             posts to watch. Checked now and monthly.
// POST ?action=live-text      { recordId, url, text } Paste a caption
//                             when a page can't be read automatically.
// GET  ?action=recheck        Cron, daily: re-checks watched affiliate
//                             posts (ad label, claims) and runs the
//                             outside check on third parties not checked
//                             for 28 days. A few per run.
//
// v2.0 — watchdog (Dec 2026). The page now looks at each third party
// from the outside as well (_partner-watch.js): their regulator record,
// how they market on their own website, whether the sign-up page that
// collected the member's contacts names the member, and their privacy
// policy. New actions:
// POST ?action=set-site       { type, recordId, website, signupUrl? }
//                             Saves their website and checks them now.
// POST ?action=check-now      { type, recordId } Run the outside check.
// POST ?action=quick-check    { query } Check anyone before you sign:
//                             a name or a website. Nothing is saved.
// POST ?action=add-checked    { kind, name, website, outside } Add a
//                             company from a quick check to the register.
// POST ?action=trace          { type, recordId, url } Read the sign-up
//                             page that collected their contacts.
// POST ?action=ask            { type, recordId } A signed self-check link
//                             for the partner, plus a ready email.
// GET  ?action=partner-view&t=     Public (signed link): the partner's
// POST ?action=partner-recheck&t=  own fix list, and "check again".
//
// WatchJson (long text) on Vendor_Register, Partner_Register and
// Affiliate_Register holds: website, signupUrl, outside (last check),
// history (what changed), asks (self-check links sent), trace.
// Tables: Vendor_Register, Partner_Register, Affiliate_Register (no new
// fields: answers live in MarketingChecksJson.answers, watched posts in
// Affiliate_Register.VerificationUrls), Site_Sweeps,
// List_Intelligence_Checks, Marketing_Vendors, User_Profile.
// Not legal advice.
// ─────────────────────────────────────────────────────────────
import { atFetch } from './_airtable.js';
import { setCors } from './_cors.js';
import { requireAuth, requireFeature, internalHeaders, isRecordId, CORS_HEADERS } from './_auth.js';
import { fetchPage, htmlToText } from './_page-scan.js';
import { profileContext, profileGaps } from './_exposure.js';
import { trackerMatchesVendor, sweepTrackers } from './_processor-rules.js';
import {
  FOUND_PREFIX, HIDDEN_PREFIX, isHidden, sourceParty, sourceMatchesName, sweepParties, performanceFor,
  assessPlatform, assessPartner, assessAffiliate, checkPostText,
} from './_third-parties.js';
import {
  readWatch, runOutsideCheck, traceSignup, diffOutside, pushHistory, fixList, signPartnerLink, readPartnerLink,
  normaliseUrl, siteOf, hostOf, nameFromHost, isMetaUrl, isMetaName, recordFrom, sameCompany,
} from './_partner-watch.js';
import { checkLimit } from './_limits.js';

const APP_URL = 'https://sendwize-backend.vercel.app';
const TABLES = { platform: 'Vendor_Register', partner: 'Partner_Register', affiliate: 'Affiliate_Register' };
const NAME   = { platform: 'VendorName', partner: 'PartnerName', affiliate: 'AffiliateName' };
const MAX_ADDS_PER_LOAD = 8;
const MIN_SOURCE_CONTACTS = 20;
const RECHECK_DAYS = 28;
const OUTSIDE_PER_RUN = 4;          // outside checks per cron run (60s budget)
const PARTNER_RECHECK_MIN = 10;     // minutes between partner "check again" runs
const ASSESS = { platform: assessPlatform, partner: assessPartner, affiliate: assessAffiliate };
// Known sites for the companies Sendwize adds by itself from List health
const KNOWN_SITES = {
  'TopCashback': 'https://www.topcashback.co.uk/', 'Quidco': 'https://www.quidco.com/', 'Awin': 'https://www.awin.com/gb',
  'Rakuten Advertising': 'https://rakutenadvertising.com/', 'CJ Affiliate': 'https://www.cj.com/', 'Partnerize': 'https://partnerize.com/',
  'Webgains': 'https://www.webgains.com/', 'Tradedoubler': 'https://www.tradedoubler.com/', 'VoucherCodes': 'https://www.vouchercodes.co.uk/',
  'Wowcher': 'https://www.wowcher.co.uk/', 'Groupon': 'https://www.groupon.co.uk/', 'Uswitch': 'https://www.uswitch.com/',
  'MoneySuperMarket': 'https://www.moneysupermarket.com/', 'GoCompare': 'https://www.gocompare.com/',
  'Compare the Market': 'https://www.comparethemarket.com/', 'Confused.com': 'https://www.confused.com/',
};

// ── Airtable ──────────────────────────────────────────────────
const base = () => `https://api.airtable.com/v0/${process.env.BASE_ID}`;
const H = () => ({ Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' });
const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ''));
const esc = s => String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const today = () => new Date().toISOString().split('T')[0];
const safeJSON = (s, fb) => { try { return s ? JSON.parse(s) : fb; } catch { return fb; } };

async function list(table, formula, { sort = '', max = 100 } = {}) {
  let url = `${base()}/${encodeURIComponent(table)}?maxRecords=${max}`;
  if (formula) url += `&filterByFormula=${encodeURIComponent(formula)}`;
  if (sort) url += `&sort[0][field]=${sort}&sort[0][direction]=desc`;
  const r = await atFetch(url, { headers: H() });
  if (!r.ok) throw new Error(`Airtable ${table}: ${r.status}`);
  return (await r.json()).records || [];
}
async function getOne(table, id) {
  const r = await atFetch(`${base()}/${encodeURIComponent(table)}/${id}`, { headers: H() });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Airtable ${table}: ${r.status}`);
  return r.json();
}
// Until the WatchJson field exists in Airtable, writes go through
// without it and the page says what to add (watchMissing).
let watchMissing = false;
const missingWatch = msg => /WatchJson/.test(String(msg || '')) && /unknown field/i.test(String(msg || ''));
async function write(method, url, table, fields) {
  const send = f => atFetch(url, { method, headers: H(), body: JSON.stringify(method === 'POST' ? { records: [{ fields: clean(f) }] } : { fields: clean(f) }) });
  let r = await send(fields);
  if (r.ok && 'WatchJson' in fields && fields.WatchJson !== undefined) watchMissing = false;
  if (!r.ok) {
    const b = await r.json().catch(() => ({}));
    const msg = b.error?.message || b.error || '';
    if (missingWatch(msg) && 'WatchJson' in fields) {
      watchMissing = true;
      const { WatchJson, ...rest } = fields;
      r = await send(rest);
      if (r.ok) return r.json();
    }
    throw new Error(msg || `Airtable ${method === 'POST' ? 'create' : 'update'} ${table}: ${r.status}`);
  }
  return r.json();
}
async function create(table, fields) {
  return (await write('POST', `${base()}/${encodeURIComponent(table)}`, table, fields)).records?.[0];
}
async function patch(table, id, fields) {
  return write('PATCH', `${base()}/${encodeURIComponent(table)}/${id}`, table, fields);
}

// ── What Sendwize already knows ───────────────────────────────
async function latestSweep(userId) {
  const recs = await list('Site_Sweeps', `{UserID}='${esc(userId)}'`, { sort: 'LastSweptAt', max: 5 }).catch(() => []);
  for (const r of recs) {
    const sw = safeJSON(r.fields.SweepJson, null);
    if (!sw) continue;
    const trackers = Array.isArray(sw.trackers) ? sw.trackers : sweepTrackers({ seenInSource: sw.thirdParties || [] });
    return { domain: r.fields.Domain || sw.domain, sweptAt: String(sw.completedAt || r.fields.LastSweptAt || '').split('T')[0], trackers };
  }
  return null;
}

// Latest check of each list, with its sources (List health → provenance)
async function latestLists(userId) {
  const recs = await list('List_Intelligence_Checks', `{UserID}='${esc(userId)}'`, { sort: 'CheckDate', max: 30 }).catch(() => []);
  const seen = new Set(), out = [];
  for (const r of recs) {
    const name = r.fields.ListName || 'Your list';
    if (seen.has(name)) continue;
    seen.add(name);
    const res = safeJSON(r.fields.Results, {});
    const prov = res.insights?.provenance;
    out.push({ listName: name, checkDate: r.fields.CheckDate || null, sources: prov?.available ? (prov.sources || []) : [] });
  }
  return out;
}

async function knownVendor(name) {
  const recs = await list('Marketing_Vendors', `FIND('${esc(name.toLowerCase())}',LOWER({VendorName}))`, { max: 1 }).catch(() => []);
  return recs[0]?.fields || null;
}

const PLATFORM_TYPE = { analytics: 'Analytics', advertising: 'Advertising', esp: 'Email Service Provider' };

// Add the clear matches that are not in the register yet.
async function discover(userId, regs, sweep, lists) {
  const added = [];
  const allNames = type => regs[type].map(r => r.fields[NAME[type]] || '');

  // 1. Site Sweep trackers → Platforms
  for (const t of sweepParties(sweep)) {
    if (added.length >= MAX_ADDS_PER_LOAD) break;
    if (regs.platform.some(r => trackerMatchesVendor(t, r.fields.VendorName))) continue;
    const k = await knownVendor(t.vendor);
    const fields = {
      UserID: userId, VendorName: t.vendor, VendorType: PLATFORM_TYPE[t.category] || 'Analytics', Category: t.category,
      DPAStatus: 'Not yet', TransferDestination: k?.TransferDestination, PrivacyPolicyUrl: k?.PrivacyPolicyUrl,
      IntelligenceJson: k ? JSON.stringify({ source: 'sendwize_curated', transferMechanism: k.TransferMechanism || k.TransferMechanismConfirmed || null, transferDestination: k.TransferDestination || null, findings: [] }) : undefined,
      Notes: `${FOUND_PREFIX}: Site Sweep found ${t.detectedAs.join(', ')} on ${sweep.domain || 'your website'} (${sweep.sweptAt || today()}).`,
      LastChecked: today(),
    };
    try {
      const rec = await create(TABLES.platform, fields);
      regs.platform.push(rec);
      added.push({ type: 'platform', name: t.vendor, from: 'Site Sweep' });
    } catch (e) { console.error('third-parties: add platform failed', t.vendor, e.message); }
  }

  // 2. Named List health sources → Lead & data partners / Affiliates
  for (const l of lists) {
    for (const s of l.sources || []) {
      if (added.length >= MAX_ADDS_PER_LOAD) break;
      if ((s.count || 0) < MIN_SOURCE_CONTACTS) continue;
      const p = sourceParty(s.source);
      if (!p) continue;
      const exists = ['partner', 'affiliate'].some(ty => allNames(ty).some(n => sourceMatchesName(s.source, n) || sourceMatchesName(n, p.name) || n.toLowerCase() === p.name.toLowerCase()));
      if (exists) continue;
      const note = `${FOUND_PREFIX}: List health source "${s.source}" on ${l.listName} (${(s.count || 0).toLocaleString('en-GB')} contacts, ${p.reason}).`;
      try {
        if (p.kind === 'partner') {
          const rec = await create(TABLES.partner, { UserID: userId, PartnerName: p.name, PartnerType: p.type, RelationshipActivity: 'lead_generation', DataRelationship: 'unknown', Article26Status: 'Not yet', ConsentChainVerified: false, Notes: note, AddedDate: today(), LastChecked: today(), WatchJson: KNOWN_SITES[p.name] ? JSON.stringify({ website: KNOWN_SITES[p.name] }) : undefined });
          regs.partner.push(rec);
        } else {
          const act = { 'Cashback Site': 'cashback', 'Voucher Site': 'voucher', 'Comparison Site': 'comparison', 'Publisher Network': 'publisher', 'Influencer': 'influencer' }[p.type] || 'email_affiliate';
          // Their contacts are on the member's list, so they collected sign-ups for them.
          const rec = await create(TABLES.affiliate, { UserID: userId, AffiliateName: p.name, AffiliateType: p.type, RelationshipActivity: act, AffiliateDataRole: 'lead_capture', DPAStatus: 'Not yet', ConsentChainVerified: false, SenderIdentityCompliant: 'Unverified', MarketingMaterialsReviewed: false, LandingPageReviewed: false, AdDisclosureCompliant: 'Unverified', Notes: note, LastChecked: today(), WatchJson: KNOWN_SITES[p.name] ? JSON.stringify({ website: KNOWN_SITES[p.name] }) : undefined });
          regs.affiliate.push(rec);
        }
        added.push({ type: p.kind, name: p.name, from: `List health (${s.source})` });
      } catch (e) { console.error('third-parties: add source failed', p.name, e.message); }
    }
  }

  // Let the register put Site Sweep's consent evidence on new platforms
  if (added.some(a => a.type === 'platform') && sweep) {
    try {
      await fetch(`${APP_URL}/api/data?action=sweep-trackers`, { method: 'POST', headers: internalHeaders(),
        body: JSON.stringify({ userId, domain: sweep.domain, sweptAt: sweep.sweptAt, trackers: sweep.trackers }), signal: AbortSignal.timeout(9000) });
      regs.platform = await list(TABLES.platform, `{UserID}='${esc(userId)}'`).catch(() => regs.platform);
    } catch (e) { console.error('third-parties: sweep evidence non-fatal', e.message); }
  }
  return added;
}

// ── LOAD ──────────────────────────────────────────────────────
async function handleLoad(req, res, userId) {
  const u = `{UserID}='${esc(userId)}'`;
  const [platform, partner, affiliate, profiles, sweep, lists] = await Promise.all([
    list(TABLES.platform, u).catch(() => []),
    list(TABLES.partner, u).catch(() => []),
    list(TABLES.affiliate, u).catch(() => []),
    list('User_Profile', u, { max: 1 }).catch(() => []),
    latestSweep(userId),
    latestLists(userId),
  ]);
  const regs = { platform, partner, affiliate };
  const added = req.query.discover === '0' ? [] : await discover(userId, regs, sweep, lists);

  const pf = profiles[0]?.fields || {};
  const ctx = profileContext(pf);
  const gaps = profileGaps(pf);
  const profile = { revenueBand: ctx.revenueBand, sector: ctx.sector };
  const out = r => ({ id: r.id, fields: r.fields });

  const platforms  = regs.platform.filter(r => !isHidden(r.fields)).map(r => ({ ...out(r), a: assessPlatform(r.fields, { profile }) }));
  const partners   = regs.partner.filter(r => !isHidden(r.fields)).map(r => ({ ...out(r), a: assessPartner(r.fields, { profile, performance: performanceFor(r.fields.PartnerName, lists) }) }));
  const affiliates = regs.affiliate.filter(r => !isHidden(r.fields)).map(r => ({ ...out(r), a: assessAffiliate(r.fields, { profile, performance: performanceFor(r.fields.AffiliateName, lists) }) }));

  const all = [...platforms, ...partners, ...affiliates];
  const order = { stop: 0, fix: 1, keep: 2 };
  const byRisk = (a, b) => order[a.a.verdict] - order[b.a.verdict] || b.a.exposure.likely - a.a.exposure.likely || a.a.rank - b.a.rank;
  [platforms, partners, affiliates].forEach(x => x.sort(byRisk));

  return res.json({
    platforms, partners, affiliates, added,
    sources: {
      sweep: sweep ? { domain: sweep.domain, sweptAt: sweep.sweptAt, trackers: sweep.trackers.length } : null,
      lists: lists.map(l => ({ listName: l.listName, checkDate: l.checkDate, sources: (l.sources || []).length })),
    },
    totals: {
      likely: all.reduce((s, x) => s + x.a.exposure.likely, 0),
      low: all.reduce((s, x) => s + x.a.exposure.low, 0),
      high: all.reduce((s, x) => s + x.a.exposure.high, 0),
      paperwork: all.reduce((s, x) => s + (x.a.paperwork.exposure?.likely || 0), 0),
      stop: all.filter(x => x.a.verdict === 'stop').length,
      fix: all.filter(x => x.a.verdict === 'fix').length,
      keep: all.filter(x => x.a.verdict === 'keep').length,
    },
    profile: { complete: !gaps.length, gaps, revenueBand: ctx.revenueBand, sector: ctx.sector },
    tradingName: pf.TradingName || '',
    alerts: alertsFrom(all),
    watching: watchingFrom(all),
    evidence: evidenceFrom(all),
    setup: { watchField: !watchMissing },
  });
}

// What changed across everyone, newest first (the "What changed" cards)
function alertsFrom(all) {
  const cutoff = Date.now() - 45 * 86400000;
  const out = [];
  for (const x of all) {
    for (const h of x.a.watch?.history || []) {
      if (h.at && new Date(h.at).getTime() >= cutoff) out.push({ ...h, type: x.a.type, recordId: x.id, name: x.fields[NAME[x.a.type]] || '' });
    }
  }
  const tone = { r: 0, y: 1, g: 2 };
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at)) || (tone[a.tone] ?? 3) - (tone[b.tone] ?? 3)).slice(0, 6);
}
function watchingFrom(all) {
  const dates = all.map(x => x.a.watch?.checkedAt).filter(Boolean).sort();
  return {
    total: all.length,
    withSite: all.filter(x => x.a.watch?.website).length,
    checked: dates.length,
    lastCheck: dates.length ? dates[dates.length - 1].split('T')[0] : null,
  };
}
// The evidence drawer: contracts, privacy policies, the check log
function evidenceFrom(all) {
  const contracts = [], policies = [];
  let checks = 0, asked = 0, fixed = 0;
  for (const x of all) {
    const name = x.fields[NAME[x.a.type]] || '';
    const agr = (x.a.paperwork?.items || []).find(i => i.key === 'agreement');
    if (agr) contracts.push({ name, type: x.a.type, recordId: x.id, status: agr.status, answer: agr.answer });
    const pv = (x.a.paperwork?.items || []).find(i => i.key === 'privacy');
    if (pv) policies.push({ name, type: x.a.type, recordId: x.id, status: pv.status, answer: pv.answer, url: pv.url || null });
    const w = x.a.watch || {};
    checks += (w.checkedAt ? 1 : 0) + (w.history || []).length;
    asked += (w.asks || []).length;
    fixed += (w.history || []).filter(h => h.kind === 'fixed').length;
  }
  return {
    contracts, policies,
    log: { checks, asked, fixed },
    policiesRead: policies.filter(p => /read automatically/.test(p.answer || '')).length,
  };
}

// ── Owned record helper ───────────────────────────────────────
async function owned(type, recordId, userId, res) {
  const table = TABLES[type];
  if (!table) { res.status(400).json({ error: 'Unknown type' }); return null; }
  if (!isRecordId(recordId)) { res.status(400).json({ error: 'Invalid recordId' }); return null; }
  const rec = await getOne(table, recordId);
  if (!rec || rec.fields.UserID !== userId) { res.status(404).json({ error: 'Record not found' }); return null; }
  return rec;
}

// ── HIDE ──────────────────────────────────────────────────────
async function handleHide(req, res, userId) {
  const { type, recordId } = req.body || {};
  const rec = await owned(type, recordId, userId, res);
  if (!rec) return;
  const notes = `${HIDDEN_PREFIX} on ${today()} (not used).\n${rec.fields.Notes || ''}`.trim();
  await patch(TABLES[type], recordId, { Notes: notes });
  return res.json({ hidden: true });
}

// ── ANSWER (platform questions) ───────────────────────────────
const TRANSFER_ANSWERS = { uk: 'UK only', eea: 'EEA', outside: 'International' };
const MECHANISMS = ['IDTA', 'UK Addendum', 'UK-US Bridge', 'BCRs', 'Unknown'];
async function handleAnswer(req, res, userId) {
  const { recordId, key, value, mechanism } = req.body || {};
  const rec = await owned('platform', recordId, userId, res);
  if (!rec) return;
  const mc = safeJSON(rec.fields.MarketingChecksJson, null) || { category: rec.fields.Category || 'other', checks: {} };
  mc.answers = mc.answers || {};
  const fields = {};
  if (key === 'ownUse') {
    if (!['yes', 'no'].includes(value)) return res.status(400).json({ error: 'Answer yes or no' });
    mc.answers.ownUse = value;
  } else if (key === 'transfer') {
    if (!TRANSFER_ANSWERS[value]) return res.status(400).json({ error: 'Unknown answer' });
    fields.TransferDestination = TRANSFER_ANSWERS[value];
    if (value === 'outside') mc.answers.mechanism = MECHANISMS.includes(mechanism) ? mechanism : 'Unknown';
    else delete mc.answers.mechanism;
  } else return res.status(400).json({ error: 'Unknown question' });
  mc.answers.updatedAt = today();
  fields.MarketingChecksJson = JSON.stringify(mc);
  const updated = await patch(TABLES.platform, recordId, fields);
  return res.json({ ok: true, a: assessPlatform(updated.fields, {}) });
}

// ── LIVE POSTS (affiliates and influencers) ───────────────────
async function checkUrl(url) {
  if (isMetaUrl(url)) return { url, read: false, error: 'Facebook and Instagram checks are coming soon. For now, paste the caption instead.' };
  const page = await fetchPage(url).catch(e => ({ ok: false, error: e.message }));
  if (!page.ok) return { url, read: false, error: page.error || 'Could not read the page' };
  const text = htmlToText(page.html);
  // Social sites often answer with a log-in wall instead of the post
  if (text.length < 200 || /log ?in to (see|continue)|sign up to see|you must be logged in/i.test(text.slice(0, 2000))) {
    return { url, read: false, error: 'The site asked for a log-in, so the post could not be read. Paste the caption instead.' };
  }
  return { url, read: true, ...checkPostText(text) };
}

async function runLiveCheck(rec, urlsOverride, pasted) {
  const vu = safeJSON(rec.fields.VerificationUrls, {});
  if (urlsOverride) vu.livePages = urlsOverride;
  if (pasted?.url && !(vu.livePages || []).includes(pasted.url)) vu.livePages = [...(vu.livePages || []), pasted.url].slice(0, 6);
  const pages = [];
  for (const url of (vu.livePages || []).slice(0, 6)) {
    const prev = (vu.liveCheck?.pages || []).find(p => p.url === url);
    if (pasted && pasted.url === url) pages.push({ url, read: true, pasted: true, ...checkPostText(pasted.text) });
    else if (prev?.pasted && !urlsOverride) pages.push(prev); // keep a pasted caption until the next save
    else pages.push(await checkUrl(url));
  }
  if (pasted && !pasted.url) pages.push({ url: 'Pasted caption', read: true, pasted: true, ...checkPostText(pasted.text) });
  const anyUnlabelled = pages.some(p => p.read && !p.adLabel);
  const missesInRow = anyUnlabelled ? (vu.liveCheck?.missesInRow || 0) + 1 : 0;
  vu.liveCheck = { checkedAt: today(), pages, missesInRow };
  const read = pages.filter(p => p.read);
  const fields = {
    VerificationUrls: JSON.stringify(vu),
    AdDisclosureCompliant: read.length ? (anyUnlabelled ? 'Unverified' : 'Verified') : undefined,
    LastChecked: today(),
  };
  return patch(TABLES.affiliate, rec.id, fields);
}

async function handleLivePages(req, res, userId) {
  const { recordId, urls } = req.body || {};
  const rec = await owned('affiliate', recordId, userId, res);
  if (!rec) return;
  const pages = (Array.isArray(urls) ? urls : []).map(u => String(u || '').trim()).filter(u => /^https?:\/\//i.test(u)).slice(0, 6);
  const updated = await runLiveCheck(rec, pages, null);
  return res.json({ ok: true, a: assessAffiliate(updated.fields, {}) });
}

async function handleLiveText(req, res, userId) {
  const { recordId, url, text } = req.body || {};
  if (!String(text || '').trim()) return res.status(400).json({ error: 'Paste the caption or post text first' });
  const rec = await owned('affiliate', recordId, userId, res);
  if (!rec) return;
  const updated = await runLiveCheck(rec, null, { url: url || null, text: String(text).slice(0, 5000) });
  return res.json({ ok: true, a: assessAffiliate(updated.fields, {}) });
}

// Monthly cron: every watched post not checked in the last 28 days
async function handleRecheck(req, res) {
  const recs = await list(TABLES.affiliate, `FIND('livePages',{VerificationUrls})`, { max: 100 }).catch(() => []);
  const cutoff = Date.now() - RECHECK_DAYS * 86400000;
  const due = recs.filter(r => {
    const at = safeJSON(r.fields.VerificationUrls, {}).liveCheck?.checkedAt;
    return !isHidden(r.fields) && (!at || new Date(at).getTime() < cutoff);
  }).slice(0, 15);
  let checked = 0;
  for (const r of due) {
    try { await runLiveCheck(r, null, null); checked++; }
    catch (e) { console.error('third-parties recheck failed', r.id, e.message); }
  }
  const outside = await recheckOutside().catch(e => ({ error: e.message }));
  return res.json({ due: due.length, checked, outside });
}


// ── Outside checks ────────────────────────────────────────────
async function tradingNameFor(userId) {
  const p = await list('User_Profile', `{UserID}='${esc(userId)}'`, { max: 1 }).catch(() => []);
  return p[0]?.fields?.TradingName || '';
}
const nameOf = (type, f) => f[NAME[type]] || '';

// Run the outside check on one register record, keep what changed
async function checkRecord(type, rec, { web = false, tradingName = '' } = {}) {
  const w = readWatch(rec.fields);
  const name = nameOf(type, rec.fields);
  const outside = await runOutsideCheck({
    name, kind: type, website: w.website, signupUrl: w.signupUrl, tradingName,
    web: web && !isMetaName(name), previous: w.outside || null,
  });
  const changes = diffOutside(w.outside || null, outside, name);
  if (!w.outside && outside.record?.items?.length) {
    const it = outside.record.items[0];
    changes.push({ at: today(), kind: 'record', tone: outside.record.status === 'bad' ? 'r' : 'y', title: `${it.regulator} action against ${name}`, text: it.summary, url: it.url || null });
  }
  w.outside = outside;
  pushHistory(w, changes);
  // A sign-up page the member pointed us at feeds the consent check
  const extra = {};
  if (w.signupUrl && outside.consent?.found && outside.consent.fromSignupUrl && type !== 'platform') Object.assign(extra, consentFields(type, outside.consent, rec));
  const updated = await patch(TABLES[type], rec.id, { WatchJson: JSON.stringify(w), LastChecked: today(), ...extra });
  return { rec: updated, changes };
}

function consentFields(type, c, rec) {
  const json = JSON.stringify({ result: c.result, reasons: c.reasons, named: c.named, generic: c.generic, preTicked: c.preTicked, checkedAt: today(), sourceUrl: c.url, from: 'Read from their sign-up page' });
  const f = { ConsentCheckResultJson: json, ConsentChainVerified: c.result === 'pass' };
  if (type === 'partner') f.PartnerConsentWording = c.wording;
  else {
    f.ConsentWordingPasted = c.wording; f.ConsentNameCheck = c.result;
    if (c.result === 'pass') f.ConsentVerifiedDate = today();
    const vu = safeJSON(rec?.fields?.VerificationUrls, {}); vu.signupPage = c.url; f.VerificationUrls = JSON.stringify(vu);
  }
  return f;
}

function itemOut(type, rec, lists = []) {
  const perfName = nameOf(type, rec.fields);
  return { id: rec.id, fields: rec.fields, a: ASSESS[type](rec.fields, { performance: type === 'platform' ? undefined : performanceFor(perfName, lists) }) };
}

async function handleSetSite(req, res, userId, auth) {
  const { type, recordId, website, signupUrl } = req.body || {};
  const rec = await owned(type, recordId, userId, res);
  if (!rec) return;
  const site = website ? siteOf(website) : null;
  if (website && !site) return res.status(400).json({ error: 'That does not look like a web address' });
  if (site && isMetaUrl(site)) return res.status(400).json({ error: 'Facebook and Instagram checks are coming soon. For now, add their own website.' });
  const su = signupUrl ? normaliseUrl(signupUrl) : null;
  const w = readWatch(rec.fields);
  w.website = site;
  if (signupUrl !== undefined) w.signupUrl = su;
  const saved = await patch(TABLES[type], recordId, { WatchJson: JSON.stringify(w) });
  if (watchMissing) return res.status(409).json({ error: 'setup', message: SETUP_MESSAGE });
  if (!site) return res.json({ ok: true, item: itemOut(type, saved) });
  if (!(await checkLimit(req, res, auth, 'vendor_check'))) return;
  const { rec: checked } = await checkRecord(type, saved, { web: true, tradingName: await tradingNameFor(userId) });
  return res.json({ ok: true, item: itemOut(type, checked, await latestLists(userId)) });
}

async function handleCheckNow(req, res, userId, auth) {
  const { type, recordId } = req.body || {};
  const rec = await owned(type, recordId, userId, res);
  if (!rec) return;
  if (!(await checkLimit(req, res, auth, 'vendor_check'))) return;
  const first = !readWatch(rec.fields).outside;
  const { rec: checked, changes } = await checkRecord(type, rec, { web: first, tradingName: await tradingNameFor(userId) });
  if (watchMissing) return res.status(409).json({ error: 'setup', message: SETUP_MESSAGE });
  return res.json({ ok: true, changes, item: itemOut(type, checked, await latestLists(userId)) });
}

const SETUP_MESSAGE = 'Add a long text field called WatchJson to Vendor_Register, Partner_Register and Affiliate_Register in Airtable, then try again.';

// Check before you sign: anyone, from a name or a website
function quickVerdict(o) {
  const lines = [];
  const rec = o.record || recordFrom([]);
  if (rec.items.length) rec.items.slice(0, 2).forEach(i => lines.push({ tone: rec.status === 'bad' ? 'r' : 'y', title: `${i.regulator} action${i.date ? ', ' + i.date.slice(0, 7) : ''}.`, text: i.summary + (i.fine ? ` (£${Number(i.fine).toLocaleString('en-GB')})` : ''), url: i.url || null }));
  else lines.push({ tone: 'g', title: 'No ICO, ASA or CMA action found.', text: 'Searched regulator records by company name.' });
  if (o.site?.status === 'read') {
    const c = o.consent;
    if (c?.found) {
      if (c.result === 'fail') lines.push({ tone: 'r', title: (c.preTicked || []).length ? 'Their sign-up box starts ticked.' : 'Their sign-up form doesn\'t name you.', text: (c.wording ? `It says "${c.wording.slice(0, 140)}". ` : '') + 'Contacts they collect this way would not be yours to email.' });
      else if (c.result === 'warn') lines.push({ tone: 'y', title: 'Sign-up wording is unclear.', text: (c.reasons || [])[0] || '' });
      else lines.push({ tone: 'g', title: 'Sign-up wording names you.', text: 'Consent collected there covers your marketing.' });
    }
    const m = o.marketing?.findings || [];
    if (m.length) lines.push({ tone: 'y', title: `${m.length} issue${m.length !== 1 ? 's' : ''} in how they market.`, text: m.slice(0, 2).map(x => x.title).join('. ') + '.' });
    else lines.push({ tone: 'g', title: 'Nothing risky in how they market.', text: `From ${o.pagesRead.length} public page${o.pagesRead.length !== 1 ? 's' : ''} of their site.` });
    const p = o.privacy;
    if (p?.found) lines.push({ tone: p.gaps?.length ? 'y' : 'g', title: 'Privacy policy read.', text: p.gaps?.length ? `Missing: ${p.gaps.map(g => g.toLowerCase()).join(', ')}.` : 'Covers the basics.' });
    else lines.push({ tone: 'y', title: 'No privacy policy found.', text: 'We could not find a privacy policy link on their home page.' });
  } else if (o.site?.status === 'unreadable') lines.push({ tone: 'mu', title: 'Could not read their website.', text: o.site.reason || '' });
  else if (o.site?.status === 'skipped') lines.push({ tone: 'mu', title: 'Website not checked.', text: o.site.reason || '' });
  else lines.push({ tone: 'mu', title: 'Add their website to see how they market.', text: 'With just a name we can only check regulator records.' });
  const verdict = lines.some(l => l.tone === 'r') ? 'stop' : lines.some(l => l.tone === 'y') ? 'fix' : 'keep';
  return { verdict, verdictLabel: { stop: 'Cut ties', fix: 'Watch', keep: 'Safe' }[verdict], tone: { stop: 'r', fix: 'y', keep: 'g' }[verdict], lines };
}

async function handleQuickCheck(req, res, userId, auth) {
  const q = String(req.body?.query || '').trim().slice(0, 200);
  if (q.length < 3) return res.status(400).json({ error: 'Type a company name or paste their website' });
  if (isMetaUrl(q) || (!normaliseUrl(q) && isMetaName(q))) return res.status(400).json({ error: 'Facebook and Instagram checks are coming soon. For now, paste their own website.' });
  if (!(await checkLimit(req, res, auth, 'vendor_check'))) return;
  const url = normaliseUrl(q);
  const name = String(req.body?.name || '').trim().slice(0, 120) || (url ? nameFromHost(hostOf(url)) : q);
  const outside = await runOutsideCheck({ name, kind: 'quick', website: url ? siteOf(url) : null, signupUrl: url && new URL(url).pathname.length > 1 ? url : null, tradingName: await tradingNameFor(userId), web: true });
  return res.json({ name, website: url ? siteOf(url) : null, host: url ? hostOf(url) : null, checkedAt: outside.checkedAt, ...quickVerdict(outside), outside: { ...outside } });
}

// Add a company straight from a quick check
async function handleAddChecked(req, res, userId) {
  const { kind, name, website, outside } = req.body || {};
  const n = String(name || '').trim().slice(0, 120);
  if (!n) return res.status(400).json({ error: 'Name required' });
  if (!TABLES[kind]) return res.status(400).json({ error: 'Unknown type' });
  const o = outside && typeof outside === 'object' && JSON.stringify(outside).length < 40000 ? outside : null;
  const w = { website: website ? siteOf(website) : null, outside: o, history: [{ at: today(), kind: 'added', tone: 'g', title: `${n} checked before you signed`, text: 'Saved to your evidence.' }] };
  const base = { UserID: userId, Notes: `Added after a check before signing (${today()}).`, LastChecked: today(), WatchJson: JSON.stringify(w) };
  const fields = kind === 'platform' ? { ...base, VendorName: n, VendorType: 'Other', Category: 'other', DPAStatus: 'Not yet' }
    : kind === 'partner' ? { ...base, PartnerName: n, PartnerType: 'Lead Generation Partner', RelationshipActivity: 'lead_generation', DataRelationship: 'unknown', Article26Status: 'Not yet', ConsentChainVerified: false, AddedDate: today() }
    : { ...base, AffiliateName: n, AffiliateType: 'Email Affiliate', DPAStatus: 'Not yet', ConsentChainVerified: false, SenderIdentityCompliant: 'Unverified', MarketingMaterialsReviewed: false, LandingPageReviewed: false, AdDisclosureCompliant: 'Unverified' };
  const rec = await create(TABLES[kind], fields);
  return res.json({ ok: true, item: itemOut(kind, rec), setup: { watchField: !watchMissing } });
}

// Trace: read the sign-up page that collected the member's contacts
async function handleTrace(req, res, userId, auth) {
  const { type, recordId, url } = req.body || {};
  if (type === 'platform') return res.status(400).json({ error: 'Trace works for partners and affiliates' });
  const rec = await owned(type, recordId, userId, res);
  if (!rec) return;
  if (!(await checkLimit(req, res, auth, 'vendor_check'))) return;
  const tn = String(req.body?.tradingName || '').trim() || await tradingNameFor(userId);
  if (!tn) return res.status(400).json({ error: 'Add your trading name first, so we can see if the wording names you.', code: 'trading_name' });
  const t = await traceSignup(url, tn);
  if (!t.ok) return res.status(422).json({ error: t.error });
  const w = readWatch(rec.fields);
  const prev = w.trace?.result;
  w.signupUrl = t.consent.url;
  if (!w.website) w.website = siteOf(t.consent.url);
  w.trace = { url: t.consent.url, title: t.consent.title, wording: t.consent.wording, result: t.consent.result, reasons: t.consent.reasons, preTicked: t.consent.preTicked, checkedAt: today() };
  if (prev !== t.consent.result) pushHistory(w, [{ at: today(), kind: t.consent.result === 'pass' ? 'fixed' : 'consent', tone: t.consent.result === 'pass' ? 'g' : t.consent.result === 'fail' ? 'r' : 'y',
    title: t.consent.result === 'pass' ? `${nameOf(type, rec.fields)}'s sign-up page names you` : `${nameOf(type, rec.fields)}'s sign-up page doesn't cover you`, text: (t.consent.reasons || [])[0] || '' }]);
  const updated = await patch(TABLES[type], recordId, { WatchJson: JSON.stringify(w), ...consentFields(type, t.consent, rec) });
  return res.json({ ok: true, trace: w.trace, item: itemOut(type, updated, await latestLists(userId)) });
}

// Ask a partner to fix it: a signed self-check link and an email
async function handleAsk(req, res, userId) {
  const { type, recordId } = req.body || {};
  const rec = await owned(type, recordId, userId, res);
  if (!rec) return;
  const brand = (await tradingNameFor(userId)) || 'us';
  const w = readWatch(rec.fields);
  const live = type === 'affiliate' ? safeJSON(rec.fields.VerificationUrls, {}).liveCheck?.pages : null;
  const items = fixList({ ...(w.outside || {}), consent: w.trace ? { found: true, ...w.trace, named: !/does not appear/.test((w.trace.reasons || []).join(' ')) } : w.outside?.consent }, { brand, livePages: live, site: w.website });
  if (!items.length) return res.status(422).json({ error: 'Nothing for them to fix right now. Check them again first if something changed.' });
  const token = signPartnerLink(type, recordId);
  const link = `${APP_URL}/partner-check.html?t=${encodeURIComponent(token)}`;
  const name = nameOf(type, rec.fields);
  w.asks = [{ at: today(), items: items.length, status: 'sent' }, ...(w.asks || [])].slice(0, 10);
  pushHistory(w, [{ at: today(), kind: 'ask', tone: 'y', title: `You asked ${name} to fix ${items.length} thing${items.length !== 1 ? 's' : ''}`, text: 'Self-check link sent. Saved to your evidence.' }]);
  await patch(TABLES[type], recordId, { WatchJson: JSON.stringify(w) });
  const subject = `Quick compliance check on your marketing for ${brand}`;
  const body = `Hi ${name} team,\n\nWe check everyone we work with against UK marketing rules (ICO, ASA and CMA), because their marketing can land on us too. A few things on your side need a look:\n\n${items.slice(0, 6).map(i => '- ' + i.title).join('\n')}\n\nThis link shows each one, why it matters and how to fix it. No account needed, and you can re-check once you've made the changes:\n${link}\n\nThanks,\n${brand}`;
  return res.json({ ok: true, link, subject, body, items });
}

// Public: the partner's own view of what to fix
async function partnerContext(req, res) {
  const t = readPartnerLink(req.query.t || req.body?.t);
  if (!t || !TABLES[t.type]) { res.status(404).json({ error: 'This link has expired or is not valid. Ask for a new one.' }); return null; }
  const rec = await getOne(TABLES[t.type], t.recordId);
  if (!rec) { res.status(404).json({ error: 'This link is no longer active.' }); return null; }
  const brand = (await tradingNameFor(rec.fields.UserID)) || 'Your partner';
  return { ...t, rec, brand };
}
function partnerView(ctx) {
  const w = readWatch(ctx.rec.fields);
  const live = ctx.type === 'affiliate' ? safeJSON(ctx.rec.fields.VerificationUrls, {}).liveCheck?.pages : null;
  const items = fixList({ ...(w.outside || {}), consent: w.trace ? { found: true, ...w.trace, named: !/does not appear/.test((w.trace.reasons || []).join(' ')) } : w.outside?.consent }, { brand: ctx.brand, livePages: live, site: w.website });
  const askedAt = (w.asks || [])[0]?.at || null;
  const fixed = (w.history || []).filter(h => h.kind === 'fixed' && (!askedAt || h.at >= askedAt)).map(h => ({ title: h.title, text: h.text, at: h.at }));
  return { brand: ctx.brand, partner: nameOf(ctx.type, ctx.rec.fields), website: w.website || null, checkedAt: w.outside?.checkedAt || null, items, fixed };
}
async function handlePartnerView(req, res) {
  const ctx = await partnerContext(req, res);
  if (!ctx) return;
  const w = readWatch(ctx.rec.fields);
  if (w.asks?.[0] && w.asks[0].status === 'sent') {
    w.asks[0].status = 'opened'; w.asks[0].openedAt = today();
    await patch(TABLES[ctx.type], ctx.rec.id, { WatchJson: JSON.stringify(w) }).catch(() => {});
  }
  return res.json(partnerView(ctx));
}
async function handlePartnerRecheck(req, res) {
  const ctx = await partnerContext(req, res);
  if (!ctx) return;
  const w = readWatch(ctx.rec.fields);
  const last = w.outside?.checkedAt ? new Date(w.outside.checkedAt).getTime() : 0;
  if (Date.now() - last < PARTNER_RECHECK_MIN * 60000) return res.json({ ...partnerView(ctx), wait: true });
  let rec = ctx.rec;
  if (w.website) rec = (await checkRecord(ctx.type, ctx.rec, { tradingName: ctx.brand === 'Your partner' ? '' : ctx.brand })).rec;
  if (w.trace?.url) {
    const t = await traceSignup(w.trace.url, ctx.brand).catch(() => null);
    if (t?.ok) {
      const ww = readWatch(rec.fields);
      if (ww.trace?.result !== t.consent.result && t.consent.result === 'pass') pushHistory(ww, [{ at: today(), kind: 'fixed', tone: 'g', title: `${nameOf(ctx.type, rec.fields)}'s sign-up page now names you`, text: 'Fixed from the self-check link.' }]);
      ww.trace = { ...ww.trace, wording: t.consent.wording, result: t.consent.result, reasons: t.consent.reasons, preTicked: t.consent.preTicked, checkedAt: today() };
      rec = await patch(TABLES[ctx.type], rec.id, { WatchJson: JSON.stringify(ww), ...consentFields(ctx.type, t.consent, rec) });
    }
  }
  const view = partnerView({ ...ctx, rec });
  const ww = readWatch(rec.fields);
  if (ww.asks?.[0]) {
    ww.asks[0].status = view.items.length ? 'opened' : 'fixed';
    if (!view.items.length) ww.asks[0].fixedAt = today();
    await patch(TABLES[ctx.type], rec.id, { WatchJson: JSON.stringify(ww) }).catch(() => {});
  }
  return res.json(view);
}

// Daily cron: third parties not checked from the outside for 28 days
async function recheckOutside() {
  const cutoff = Date.now() - RECHECK_DAYS * 86400000;
  const due = [];
  for (const type of ['partner', 'affiliate', 'platform']) {
    const recs = await list(TABLES[type], `{WatchJson}!=''`, { max: 100 }).catch(() => []);
    for (const r of recs) {
      const w = readWatch(r.fields);
      if (isHidden(r.fields) || !w.website) continue;
      const at = w.outside?.checkedAt ? new Date(w.outside.checkedAt).getTime() : 0;
      if (at < cutoff) due.push({ type, r, at });
    }
  }
  due.sort((a, b) => a.at - b.at);
  const names = {};
  let checked = 0;
  for (const d of due.slice(0, OUTSIDE_PER_RUN)) {
    try {
      const uid = d.r.fields.UserID;
      if (!(uid in names)) names[uid] = await tradingNameFor(uid);
      await checkRecord(d.type, d.r, { tradingName: names[uid] });
      checked++;
    } catch (e) { console.error('third-parties outside recheck failed', d.r.id, e.message); }
  }
  return { due: due.length, checked };
}

// ── Router ────────────────────────────────────────────────────
export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const action = req.query?.action;
  try {
    const auth = await requireAuth(req, res, { publicActions: ['partner-view', 'partner-recheck'] });
    if (!auth) return;
    if (action === 'partner-view' && req.method === 'GET') return await handlePartnerView(req, res);
    if (action === 'partner-recheck' && req.method === 'POST') return await handlePartnerRecheck(req, res);
    if (auth.kind === 'public') return res.status(400).json({ error: 'Unknown action' });
    if (action === 'recheck') {
      if (auth.kind !== 'internal') return res.status(403).json({ error: 'Not allowed', code: 'internal_only' });
      return await handleRecheck(req, res);
    }
    // Third parties is on Pro and Agency (_plans.js)
    if (!(await requireFeature(req, res, auth, 'third_parties'))) return;
    const userId = req.method === 'GET' ? req.query.userId : req.body?.userId;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    if (action === 'load' && req.method === 'GET') return await handleLoad(req, res, userId);
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (action === 'hide')       return await handleHide(req, res, userId);
    if (action === 'answer')     return await handleAnswer(req, res, userId);
    if (action === 'live-pages') return await handleLivePages(req, res, userId);
    if (action === 'live-text')  return await handleLiveText(req, res, userId);
    if (action === 'set-site')    return await handleSetSite(req, res, userId, auth);
    if (action === 'check-now')   return await handleCheckNow(req, res, userId, auth);
    if (action === 'quick-check') return await handleQuickCheck(req, res, userId, auth);
    if (action === 'add-checked') return await handleAddChecked(req, res, userId);
    if (action === 'trace')       return await handleTrace(req, res, userId, auth);
    if (action === 'ask')         return await handleAsk(req, res, userId);
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('third-parties error:', e);
    return res.status(500).json({ error: 'Something went wrong', detail: e.message });
  }
}
