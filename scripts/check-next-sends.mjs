// Checks for "Your next sends" (api/_next-sends.js).
// Run: node scripts/check-next-sends.mjs
import assert from 'node:assert/strict';
import { nextSends, sendRow, savedParts, validRef } from '../api/_next-sends.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok', name); };
const now = Date.parse('2026-12-14T09:00:00Z');
const at = h => new Date(now + h * 3600e3).toISOString();
const d = (id, h, extra = {}) => ({ provider: 'mailchimp', providerName: 'Mailchimp', id, name: `Email ${id}`, status: 'scheduled', sendAt: at(h), ...extra });

t('only scheduled emails in the next 7 days, soonest first', () => {
  const out = nextSends([d('c', 50), d('a', 2), d('past', -1), d('later', 24 * 8), { ...d('draft', 5), status: 'draft', sendAt: null }], {}, { now });
  assert.deepEqual(out.sends.map(r => r.id), ['a', 'c']);
  assert.equal(out.later, 1);
  assert.equal(out.drafts, 1);
});

t('an email never checked is "unchecked" and names all three parts', () => {
  const r = sendRow(d('a', 2));
  assert.equal(r.state, 'unchecked');
  assert.equal(r.call, null);
  assert.equal(r.label, 'Not checked');
  assert.equal(r.missing.length, 3);
});

t('copy checked only: the copy call, with the list and pages named as not checked', () => {
  const r = sendRow(d('a', 2, { lastCheck: { checkId: 'rec1', call: 'go' } }));
  assert.equal(r.state, 'go');
  assert.deepEqual(r.missing, ['the list', 'the linked pages']);
  assert.match(r.headline, /Not checked: the list and the linked pages/);
});

t('the worst part wins once the list and pages are saved', () => {
  const saved = savedParts({ audience: { checked: true, call: 'hold', listName: 'VIP' }, pages: { checked: true, call: 'go' } });
  const r = sendRow(d('a', 2, { lastCheck: { checkId: 'rec1', call: 'fix_first' } }), saved);
  assert.equal(r.state, 'hold');
  assert.equal(r.list, 'VIP');
  assert.match(r.headline, /^Hold this send/);
});

t('saved parts drop anything unexpected', () => {
  const s = savedParts({ audience: { checked: true, call: 'maybe' }, pages: null });
  assert.deepEqual(s.audience, { checked: false, call: null });
  assert.deepEqual(s.pages, { checked: false, call: null });
});

t('counts add up per call', () => {
  const saved = { 'mailchimp:b': savedParts({ audience: { checked: true, call: 'go' }, pages: { checked: true, call: 'go' } }) };
  const out = nextSends([d('a', 1), d('b', 2, { lastCheck: { call: 'go' } }), d('c', 3, { lastCheck: { call: 'hold' } })], saved, { now });
  assert.deepEqual(out.counts, { go: 1, fix_first: 0, hold: 1, unchecked: 1 });
  assert.equal(out.sends[1].headline, 'Go. The words, the list and the linked pages all check out.');
});

t('source refs are platform:id only', () => {
  assert.ok(validRef('klaviyo:01HXYZ'));
  assert.ok(!validRef('klaviyo:../x'));
  assert.ok(!validRef('gmail:abc'));
});

console.log(`\n${n} checks passed`);
