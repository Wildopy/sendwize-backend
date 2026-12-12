// Checks for alerts and the monthly value email (api/_alerts.js).
// Run: node scripts/check-alerts.mjs
import assert from 'node:assert/strict';
import {
  parseAlerts, cleanAlerts, alertsView, notify, scheduledSendsMessages, guardMessages,
  signoffSlack, signoffDecidedSlack, previousMonth, buildValueReport, valueEmail,
} from '../api/_alerts.js';
import { vaultEntriesFrom } from '../api/_vault.js';

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok', name); };
const HOOK = 'https://hooks.slack.com/services/T000/B000/abcdefghijklmnop';

await t('settings default to everything on, Slack off', () => {
  const s = parseAlerts(null);
  assert.equal(s.email, true);
  assert.equal(s.slackWebhook, '');
  assert.ok(Object.values(s.events).every(Boolean));
  assert.equal(parseAlerts('{bad json').email, true);
});

await t('saving keeps the webhook unless it is replaced or removed', () => {
  const saved = JSON.stringify({ slackWebhook: HOOK, events: { monthly: false } });
  const kept = cleanAlerts({ email: false }, saved);
  assert.equal(kept.slackWebhook, HOOK);
  assert.equal(kept.email, false);
  assert.equal(kept.events.monthly, false);
  assert.equal(cleanAlerts({ slackWebhook: '' }, saved).slackWebhook, '');
  assert.throws(() => cleanAlerts({ slackWebhook: 'https://evil.example.com/hook' }), /Slack webhook/);
  assert.equal(cleanAlerts({ events: { siteGuard: 'yes' } }).events.siteGuard, true, 'non-booleans are ignored');
});

await t('the browser only ever sees the webhook masked', () => {
  const v = alertsView({ slackWebhook: HOOK });
  assert.equal(v.slack, true);
  assert.ok(!JSON.stringify(v).includes('B000/'));
  assert.match(v.slackMask, /…\/mnop$/);
});

await t('notify respects the member settings and never throws', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), body: JSON.parse(opts.body) }); return { ok: true, status: 200 }; };
  process.env.RESEND_API_KEY = 'test';
  try {
    const member = { email: 'sam@shop.co.uk', alerts: parseAlerts({ slackWebhook: HOOK }) };
    const out = await notify(member, 'siteGuard', { email: { subject: 's', html: 'h' }, slack: { text: 't', blocks: [] } });
    assert.ok(out.email.sent && out.slack.sent);
    assert.equal(calls.length, 2);
    assert.ok(calls.some(c => c.url === HOOK && c.body.text === 't'));
    calls.length = 0;
    const off = await notify({ ...member, alerts: parseAlerts({ slackWebhook: HOOK, events: { siteGuard: false } }) }, 'siteGuard', { email: { subject: 's', html: 'h' } });
    assert.ok(!off.email.sent && calls.length === 0, 'turned off: nothing sent');
    const noEmail = await notify({ email: 'sam@shop.co.uk', alerts: parseAlerts({ email: false }) }, 'siteGuard', { email: { subject: 's', html: 'h' } });
    assert.ok(!noEmail.email.sent && calls.length === 0, 'email off: no email');
    globalThis.fetch = async () => { throw new Error('network down'); };
    const failed = await notify(member, 'siteGuard', { email: { subject: 's', html: 'h' }, slack: { text: 't' } });
    assert.equal(failed.email.sent, false);
    assert.equal(failed.slack.sent, false);
    assert.equal((await notify(null, 'siteGuard', {})).email.sent, false);
  } finally { globalThis.fetch = realFetch; delete process.env.RESEND_API_KEY; }
});

await t('scheduled sends put Holds first and say so', () => {
  const due = [
    { name: 'Weekend offer', provider: 'Mailchimp', sendAt: '2026-12-13T09:00:00Z', lastCheck: null },
    { name: 'Miracle cream <launch>', provider: 'Klaviyo', sendAt: '2026-12-13T18:00:00Z', lastCheck: { call: 'hold', label: 'Hold' } },
    { name: 'Gift guide', provider: 'Klaviyo', sendAt: '2026-12-13T07:00:00Z', lastCheck: { call: 'fix_first', label: 'Fix first' } },
  ];
  const m = scheduledSendsMessages(due, { userId: 'mem_1' });
  assert.equal(m.holds, 1);
  assert.equal(m.total, 3);
  assert.match(m.email.subject, /An email on Hold sends in the next 30 hours/);
  assert.ok(m.email.html.indexOf('Miracle cream') < m.email.html.indexOf('Gift guide'), 'Hold first');
  assert.ok(m.email.html.includes('Miracle cream &lt;launch&gt;'), 'HTML escaped');
  assert.ok(m.slack.blocks[1].text.text.includes(':octagonal_sign: *Hold*'));
  assert.ok(m.slack.blocks[1].text.text.includes('Miracle cream &lt;launch&gt;'), 'Slack escaped');
  const none = scheduledSendsMessages([due[0]], { userId: 'mem_1' });
  assert.match(none.email.subject, /^1 email sending soon without a Go/);
});

await t('Site guard messages list what was caught', () => {
  const m = guardMessages('shop.co.uk', [{ title: 'Meta Pixel fires before anyone accepts cookies', detail: 'Yesterday…', severity: 'high', regulator: 'ICO', ruleRef: 'PECR Reg 6' }], { userId: 'mem_1' });
  assert.match(m.email.subject, /^Site guard: Meta Pixel fires/);
  assert.ok(m.email.html.includes('PECR Reg 6'));
  assert.ok(m.slack.blocks.some(b => b.type === 'actions' && b.elements[0].url.includes('domain=shop.co.uk')));
});

await t('Slack sign-off has Approve and Send back buttons on the one-time link', () => {
  const link = 'https://sendwize-backend.vercel.app/sign-off.html#t=abc';
  const m = signoffSlack({ title: 'Winter sale', requestedBy: 'Sam', summary: { items: [{ label: 'Copy check', verdict: 'hold', detail: '1 item' }, { label: 'List', verdict: 'go', detail: 'ok' }] }, note: 'Goes Friday', link, expiresAt: '2026-12-26T00:00:00Z' });
  const btns = m.blocks.find(b => b.type === 'actions').elements;
  assert.deepEqual(btns.map(b => b.url), [`${link}&d=approve`, `${link}&d=return`, link]);
  assert.ok(m.blocks[0].text.text.includes('1 of 2 checks are a clear Go'));
  assert.ok(m.blocks[1].text.text.includes(':octagonal_sign: *Copy check*'));
  const d = signoffDecidedSlack({ title: 'Winter sale', who: 'Priya', decision: 'return', note: 'Change the claim', viaSlack: true });
  assert.match(d.text, /^Sent back: Winter sale/);
});

await t('previous month is the calendar month before', () => {
  const m = previousMonth(new Date('2026-12-01T09:00:00Z'));
  assert.equal(m.key, '2026-11');
  assert.equal(m.label, 'November 2026');
  assert.equal(previousMonth(new Date('2027-01-02T09:00:00Z')).key, '2026-12');
});

await t('value report counts last month only and adds up savings per list', () => {
  const month = previousMonth(new Date('2026-12-01T09:00:00Z'));
  const crit = { violations: [{ severity: 'critical', issue: 'x' }] };
  const fix = { violations: [{ severity: 'high', issue: 'y' }] };
  const src = {
    copy: [
      { id: 'rec1', createdTime: '2026-11-03T10:00:00Z', fields: { CheckDate: '2026-11-03', Verdict: 'HOLD', Analysis: JSON.stringify(crit) } },
      { id: 'rec2', createdTime: '2026-11-04T10:00:00Z', fields: { CheckDate: '2026-11-04', Verdict: 'REVIEW', Analysis: JSON.stringify(fix) } },
      { id: 'rec3', createdTime: '2026-11-05T10:00:00Z', fields: { CheckDate: '2026-11-05', Verdict: 'GO', RiskScore: 5, Analysis: JSON.stringify({ violations: [], recheckOf: 'rec2' }) } },
      { id: 'rec4', createdTime: '2026-10-30T10:00:00Z', fields: { CheckDate: '2026-10-30', Verdict: 'HOLD', Analysis: JSON.stringify(crit) } },
      { id: 'rec5', createdTime: '2026-11-06T10:00:00Z', fields: { CheckDate: '2026-11-06' } },
    ],
    lists: [
      { id: 'rl1', createdTime: '2026-11-10T10:00:00Z', fields: { ListName: 'Newsletter', CheckDate: '2026-11-10', TotalContacts: 8000, Results: JSON.stringify({ insights: { leaks: { count: 12 }, realList: { savings: { contacts: 3000 } } } }) } },
      { id: 'rl2', createdTime: '2026-09-10T10:00:00Z', fields: { ListName: 'newsletter', CheckDate: '2026-09-10', TotalContacts: 7000, Results: JSON.stringify({ insights: { realList: { savings: { contacts: 9999 } } } }) } },
      { id: 'rl3', createdTime: '2026-08-10T10:00:00Z', fields: { ListName: 'VIP', CheckDate: '2026-08-10', TotalContacts: 500, Results: JSON.stringify({ insights: { realList: { savings: { contacts: 1000 } } } }) } },
      { id: 'rl4', createdTime: '2026-12-01T08:00:00Z', fields: { ListName: 'VIP', CheckDate: '2026-12-01', TotalContacts: 500, Results: JSON.stringify({ insights: { realList: { savings: { contacts: 50000 } } } }) } },
    ],
    sweeps: [{ id: 'rs1', createdTime: '2026-01-01T00:00:00Z', fields: { Domain: 'shop.co.uk', GuardJson: JSON.stringify({ alerts: [{ title: 'Meta Pixel fires early', firstSeen: '2026-11-20T03:15:00Z' }, { title: 'Old', firstSeen: '2026-10-01T03:15:00Z' }] }) } }],
    dossiers: [{ id: 'rd1', createdTime: '2026-11-01T00:00:00Z', fields: { CampaignTitle: 'Sale', SignoffJson: JSON.stringify({ status: 'returned', requestedAt: '2026-11-11T10:00:00Z', decidedAt: '2026-11-12T10:00:00Z' }) } }],
  };
  const rep = buildValueReport(src, vaultEntriesFrom(src), month);
  assert.equal(rep.caught.holds, 1, 'October Hold not counted');
  assert.equal(rep.caught.fixFirst, 1);
  assert.equal(rep.caught.fixedToGo, 1);
  assert.equal(rep.caught.sentBack, 1);
  assert.equal(rep.caught.total, 3);
  assert.equal(rep.caught.leaks, 12);
  assert.equal(rep.caught.guard, 1);
  assert.equal(rep.activity.copyChecks, 3, 'failed run skipped');
  assert.equal(rep.savings.contacts, 4000, 'latest per list before the month ended');
  assert.equal(rep.savings.monthly, 40);
  assert.ok(rep.record.total > 0 && rep.record.added > 0);
  assert.ok(rep.record.added <= rep.record.total);
  const e = valueEmail(rep, { dashUrl: 'https://example.com/dash' });
  assert.equal(e.subject, 'November on Sendwize: £40 a month found, 3 risky sends caught, ' + `${rep.record.total} checks on record`);
  assert.ok(e.html.includes('What Sendwize did for you in November'));
  assert.ok(e.html.includes('Meta Pixel fires early (shop.co.uk)'));
});

await t('a member with nothing on record gets no email', () => {
  const rep = buildValueReport({}, [], previousMonth(new Date('2026-12-01T09:00:00Z')));
  assert.equal(rep.hasAnything, false);
  const quiet = valueEmail({ ...rep, record: { total: 4, added: 0, byReg: { ICO: 4 } } }, {});
  assert.match(quiet.subject, /^November on Sendwize: 4 checks on record$/);
  assert.ok(quiet.html.includes('A quiet month'));
});

console.log(`alerts: all ${n} checks passed`);
