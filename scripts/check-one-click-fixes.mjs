// Checks for the one-click fixes from the pre-send check
// (api/_suppress.js and the writes in api/_esp.js, with fetch mocked).
// Run: node scripts/check-one-click-fixes.mjs
import assert from 'node:assert/strict';
import { contactsFromPull, pickSuppress, consentMonthsFrom, suppressListName, subjectFromRewrite, cleanSubject } from '../api/_suppress.js';
import { PROVIDERS, emailText } from '../api/_esp.js';
import { emailKey } from '../api/_list-insights.js';

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok', name); };
const now = Date.parse('2026-12-12T12:00:00Z');
const daysAgo = d => new Date(now - d * 864e5).toISOString().slice(0, 10);

// ── Picking who to leave out ──
const KL_HEADERS = ['Email', 'First Active', 'Last Active', 'Email Marketing Consent', 'Consent Timestamp', 'Initial Source', 'Consent Basis', 'Unsubscribed', 'Historic Customer Lifetime Value', 'Historic Number of Orders'];
const klPull = {
  headers: KL_HEADERS,
  rows: [
    ['fresh@gmail.com', daysAgo(30), daysAgo(5), 'SUBSCRIBED', daysAgo(30), 'form', 'consent', 'no', 40, 1],
    ['old@gmail.com', daysAgo(1200), daysAgo(1000), 'SUBSCRIBED', daysAgo(1200), 'form', 'consent', 'no', '', ''],
    ['quiet@gmail.com', daysAgo(500), daysAgo(400), 'SUBSCRIBED', daysAgo(500), 'form', 'consent', 'no', '', ''],
    ['never@gmail.com', daysAgo(30), daysAgo(5), 'NEVER_SUBSCRIBED', '', 'checkout', '', 'no', '', ''],
    ['gone@gmail.com', daysAgo(100), daysAgo(50), 'UNSUBSCRIBED', daysAgo(100), 'form', '', 'yes', '', ''],
    ['leak@gmail.com', daysAgo(20), daysAgo(3), 'SUBSCRIBED', daysAgo(20), 'form', 'consent', 'no', '', ''],
    ['fresh@gmail.com', daysAgo(30), daysAgo(5), 'SUBSCRIBED', daysAgo(30), 'form', 'consent', 'no', 40, 1],
  ],
  ids: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P1'],
};

await t('pulled Klaviyo rows become List health contacts, deduplicated, ids kept', () => {
  const { contacts } = contactsFromPull('klaviyo', klPull);
  assert.equal(contacts.length, 6);
  assert.equal(contacts[0].email, 'fresh@gmail.com');
  assert.equal(contacts[0].platformId, 'P1');
  assert.equal(contacts[3].marketingConsent, 'not_subscribed');
  assert.equal(contacts[4].unsubscribedFlag, true);
});

await t('leaves out unconsented and dead contacts, never the ones the platform already skips', () => {
  const { contacts, mapping } = contactsFromPull('klaviyo', klPull);
  const optouts = new Set([emailKey('leak@gmail.com')]);
  const p = pickSuppress(contacts, { mapping, consentMonths: 24, optoutKeys: optouts, now });
  const got = Object.fromEntries(p.picked.map(x => [x.email, x.reason]));
  assert.deepEqual(got, { 'old@gmail.com': 'consent_expired', 'quiet@gmail.com': 'dormant', 'never@gmail.com': 'not_subscribed', 'leak@gmail.com': 'leak' });
  assert.equal(p.count, 4); assert.equal(p.total, 6);
  assert.equal(p.picked.find(x => x.email === 'leak@gmail.com').id, 'P6');
  assert.ok(!got['gone@gmail.com'], 'unsubscribed is left to the platform');
  assert.ok(!got['fresh@gmail.com']);
});

await t('each group can be switched off', () => {
  const { contacts, mapping } = contactsFromPull('klaviyo', klPull);
  const onlyDead = pickSuppress(contacts, { mapping, now, groups: { unconsented: false, dead: true } });
  assert.deepEqual(onlyDead.picked.map(x => x.email), ['old@gmail.com', 'quiet@gmail.com']); // old is dormant too
  const onlyConsent = pickSuppress(contacts, { mapping, now, groups: { unconsented: true, dead: false } });
  assert.deepEqual(onlyConsent.picked.map(x => x.email).sort(), ['never@gmail.com', 'old@gmail.com']);
  assert.ok(onlyConsent.reasons.every(r => r.group === 'unconsented'));
});

await t('the consent period follows the member\'s List health setting', () => {
  const { contacts, mapping } = contactsFromPull('klaviyo', klPull);
  const long = pickSuppress(contacts, { mapping, now, consentMonths: 48, groups: { unconsented: true, dead: false } });
  assert.ok(!long.picked.some(x => x.email === 'old@gmail.com'), '1,000 days is inside 48 months');
  assert.equal(consentMonthsFrom({ Results: JSON.stringify({ insights: { consentMonths: 36 } }) }), 36);
  assert.equal(consentMonthsFrom(null), 24);
  assert.equal(consentMonthsFrom({ Results: 'not json' }), 24);
});

await t('Mailchimp pulls map too: cleaned and unsubscribed are skipped, low rating is dead weight', () => {
  const pull = {
    headers: ['Email Address', 'Status', 'Date Added', 'OPTIN_TIME', 'OPTIN_IP', 'CONFIRM_TIME', 'MEMBER_RATING', 'Source', 'Total Revenue', 'Number of Orders'],
    rows: [
      ['a@gmail.com', 'subscribed', daysAgo(60), daysAgo(60), '', '', 4, 'form', '', ''],
      ['b@gmail.com', 'subscribed', daysAgo(600), daysAgo(600), '', '', 1, 'form', '', ''],
      ['c@gmail.com', 'cleaned', daysAgo(600), daysAgo(600), '', '', 1, 'form', '', ''],
      ['d@gmail.com', 'unsubscribed', daysAgo(600), daysAgo(600), '', '', 1, 'form', '', ''],
    ],
  };
  const { contacts, mapping } = contactsFromPull('mailchimp', pull);
  const p = pickSuppress(contacts, { mapping, now });
  assert.deepEqual(p.picked.map(x => [x.email, x.reason, x.id]), [['b@gmail.com', 'dormant', null]]);
});

await t('names, subject lines from the rewrite, and subject limits', () => {
  assert.equal(suppressListName('Newsletter UK', new Date('2026-12-12')), 'Sendwize: leave out of Newsletter UK (2026-12-12)');
  assert.equal(subjectFromRewrite('From: Lamp Co\nSubject: Autumn sale: up to 30% off lamps\n\nEmail body:\nHi'), 'Autumn sale: up to 30% off lamps');
  assert.equal(subjectFromRewrite('subject line: "Last few days"\nbody'), 'Last few days');
  assert.equal(subjectFromRewrite('Hi there, no subject here'), '');
  assert.deepEqual(cleanSubject('  Two\nlines  '), { subject: 'Two lines' });
  assert.ok(cleanSubject('').error);
  assert.ok(cleanSubject('x'.repeat(151)).error);
});

await t('pulled email text still reads the same', () => {
  assert.equal(emailText('<p>Hi *|FNAME|*</p>').text, 'Hi [fname]');
});

// ── Changes in the platform (fetch mocked) ──
let calls = [];
function mockFetch(routes) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url: String(url), body: init.body ? JSON.parse(init.body) : null });
    for (const [m, re, reply] of routes) {
      if (m === method && re.test(String(url))) {
        const out = typeof reply === 'function' ? reply(init) : reply;
        const status = out?.httpStatus || 200;
        const body = out?.httpStatus ? out.body : out;
        return new Response(body == null ? null : JSON.stringify(body), { status });
      }
    }
    return new Response('{"detail":"no route"}', { status: 404 });
  };
}
const KEY_KL = 'pk_' + 'a'.repeat(30);
const KEY_MC = 'f'.repeat(32) + '-us21';
const kl = PROVIDERS.klaviyo.writes, mc = PROVIDERS.mailchimp.writes;

await t('Klaviyo: makes a list, adds profiles in batches of 1,000', async () => {
  mockFetch([
    ['POST', /\/api\/lists\/$/, { data: { id: 'L9' } }],
    ['POST', /\/api\/lists\/L9\/relationships\/profiles\/$/, { httpStatus: 204, body: null }],
  ]);
  const picked = Array.from({ length: 2300 }, (_, i) => ({ email: `p${i}@gmail.com`, id: `P${i}` }));
  const out = await kl.suppress(KEY_KL, { name: 'Sendwize: leave out', picked });
  assert.deepEqual(out, { id: 'L9', name: 'Sendwize: leave out', added: 2300 });
  const adds = calls.filter(c => /relationships/.test(c.url));
  assert.deepEqual(adds.map(c => c.body.data.length), [1000, 1000, 300]);
  assert.deepEqual(adds[0].body.data[0], { type: 'profile', id: 'P0' });
});

await t('Klaviyo: excludes the list from a draft, keeping who it goes to', async () => {
  mockFetch([
    ['GET', /\/api\/campaigns\/C1\/$/, { data: { id: 'C1', attributes: { status: 'Draft', audiences: { included: ['LA'], excluded: ['LX'] } } } }],
    ['PATCH', /\/api\/campaigns\/C1\/$/, { data: { id: 'C1' } }],
  ]);
  const out = await kl.exclude(KEY_KL, 'C1', 'L9', 'Sendwize: leave out');
  assert.equal(out.excluded, true);
  const patch = calls.find(c => c.method === 'PATCH');
  assert.deepEqual(patch.body.data.attributes.audiences, { included: ['LA'], excluded: ['LX', 'L9'] });
});

await t('Klaviyo: a scheduled email is not changed, the member is told how', async () => {
  mockFetch([['GET', /\/api\/campaigns\/C1\/$/, { data: { id: 'C1', attributes: { status: 'Scheduled', audiences: { included: ['LA'] } } } }]]);
  const out = await kl.exclude(KEY_KL, 'C1', 'L9', 'Sendwize: leave out');
  assert.equal(out.excluded, false);
  assert.match(out.note, /Unschedule it/);
  assert.ok(!calls.some(c => c.method === 'PATCH'));
});

await t('Klaviyo: subject change sends the whole content back with the new subject', async () => {
  mockFetch([
    ['GET', /\/api\/campaigns\/C1\/\?include=campaign-messages$/, { data: { id: 'C1', attributes: { status: 'Draft' } }, included: [{ type: 'campaign-message', id: 'M1', attributes: { content: { subject: 'ENDS TONIGHT', preview_text: 'Hurry', from_email: 'hi@lamp.co', from_label: 'Lamp Co' } } }] }],
    ['PATCH', /\/api\/campaign-messages\/M1\/$/, { data: { id: 'M1' } }],
  ]);
  const out = await kl.subject(KEY_KL, 'C1', 'Autumn sale');
  assert.deepEqual(out, { previous: 'ENDS TONIGHT', subject: 'Autumn sale' });
  const patch = calls.find(c => c.method === 'PATCH');
  assert.deepEqual(patch.body.data.attributes.content, { subject: 'Autumn sale', preview_text: 'Hurry', from_email: 'hi@lamp.co', from_label: 'Lamp Co' });
});

await t('Klaviyo: a read-only key gets told what key to make', async () => {
  mockFetch([['POST', /\/api\/lists\/$/, { httpStatus: 403, body: { errors: [] } }]]);
  await assert.rejects(kl.suppress(KEY_KL, { name: 'x', picked: [{ id: 'P1' }] }), /Full access to Lists and Campaigns/);
});

await t('Mailchimp: makes a tag and adds members in batches of 500', async () => {
  mockFetch([
    ['POST', /\/lists\/abc123\/segments$/, { id: 77, name: 'Sendwize: leave out' }],
    ['POST', /\/lists\/abc123\/segments\/77$/, init => ({ total_added: JSON.parse(init.body).members_to_add.length })],
  ]);
  const picked = Array.from({ length: 1200 }, (_, i) => ({ email: `p${i}@gmail.com` }));
  const out = await mc.suppress(KEY_MC, { name: 'Sendwize: leave out', picked, listId: 'abc123' });
  assert.deepEqual(out, { id: '77', name: 'Sendwize: leave out', added: 1200 });
  assert.ok(calls[0].url.startsWith('https://us21.api.mailchimp.com/3.0/'));
  assert.deepEqual(calls.slice(1).map(c => c.body.members_to_add.length), [500, 500, 200]);
});

await t('Mailchimp: excludes the tag, adding to an "all" segment but never an "any" or saved one', async () => {
  mockFetch([
    ['GET', /\/campaigns\/C2\?/, { status: 'save', recipients: { list_id: 'abc123', segment_opts: { match: 'all', conditions: [{ condition_type: 'Interests', field: 'interests-1', op: 'interestcontains', value: ['x'] }] } } }],
    ['PATCH', /\/campaigns\/C2$/, {}],
  ]);
  let out = await mc.exclude(KEY_MC, 'C2', '77', 'Sendwize: leave out');
  assert.equal(out.excluded, true);
  const so = calls.find(c => c.method === 'PATCH').body.recipients.segment_opts;
  assert.equal(so.match, 'all');
  assert.equal(so.conditions.length, 2);
  assert.deepEqual(so.conditions[1], { condition_type: 'StaticSegment', field: 'static_segment', op: 'static_not', value: 77 });

  mockFetch([['GET', /\/campaigns\/C2\?/, { status: 'save', recipients: { list_id: 'abc123', segment_opts: { saved_segment_id: 5 } } }]]);
  out = await mc.exclude(KEY_MC, 'C2', '77', 'Sendwize: leave out');
  assert.equal(out.excluded, false); assert.match(out.note, /not tagged Sendwize: leave out/);
  assert.ok(!calls.some(c => c.method === 'PATCH'));

  mockFetch([['GET', /\/campaigns\/C2\?/, { status: 'save', recipients: { list_id: 'abc123', segment_opts: { match: 'any', conditions: [{ field: 'x' }] } } }]]);
  out = await mc.exclude(KEY_MC, 'C2', '77', 'n');
  assert.equal(out.excluded, false);
});

await t('Mailchimp: subject change keeps From name and reply-to; scheduled emails are refused', async () => {
  mockFetch([
    ['GET', /\/campaigns\/C2\?/, { status: 'save', settings: { subject_line: 'Old', from_name: 'Lamp Co', reply_to: 'hi@lamp.co', title: 'Autumn' } }],
    ['PATCH', /\/campaigns\/C2$/, {}],
  ]);
  const out = await mc.subject(KEY_MC, 'C2', 'New');
  assert.deepEqual(out, { previous: 'Old', subject: 'New' });
  assert.deepEqual(calls.find(c => c.method === 'PATCH').body, { settings: { subject_line: 'New', from_name: 'Lamp Co', reply_to: 'hi@lamp.co', title: 'Autumn' } });

  mockFetch([['GET', /\/campaigns\/C2\?/, { status: 'schedule', settings: {} }]]);
  await assert.rejects(mc.subject(KEY_MC, 'C2', 'New'), /only lets Sendwize change a draft/);
});

await t('HubSpot: subject only, drafts only', async () => {
  mockFetch([
    ['GET', /\/marketing\/v3\/emails\/123$/, { id: '123', state: 'DRAFT', subject: 'Old' }],
    ['PATCH', /\/marketing\/v3\/emails\/123$/, {}],
  ]);
  const out = await PROVIDERS.hubspot.writes.subject('pat-eu1-' + 'a'.repeat(36), '123', 'New');
  assert.deepEqual(out, { previous: 'Old', subject: 'New' });
  assert.equal(PROVIDERS.hubspot.writes.suppress, undefined);
});

console.log(`\n${n} checks passed`);
