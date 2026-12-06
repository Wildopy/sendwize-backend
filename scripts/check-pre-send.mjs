// node scripts/check-pre-send.mjs — checks the pre-send pull (api/_esp.js
// drafts / draft for Klaviyo, Mailchimp and HubSpot, against recorded API
// shapes), the email-to-text step, and the evidence vault (api/_vault.js).
// No network: fetch is replaced with canned responses.
import assert from 'node:assert/strict';

process.env.CONNECTIONS_SECRET = 'test';
const { PROVIDERS, emailText, draftOrder } = await import('../api/_esp.js');
const { vaultItem, packFingerprint, matches } = await import('../api/_vault.js');

const routes = [];
globalThis.fetch = async (url, init = {}) => {
  const hit = routes.find(([re]) => re.test(String(url)));
  if (!hit) throw new Error(`No canned response for ${url}`);
  const body = typeof hit[1] === 'function' ? hit[1](String(url), init) : hit[1];
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};
const on = (re, body) => routes.unshift([re, body]);

// ── email → text ──
const t = emailText(`<html><head><style>p{}</style><title>x</title></head><body>
  <div style="display:none;max-height:0">Hidden preheader</div>
  <h1>Autumn sale &amp; more</h1><p>Hi *|FNAME|*, was &pound;149, now &pound;79. Ends {{ event.date }}.</p>
  <p><a href="https://shop.example/sale?a=1&amp;b=2">Shop <b>now</b></a></p><img src="x.png" alt="Lamp on a desk">
  <ul><li>Free delivery</li><li>30-day returns</li></ul><p><a href="*|UNSUB|*">Unsubscribe</a></p></body></html>`);
assert.ok(!/Hidden preheader|p\{\}/.test(t.text), 'drops head and hidden preheader');
assert.ok(t.text.includes('Autumn sale & more'));
assert.ok(t.text.includes('Hi [fname], was £149, now £79. Ends [event date].'), t.text);
assert.ok(t.text.includes('[image: Lamp on a desk]'));
assert.ok(t.text.includes('• Free delivery\n• 30-day returns'), t.text);
assert.deepEqual(t.links, [{ url: 'https://shop.example/sale?a=1&b=2', text: 'Shop now' }]);

// ── Mailchimp ──
const MC = 'test-us21'; // fake: only the data centre suffix is read
on(/us21\.api\.mailchimp\.com\/3\.0\/campaigns\?status=schedule/, { campaigns: [{ id: 'mc1', type: 'regular', status: 'schedule', send_time: '2026-12-08T09:00:00+00:00', create_time: '2026-12-01T10:00:00+00:00', settings: { title: 'Xmas launch', subject_line: 'Our biggest sale ever' }, recipients: { list_name: 'Newsletter' } }] });
on(/us21\.api\.mailchimp\.com\/3\.0\/campaigns\?status=save/, { campaigns: [{ id: 'mc2', type: 'regular', status: 'save', create_time: '2026-12-02T10:00:00+00:00', settings: { title: '', subject_line: 'Draft one' }, recipients: { list_name: 'Newsletter' } }, { id: 'rss1', type: 'rss', status: 'save', settings: { title: 'RSS' } }] });
on(/campaigns\/mc1\?fields/, { id: 'mc1', status: 'schedule', send_time: '2026-12-08T09:00:00+00:00', settings: { title: 'Xmas launch', subject_line: 'Our biggest sale ever', preview_text: 'Ends Sunday', from_name: 'Brightside', reply_to: 'hi@brightside.co.uk' }, recipients: { list_name: 'Newsletter' } });
on(/campaigns\/mc1\/content/, { html: '<p>Everything half price. Best prices in the UK.</p>', plain_text: 'Everything half price.' });
const mcList = await PROVIDERS.mailchimp.drafts(MC);
assert.equal(mcList.length, 2, 'skips RSS campaigns');
assert.deepEqual(mcList.map(d => [d.id, d.status]), [['mc1', 'scheduled'], ['mc2', 'draft']]);
assert.equal(mcList[1].name, 'Draft one', 'falls back to the subject for a name');
const mc = await PROVIDERS.mailchimp.draft(MC, 'mc1');
assert.equal(mc.subject, 'Our biggest sale ever');
assert.equal(mc.previewText, 'Ends Sunday');
assert.equal(mc.from, 'Brightside <hi@brightside.co.uk>');
assert.equal(mc.text, 'Everything half price. Best prices in the UK.');
assert.equal(mc.status, 'scheduled');
await assert.rejects(PROVIDERS.mailchimp.draft(MC, '../lists'), /Choose an email/);

// ── Klaviyo ──
const KL = 'test-klaviyo';
on(/a\.klaviyo\.com\/api\/campaigns\/\?filter/, { data: [
  { id: 'k1', attributes: { name: 'Black Friday', status: 'Scheduled', send_time: '2026-12-07T08:00:00Z', updated_at: '2026-12-01T00:00:00Z' }, relationships: { 'campaign-messages': { data: [{ id: 'm1', type: 'campaign-message' }] } } },
  { id: 'k2', attributes: { name: 'Welcome back', status: 'Draft', updated_at: '2026-12-03T00:00:00Z' }, relationships: { 'campaign-messages': { data: [{ id: 'm2', type: 'campaign-message' }] } } },
  { id: 'k3', attributes: { name: 'Old', status: 'Sent' }, relationships: {} },
], included: [{ type: 'campaign-message', id: 'm1', attributes: { content: { subject: 'BF is here' } } }, { type: 'campaign-message', id: 'm2', attributes: { definition: { content: { subject: 'We miss you' } } } }], links: {} });
on(/a\.klaviyo\.com\/api\/campaigns\/k2\/\?include/, { data: { id: 'k2', attributes: { name: 'Welcome back', status: 'Draft' } }, included: [{ type: 'campaign-message', id: 'm2', attributes: { definition: { content: { subject: 'We miss you', preview_text: '20% off inside', from_label: 'Brightside', from_email: 'hi@brightside.co.uk' } } } }] });
on(/campaign-messages\/m2\/template/, { data: { attributes: { html: '<p>Come back for 20% off. Guaranteed lowest prices.</p>', text: null } } });
const klList = await PROVIDERS.klaviyo.drafts(KL);
assert.deepEqual(klList.map(d => [d.id, d.status, d.subject]), [['k1', 'scheduled', 'BF is here'], ['k2', 'draft', 'We miss you']]);
const kl = await PROVIDERS.klaviyo.draft(KL, 'k2');
assert.equal(kl.previewText, '20% off inside');
assert.equal(kl.from, 'Brightside <hi@brightside.co.uk>');
assert.equal(kl.text, 'Come back for 20% off. Guaranteed lowest prices.');

// ── HubSpot ──
const HS = 'test-hubspot';
on(/api\.hubapi\.com\/marketing\/v3\/emails\?limit/, { results: [
  { id: 11, name: 'Spring promo', subject: 'Spring is here', state: 'SCHEDULED', publishDate: '2026-12-09T10:00:00Z' },
  { id: 12, name: 'Draft news', subject: 'News', state: 'DRAFT', updatedAt: '2026-12-04T00:00:00Z' },
  { id: 13, name: 'Sent', state: 'PUBLISHED' }, { id: 14, name: 'Flow', state: 'AUTOMATED_DRAFT' },
] });
on(/api\.hubapi\.com\/marketing\/v3\/emails\/12/, { id: 12, name: 'Draft news', subject: 'News', state: 'DRAFT', from: { fromName: 'Brightside', replyTo: 'hi@brightside.co.uk' },
  content: { widgets: { preview_text: { body: { value: 'Read all about it' } }, hero: { body: { html: '<h2>Big news</h2><p>Clinically proven to work.</p>', css_class: 'x' } }, button: { body: { text: 'Shop', link: 'https://x.example' } } } } });
const hsList = await PROVIDERS.hubspot.drafts(HS);
assert.deepEqual(hsList.map(d => [d.id, d.status]), [['11', 'scheduled'], ['12', 'draft']], 'skips sent and automated emails');
const hs = await PROVIDERS.hubspot.draft(HS, '12');
assert.equal(hs.previewText, 'Read all about it');
assert.ok(hs.text.includes('Big news') && hs.text.includes('Clinically proven to work.') && hs.text.includes('Shop'), hs.text);
assert.ok(!hs.text.includes('Read all about it'), 'preview text kept apart from the body');

// ── Order: scheduled soonest first, then drafts newest first ──
const order = [...mcList, ...klList, ...hsList].sort(draftOrder).map(d => d.id);
assert.deepEqual(order, ['k1', 'mc1', '11', '12', 'k2', 'mc2']);

// ── Evidence vault ──
const copyRec = { id: 'recAAAAAAAAAAAAAA', createdTime: '2026-12-05T10:00:00.000Z', fields: {
  FileName: 'Mailchimp: Xmas launch', ContentType: 'email', SourceRef: 'mailchimp:mc1', MarketingCopy: 'Subject: Our biggest sale ever\n\nBest prices in the UK.',
  Analysis: JSON.stringify({ violations: [{ severity: 'medium', regulation: 'CAP 3.7', issue: 'Superlative claim', requiresEvidence: true }] }) } };
const item = vaultItem('copy', copyRec);
assert.equal(item.outcome, 'Fix first');
assert.equal(item.detail.source, 'Mailchimp campaign mc1');
assert.ok(/^[a-f0-9]{64}$/.test(item.seal));
assert.equal(vaultItem('copy', copyRec).seal, item.seal, 'same record, same seal');
const edited = { ...copyRec, fields: { ...copyRec.fields, MarketingCopy: 'changed' } };
assert.notEqual(vaultItem('copy', edited).seal, item.seal, 'a changed record has a different seal');
assert.equal(vaultItem('campaign', { id: 'recB', createdTime: '2026-12-01T00:00:00Z', fields: { CampaignTitle: 'Not approved yet', DefenceStatus: 'building' } }), null, 'unapproved campaigns stay out');
const camp = vaultItem('campaign', { id: 'recC', createdTime: '2026-12-01T00:00:00Z', fields: { CampaignTitle: 'Xmas', DefenceStatus: 'approved', ApprovedAt: '2026-12-04', ApprovedBy: 'Sam', ApprovalHash: 'abc', SignoffJson: JSON.stringify({ status: 'approved', decidedBy: 'Alex', tokenHash: 'secret' }) } });
assert.equal(camp.outcome, 'Signed off');
assert.ok(!JSON.stringify(camp).includes('secret'), 'sign-off token hash never in the vault');
assert.ok(matches(item, 'xmas mailchimp') && !matches(item, 'summer'));
assert.notEqual(packFingerprint([item, camp]), packFingerprint([camp, item]), 'fingerprint covers order');

console.log('Pre-send pull and evidence vault: all checks passed');
