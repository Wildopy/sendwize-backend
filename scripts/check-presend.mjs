// Checks for the joined-up pre-send check (api/_presend.js).
// Run: node scripts/check-presend.mjs
import assert from 'node:assert/strict';
import { pickLandingLinks, audienceSummary, pagesSummary, presendCall, sameListName } from '../api/_presend.js';

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok', name); };

t('landing links skip unsubscribe, platform, social and duplicates', () => {
  const got = pickLandingLinks([
    { url: 'https://shop.example.co.uk/sale?utm_source=mc', text: 'Shop the sale' },
    { url: 'https://shop.example.co.uk/sale/?utm_source=other', text: 'Shop now' },
    { url: 'https://example.us21.list-manage.com/unsubscribe?u=1', text: 'Unsubscribe' },
    { url: 'https://shop.example.co.uk/account/preferences', text: 'Update preferences' },
    { url: 'https://www.instagram.com/example', text: 'Instagram' },
    { url: 'mailto:hello@example.co.uk', text: 'Email us' },
    { url: 'https://shop.example.co.uk/privacy', text: 'Privacy' },
    { url: 'https://shop.example.co.uk/lamps', text: 'Lamps' },
    { url: 'https://shop.example.co.uk/rugs', text: 'Rugs' },
    { url: 'https://shop.example.co.uk/chairs', text: 'Chairs' },
  ]);
  assert.deepEqual(got.map(l => new URL(l.url).pathname), ['/sale', '/lamps', '/rugs']);
});

t('list names match whatever the case and spacing', () => {
  assert.ok(sameListName(' Newsletter  UK', 'newsletter uk'));
  assert.ok(!sameListName('', ''));
  assert.ok(!sameListName('VIP', 'VIPs'));
});

const now = Date.parse('2026-12-07T12:00:00Z');
const check = (insights, extra = {}) => ({
  ListName: 'Newsletter', CheckDate: '2026-12-01', TotalContacts: 1000,
  Results: JSON.stringify({ insights }), ...extra,
});

t('no list check says why, never a call', () => {
  const a = audienceSummary(null, { listName: 'Newsletter' });
  assert.equal(a.checked, false); assert.equal(a.call, null);
  assert.match(a.reason, /hasn't been through List health/);
  assert.match(audienceSummary(null, {}).reason, /didn't say which list/);
});

t('opted-out people back on the list hold the send', () => {
  const a = audienceSummary(check({ realList: { total: 1000, green: 900, amber: 60, red: 40, savings: { contacts: 0 } }, leaks: { count: 12 }, reasonCounts: {} }), { now });
  assert.equal(a.call, 'hold');
  assert.match(a.issues[0].text, /12 people who unsubscribed are back on this list/);
});

t('expired consent means fix first, with the monthly saving', () => {
  const a = audienceSummary(check({ realList: { total: 1000, green: 700, amber: 100, red: 200, savings: { contacts: 300 } }, reasonCounts: { consent_expired: 200, opted_out: 50 } }), { now });
  assert.equal(a.call, 'fix_first');
  assert.equal(a.issues.length, 1);
  assert.match(a.issues[0].text, /200 contacts have had no sign-up or engagement/);
  assert.equal(a.savings.contacts, 300);
  assert.ok(a.savings.monthly > 0);
  assert.equal(a.daysOld, 6);
  assert.equal(a.notes.length, 0);
});

t('a clean list is a Go; an old check gets a note, not a worse call', () => {
  const a = audienceSummary(check({ realList: { total: 500, green: 500, amber: 0, red: 0, savings: { contacts: 0 } }, reasonCounts: {} }, { CheckDate: '2026-09-01' }), { now });
  assert.equal(a.call, 'go');
  assert.match(a.notes[0], /Checked 97 days ago/);
});

t('the list £ comes from the stored engine figure only when priced', () => {
  const priced = audienceSummary(check({ realList: { total: 10 } }, { ExposureJson: JSON.stringify({ totalExposure: 41234.6, totalLow: 30000, totalHigh: 52000 }) }), { now });
  assert.deepEqual(priced.exposure, { likely: 41235, low: 30000, high: 52000 });
  const old = audienceSummary(check({ realList: { total: 10 } }, { ExposureJson: JSON.stringify({ totalExposure: null, needsRerun: true }) }), { now });
  assert.equal(old.exposure, null);
});

t('pages: high or medium finding means fix first; unopened pages are not a Go', () => {
  const picked = [{ url: 'https://a.example/x' }, { url: 'https://a.example/y' }];
  const p = pagesSummary({ pages: [
    { url: 'https://a.example/x', verdict: 'needs_attention', findings: [{ title: 'Hidden fee at checkout', severity: 'high' }] },
    { url: 'https://a.example/y', verdict: 'error', error: 'timeout', findings: [] },
  ] }, picked);
  assert.equal(p.checked, true); assert.equal(p.call, 'fix_first'); assert.equal(p.skipped, 1);
  const none = pagesSummary({ pages: [{ url: 'https://a.example/y', verdict: 'error', findings: [] }] }, picked);
  assert.equal(none.checked, false);
  assert.equal(pagesSummary(null, []).reason, 'No landing page links found in this email.');
});

t('one call: worst part wins, missing parts are named', () => {
  const c = presendCall({ copyCall: 'go', audience: { checked: true, call: 'hold' }, pages: { checked: true, call: 'fix_first' } });
  assert.equal(c.verdict, 'hold'); assert.match(c.headline, /^Hold this send\. Something in the list/);
  const g = presendCall({ copyCall: 'go', audience: { checked: false }, pages: { checked: true, call: 'go' } });
  assert.equal(g.verdict, 'go'); assert.equal(g.headline, 'Go on the words and the linked pages. Not checked: the list.');
  const all = presendCall({ copyCall: 'go', audience: { checked: true, call: 'go' }, pages: { checked: true, call: 'go' } });
  assert.equal(all.headline, 'Go. The words, the list and the linked pages all check out.');
  const f = presendCall({ copyCall: 'fix_first', audience: { checked: true, call: 'fix_first' }, pages: { checked: false } });
  assert.equal(f.headline, 'Fix the words and the list first, then send. Not checked: the linked pages.');
  assert.equal(presendCall({}).verdict, null);
});

console.log(`\n${n} checks passed`);
