// Checks the Google Ads rules in the Copy Checker without calling the AI.
//   node scripts/check-google-ads.mjs
import assert from 'node:assert/strict';
import { parseGoogleAd, parseGoogleAdText, googleAdText, googleAdsFindings, sampleCombinations, rewriteOverLimits } from '../api/_google-ads.js';
import { copyFacts, reviewFindings } from '../api/_copy-review.js';
import { sendCall } from '../api/_send-call.js';

let failures = 0;
const check = (name, fn) => { try { fn(); console.log('ok  ', name); } catch (e) { failures++; console.log('FAIL', name, '\n     ', e.message); } };
const ad = (h, d, extra = {}) => parseGoogleAd({ headlines: h, descriptions: d, ...extra });
const find = (a, opts) => googleAdsFindings(a, opts);
const types = fs => fs.map(f => f.issue_type);

check('free headline with its condition in an unpinned description is flagged', () => {
  const a = ad(['Free Delivery Today', 'Oak Sofas Made in Leeds', 'Shop the Autumn Range'], ['Handmade sofas in 40 fabrics.', 'Free delivery on orders over £500.']);
  const f = find(a).filter(v => v.issue_type === 'hidden_conditions');
  assert.equal(f.length, 1);
  assert.match(f[0].issue, /Headline 1.*Description 2/);
  assert.equal(f[0].severity, 'high');
});
check('the same condition pinned to D1 is fine', () => {
  const a = ad(['Free Delivery Today', 'Oak Sofas Made in Leeds', 'Shop the Autumn Range'], ['D1: Free delivery on orders over £500.', 'Handmade sofas in 40 fabrics.']);
  assert.equal(find(a).filter(v => v.issue_type === 'hidden_conditions').length, 0);
  assert.equal(a.descriptions[0].pin, 'D1');
});
check('a condition pinned to H3 is not always shown', () => {
  const a = ad(['Up to 50% Off Sofas', 'Oak Sofas Made in Leeds', 'H3: Selected lines only'], ['Handmade sofas.', 'Order online today.']);
  assert.equal(find(a).filter(v => v.issue_type === 'hidden_conditions').length, 1);
});
check('a condition in the same headline is fine', () => {
  const a = ad(['Free Delivery Over £50', 'Oak Sofas', 'Shop Now'], ['Handmade sofas.', 'Order online today.']);
  assert.equal(find(a).filter(v => v.issue_type === 'hidden_conditions').length, 0);
});
check('an unrelated condition is not paired with a #1 claim', () => {
  const a = ad(['UK\'s No.1 Sofa Maker', 'Oak Sofas', 'Shop Now'], ['Free delivery on orders over £500.', 'Handmade sofas.']);
  assert.equal(find(a).filter(v => v.issue_type === 'hidden_conditions' && /No\.1/.test(v.issue)).length, 0);
});
check('an asterisk is flagged', () => {
  const a = ad(['Sofas from £499*', 'Oak Sofas', 'Shop Now'], ['Handmade sofas.', 'Order online today.']);
  assert.ok(find(a).some(v => v.issue_type === 'hidden_conditions' && /asterisk/.test(v.issue)));
});
check('a 5* rating is not treated as a footnote', () => {
  const a = ad(['5* Rated Sofa Shop', 'Oak Sofas', 'Shop Now'], ['Handmade sofas.', 'Order online today.']);
  assert.ok(!find(a).some(v => /asterisk/.test(v.issue)));
});
check('editorial: length, capitals, emoji, repeated punctuation, phone number', () => {
  const a = ad(['This Headline Is Far Too Long For Google', 'FREE Sofas', 'Shop Now!!'], ['Call 0113 496 0000 today 🛋️', 'Handmade sofas.']);
  const f = find(a).filter(v => v.issue_type === 'ad_platform');
  const said = f.map(v => v.issue).join(' | ');
  for (const re of [/40 characters/, /capitals/, /emoji/, /repeated punctuation/, /phone numbers/]) assert.match(said, re);
  assert.ok(f.every(v => v.severity !== 'critical' && !/fine/i.test(v.regulation)));
});
check('acronyms are not shouting', () => {
  const a = ad(['UK VAT Returns Made Easy', 'HMRC Approved Software', 'Try It Today'], ['Software for UK small businesses.', 'Set up in minutes.']);
  assert.ok(!find(a).some(v => /capitals/.test(v.issue)));
});
check('finance and gambling ads ask for Google verification', () => {
  assert.ok(find(ad(['Low Rate Loans', 'Apply Online', 'Quick Decision'], ['Loans from £1,000.', 'Apply today.'])).some(v => v.requiresEvidence && /FCA/.test(v.issue)));
  assert.ok(find(ad(['Online Casino', 'Play Today', 'New Games'], ['Hundreds of slots.', 'Play now.'])).some(v => v.requiresEvidence && /Gambling Commission/.test(v.issue)));
  assert.ok(!find(ad(['Oak Sofas', 'Shop Now', 'Made in Leeds'], ['Handmade sofas.', 'Order online.'])).some(v => v.requiresEvidence));
});
check('platform-only findings never make it a Hold; the hidden condition makes it Fix first', () => {
  const a = ad(['Free Delivery Today', 'FREE Sofas', 'Shop Now'], ['Handmade sofas.', 'Free delivery on orders over £500.']);
  const facts = copyFacts('googleads', googleAdText(a));
  const out = reviewFindings([], facts, { contextFindings: find(a) });
  assert.equal(sendCall(out).verdict, 'fix_first');
});
check('AI findings about opt-out, sender, #ad or Google policy are dropped for a search ad', () => {
  const a = ad(['Oak Sofas', 'Shop Now', 'Made in Leeds'], ['Handmade sofas.', 'Order online.']);
  const facts = copyFacts('googleads', googleAdText(a));
  const F = (issue_type, severity) => ({ regulation: '', issue: 'x', location: '', recommendation: '', requiresEvidence: false, issue_type, severity });
  const out = reviewFindings([F('opt_out_missing', 'critical'), F('sender_details', 'high'), F('hidden_ad', 'critical'), F('ad_platform', 'medium'), F('superlative_claim', 'high')], facts, {});
  assert.deepEqual(types(out), ['superlative_claim']);
});
check('the ad as text reads back to the same ad', () => {
  const a = ad(['H1: Oak Sofas', 'Shop Now', 'Made in Leeds'], ['Handmade sofas.', 'D1: Order online.'], { paths: ['sofas', 'oak'], finalUrl: 'https://example.co.uk/sofas' });
  const b = parseGoogleAdText(googleAdText(a));
  assert.deepEqual(b, a);
});
check('a sample combination shows the claim without its condition', () => {
  const a = ad(['Free Delivery Today', 'Oak Sofas Made in Leeds', 'Shop the Autumn Range'], ['Handmade sofas in 40 fabrics.', 'Free delivery on orders over £500.', 'Order online.']);
  const c = sampleCombinations(a);
  const risky = c.find(x => x.risky);
  assert.ok(risky);
  assert.equal(risky.headlines[0], 'Free Delivery Today');
  assert.ok(!risky.descriptions.some(d => /over £500/.test(d)));
});
check('rewrite length check finds headlines over 30', () => {
  const over = rewriteOverLimits('Headlines:\nOak Sofas\nThis Headline Is Far Too Long For Google\n\nDescriptions:\nD1: Fine.');
  assert.equal(over.length, 1); assert.equal(over[0].kind, 'headline');
});

console.log(failures ? `\n${failures} failed` : '\nAll passed');
process.exit(failures ? 1 : 0);
