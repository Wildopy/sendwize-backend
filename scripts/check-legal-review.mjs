// ─────────────────────────────────────────────────────────────
// SENDWIZE: check-legal-review.mjs v1.0
// Checks for the founder's legal review changes (8 Dec 2026): company
// addresses and PECR consent, soft opt-in, issues with no published fine,
// halved consent-too-old ranges, factor and multiplier changes, citations.
// Run: node scripts/check-legal-review.mjs
// ─────────────────────────────────────────────────────────────
import assert from 'node:assert/strict';
import { buildListInsights, classifyContact, isCompanyAddress } from '../api/_list-insights.js';
import { buildExposureForFix, FACTORS, ruleFactors, SECTOR_MULTIPLIERS, COMMERCIAL_ASSUMPTIONS, cmaStatutoryMax, method, DUAA_WARNING } from '../api/_exposure.js';
import { ISSUES } from '../api/_copy-issues.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok  ', name); };

const NOW = new Date('2026-12-08T12:00:00Z').getTime();
const DAY = 86400000;
const has = { signup: true, engagement: false, purchase: true, basis: true, status: true };
const opts = { now: NOW, validityDays: 730, has, optoutKeys: null };
const old = new Date(NOW - 1000 * DAY).toISOString();

t('personal and company addresses are told apart', () => {
  assert.equal(isCompanyAddress('jo@gmail.com'), false);
  assert.equal(isCompanyAddress('jo@hotmail.co.uk'), false);
  assert.equal(isCompanyAddress('jo@btinternet.com'), false);
  assert.equal(isCompanyAddress('jo@acme.co.uk'), true);
  assert.equal(isCompanyAddress('not-an-email'), false);
});

t('consent past the period: red for a personal address, amber company check for a company one', () => {
  const p = classifyContact({ email: 'jo@gmail.com', dateAdded: old }, opts);
  assert.equal(p.band, 'red');
  assert.ok(p.reasons.includes('consent_expired'));
  const c = classifyContact({ email: 'jo@acme.co.uk', dateAdded: old }, opts);
  assert.equal(c.band, 'amber');
  assert.ok(c.reasons.includes('company_address'));
  assert.ok(!c.reasons.includes('consent_expired'));
  assert.equal(c.daysLeft, null);
});

t('bought data at a company address is a company check, not red', () => {
  const c = classifyContact({ email: 'jo@acme.co.uk', consentBasis: 'purchased', dateAdded: new Date(NOW).toISOString() }, opts);
  assert.equal(c.band, 'amber');
  assert.ok(!c.reasons.includes('third_party'));
});

t('opt-outs at a company address stay red', () => {
  const c = classifyContact({ email: 'jo@acme.co.uk', status: 'unsubscribed', dateAdded: old }, opts);
  assert.equal(c.band, 'red');
  assert.ok(c.reasons.includes('opted_out'));
});

t('soft opt-in with no purchase is amber, and not flagged for a charity', () => {
  const recent = new Date(NOW - 10 * DAY).toISOString();
  const p = classifyContact({ email: 'jo@gmail.com', consentBasis: 'soft_opt_in', dateAdded: recent }, opts);
  assert.equal(p.band, 'amber');
  assert.ok(p.reasons.includes('soft_optin_no_purchase'));
  const ch = classifyContact({ email: 'jo@gmail.com', consentBasis: 'soft_opt_in', dateAdded: recent }, { ...opts, charity: true });
  assert.ok(!ch.reasons.includes('soft_optin_no_purchase'));
});

t('the soft opt-in reveal is amber and mentions a quote', () => {
  const recent = new Date(NOW - 10 * DAY).toISOString();
  const ins = buildListInsights(
    [{ email: 'a@gmail.com', consentBasis: 'soft_opt_in', dateAdded: recent, originalIndex: 0 },
     { email: 'b@acme.co.uk', dateAdded: old, originalIndex: 1 }],
    { now: NOW, mapping: { a: 'email', b: 'consent_basis', c: 'date_added', d: 'last_purchase' } });
  const soft = ins.reveals.find(r => r.kind === 'soft_opt_in');
  assert.equal(soft.severity, 'amber');
  assert.match(soft.text, /quote/);
  assert.ok(ins.reveals.find(r => r.kind === 'company_address'));
  assert.equal(ins.reasonCounts.consent_expired || 0, 0);
});

t('no £ figure for issues the ICO has never fined on their own', () => {
  for (const type of ['dpa_breach', 'no_article26_agreement', 'partner_no_data_sharing_agreement', 'data_quality']) {
    const e = buildExposureForFix(type, '1m_10m', null, null, 'general');
    assert.equal(e.category, 'ICO');
    assert.equal(e.hasRange, false);
    assert.equal(e.noFine, true);
    assert.match(e.outcome, /reprimand/);
  }
  const m = method();
  assert.equal(m.ico.find(x => x.type === 'dpa_breach').noFine, true);
  assert.equal(m.ico.find(x => x.type === 'consent_missing').noFine, false);
});

t('consent-too-old ranges are halved', () => {
  const e = buildExposureForFix('consent_expired', 'under_1m', null, null, 'general');
  assert.equal(e.realisticLow, 2500);
  assert.equal(e.realisticHigh, 12500);
});

t('B2B multiplier is 1.0; ICO ranges say they are before any early payment discount', () => {
  assert.equal(SECTOR_MULTIPLIERS.b2b, 1.0);
  const e = buildExposureForFix('consent_missing', 'under_1m', null, null, 'b2b');
  assert.match(e.rangeLabel, /early payment discount/);
  assert.match(e.basisNote, /turnover band sets the starting range/);
});

t('factor changes: no clean history, prompt fix and vulnerable targeting added, concealment raised', () => {
  assert.equal(FACTORS.clean_history, undefined);
  assert.equal(FACTORS.fixed_promptly.weight, -0.10);
  assert.equal(FACTORS.vulnerable_targeted.weight, 0.20);
  assert.equal(FACTORS.concealed_sender.weight, 0.20);
  const got = ruleFactors({ fixType: 'consent_missing' }, 'general', { regulatorContact: false, complaints: false });
  assert.ok(!got.some(f => f.id === 'clean_history'));
});

t('lost sales if an ad is pulled: 0 / 10 / 25%', () => {
  assert.deepEqual(COMMERCIAL_ASSUMPTIONS.salesLost, { low: 0, likely: 0.10, high: 0.25 });
});

t('CMA figure is labelled as the legal maximum; PECR warning is dated December 2026', () => {
  assert.match(cmaStatutoryMax('under_1m').label, /^Legal maximum/);
  assert.match(DUAA_WARNING, /as of December 2026/);
});

t('every copy issue but "other" has a checked citation; fake reviews cite 3.44', () => {
  const missing = Object.entries(ISSUES).filter(([, v]) => !v.cite).map(([k]) => k);
  assert.deepEqual(missing, ['other']);
  assert.match(ISSUES.incentivised_review.cite, /3\.44/);
});

console.log(`\n${n} checks passed`);
