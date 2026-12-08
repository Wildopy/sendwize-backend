// node scripts/check-plans.mjs — v1.1 (owner logins). Checks plan tiers (api/_plans.js)
// and the gates built on them: which plan unlocks which tool, the upgrade
// card a locked tool answers with, per-plan daily limits, one email
// platform on Starter, and that nothing changes while tiers are off.
// Memberstack, Airtable and Upstash are faked; nothing leaves the machine.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const P = await import('../api/_plans.js');
let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; if (process.env.VERBOSE) console.log('  ok', msg); };
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); pass++; };

// ── 1. Pure rules ──
const ENV = { SENDWIZE_STARTER_PLAN_IDS: 'pln_s', SENDWIZE_PRO_PLAN_IDS: 'pln_p, pln_p2', SENDWIZE_AGENCY_PLAN_IDS: 'pln_a' };
eq(P.tiersOn({}), false, 'tiers are off until Starter or Pro ids are set');
eq(P.tiersOn({ SENDWIZE_AGENCY_PLAN_IDS: 'pln_a' }), false, 'the agency switch alone does not turn tiers on');
eq(P.tiersOn(ENV), true, 'tiers on with plan ids');
eq(P.tierFromPlanIds(['pln_s'], {}), 'agency', 'tiers off: everyone gets everything');
eq(P.tierFromPlanIds(['pln_s'], ENV), 'starter');
eq(P.tierFromPlanIds(['pln_p2'], ENV), 'pro', 'second Pro id (e.g. a founding price plan) counts');
eq(P.tierFromPlanIds(['pln_a'], ENV), 'agency');
eq(P.tierFromPlanIds(['pln_s', 'pln_p'], ENV), 'pro', 'two plans: the higher wins');
eq(P.tierFromPlanIds(['pln_old'], ENV), 'pro', 'an older paid plan in no list keeps every Pro tool');
eq(P.tierFromPlanIds(['pln_s', 'pln_old'], ENV), 'pro', 'Starter beside an older plan counts as Pro');
eq(P.tierFromPlanIds([], ENV), null, 'no active plan');
eq(P.tierFromPlanIds(null, ENV), 'agency', 'Memberstack outage never locks out a payer');

for (const f of ['defence_pack', 'site_monitoring', 'campaign_defence', 'claims_watch', 'third_parties', 'rehearsal', 'connections']) {
  ok(!P.allows('starter', f), `Starter does not include ${f}`);
  ok(P.allows('pro', f) && P.allows('agency', f), `Pro and Agency include ${f}`);
}
ok(!P.allows('pro', 'workspaces') && P.allows('agency', 'workspaces'), 'client workspaces are Agency only');
ok(P.allows('starter', 'copy_checker'), 'a tool not in the map is on every plan');
eq(P.connectionCap('starter'), 1); eq(P.connectionCap('pro'), 3); eq(P.connectionCap('agency'), 3);
eq(P.scaledLimit(60, 'starter'), 20, 'Starter gets a third of each limit');
eq(P.scaledLimit(60, 'pro'), 60); eq(P.scaledLimit(1, 'starter'), 1, 'never below 1');

const card = P.upgradeBody('claims_watch', 'starter');
eq(card.code, 'upgrade_required'); eq(card.needsName, 'Pro'); eq(card.tierName, 'Starter');
ok(/Your Starter plan doesn't include Claims watch\. It comes with Pro and Agency\./.test(card.error), card.error);
ok(/doesn't include client workspaces\. It comes with the Agency plan\./.test(P.upgradeBody('workspaces', 'pro').error), P.upgradeBody('workspaces', 'pro').error);
ok(/doesn't include the one-click defence pack/.test(P.upgradeBody('defence_pack', 'starter').error));
const view = P.planView('starter', ENV);
ok(view.tiersOn && view.locked.includes('third_parties') && view.locked.includes('workspaces'), 'plan view lists locked tools');
eq(P.planView('agency', ENV).locked, [], 'Agency has nothing locked');

// ── 2. The gates, end to end, with Memberstack / Airtable / Upstash faked ──
process.env.MEMBERSTACK_SECRET_KEY = 'sk_test';
process.env.BASE_ID = 'base'; process.env.AIRTABLE_TOKEN = 'token';
process.env.CONNECTIONS_SECRET = 'x'.repeat(40);
process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test'; process.env.UPSTASH_REDIS_REST_TOKEN = 't';
const PLANS = { mem_starter: ['pln_s'], mem_pro: ['pln_p'], mem_agency: ['pln_a'], mem_none: [] };
const require = createRequire(new URL('../api/package.json', import.meta.url));
const ms = require('@memberstack/admin');
ms.init = () => ({
  verifyToken: async ({ token }) => ({ id: token }),
  members: { retrieve: async ({ id }) => ({ data: { planConnections: (PLANS[id] || []).map(planId => ({ planId, status: 'ACTIVE' })) } }) },
});
(ms.default || {}).init = ms.init;

// A made-up key in Mailchimp's format, built here so secret scanners don't flag it
const FAKE_MC_KEY = '0123456789abcdef'.repeat(2) + '-' + 'us21';
const counters = new Map();
const CONNS = { mem_starter: [{ id: 'recCONNAAAAAAAAA1', fields: { UserID: 'mem_starter', Provider: 'klaviyo', KeyMask: 'pk_…1234', Account: 'Shop' } }] };
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith('https://redis.test')) {
    const cmd = JSON.parse(opts.body);
    if (cmd[0] === 'INCR') { const n = (counters.get(cmd[1]) || 0) + 1; counters.set(cmd[1], n); return new Response(JSON.stringify({ result: n })); }
    return new Response(JSON.stringify({ result: 1 }));
  }
  if (url.includes('api.airtable.com')) {
    const m = url.match(/UserID\}\s*=\s*'([^']+)'/) || decodeURIComponent(url).match(/UserID\}\s*=\s*'([^']+)'/);
    const who = m ? m[1] : '';
    if (url.includes('/Connections')) return new Response(JSON.stringify({ records: CONNS[who] || [] }));
    return new Response(JSON.stringify({ records: [] }));
  }
  return new Response('{}', { status: 404 });
};

function call(handler, { member, method = 'GET', action, body = {}, query = {} }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; },
      send(o) { resolve({ status: this.statusCode, body: o }); return this; },
    };
    const req = { method, url: `/api?action=${action}`, query: { action, ...query }, body: method === 'GET' ? undefined : { ...body }, headers: { authorization: `Bearer ${member}` } };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

// Tiers on
Object.assign(process.env, ENV);
const claims = (await import('../api/claims-bank.js')).default;
const third = (await import('../api/third-parties.js')).default;
const vault = (await import('../api/vault.js')).default;
const data = (await import('../api/data.js')).default;
const submit = (await import('../api/submit-check.js')).default;
const conns = (await import('../api/connections.js')).default;
const profile = (await import('../api/profile.js')).default;
const { checkLimit } = await import('../api/_limits.js');

let r = await call(claims, { member: 'mem_starter', action: 'list' });
eq(r.status, 403, 'Starter: Claims watch refused'); eq(r.body.code, 'upgrade_required'); eq(r.body.feature, 'claims_watch');
r = await call(claims, { member: 'mem_pro', action: 'list' });
ok(r.status !== 403, `Pro: Claims watch opens (got ${r.status})`);
r = await call(third, { member: 'mem_starter', action: 'load', query: { userId: 'mem_starter' } });
eq(r.status, 403, 'Starter: Third parties refused'); eq(r.body.feature, 'third_parties');
r = await call(third, { member: 'mem_agency', action: 'load', query: { userId: 'mem_agency' } });
ok(r.status !== 403, 'Agency: Third parties opens');
r = await call(vault, { member: 'mem_starter', action: 'pack', query: { userId: 'mem_starter' } });
eq(r.status, 403, 'Starter: defence pack refused'); eq(r.body.feature, 'defence_pack');
r = await call(vault, { member: 'mem_starter', action: 'list', query: { userId: 'mem_starter' } });
ok(r.status !== 403, 'Starter: evidence vault timeline opens');
r = await call(data, { member: 'mem_starter', method: 'POST', action: 'simulation-run' });
eq(r.status, 403, 'Starter: Regulator rehearsal refused'); eq(r.body.feature, 'rehearsal');
r = await call(data, { member: 'mem_starter', action: 'history', query: { type: 'ai' } });
ok(r.status !== 403, 'Starter: check history opens');
r = await call(submit, { member: 'mem_starter', action: 'dossier-list' });
eq(r.status, 403, 'Starter: Campaign Defence refused'); eq(r.body.feature, 'campaign_defence');
r = await call(submit, { member: 'mem_starter', method: 'POST', action: 'signoff-view', body: {} });
ok(r.body?.code !== 'upgrade_required', 'an approver\'s sign-off link is never plan-gated');

// One email platform on Starter
r = await call(conns, { member: 'mem_starter', method: 'POST', action: 'connect', body: { provider: 'mailchimp', apiKey: FAKE_MC_KEY } });
eq(r.status, 403, 'Starter: a second platform refused'); eq(r.body.feature, 'connections');
ok(/Klaviyo is already connected/.test(r.body.error), r.body.error);
r = await call(conns, { member: 'mem_starter', action: 'status' });
eq(r.body.cap, 1, 'status tells the page Starter connects one platform');
r = await call(conns, { member: 'mem_pro', action: 'status' });
eq(r.body.cap, 3);

// The plan the browser reads
r = await call(profile, { member: 'mem_starter', action: 'plan' });
eq(r.body.plan.tier, 'starter'); ok(r.body.plan.locked.includes('claims_watch'));
r = await call(profile, { member: 'mem_none', action: 'plan' });
eq(r.body.plan.tier, null, 'no plan: tier null');

// Per-plan limits (copy_scan is 60 today)
const lim = async (member, n, ws) => {
  let last = true;
  const auth = { kind: 'member', memberId: member, userId: ws ? `${member}__${ws}` : member, workspace: ws };
  for (let i = 0; i < n; i++) last = await checkLimit({}, { status() { return this; }, json() {} }, auth, 'copy_scan');
  return last;
};
ok(await lim('mem_starter', 20), 'Starter: 20th copy check of the day allowed');
ok(!(await lim('mem_starter', 1)), 'Starter: 21st refused (a third of 60)');
ok(await lim('mem_pro', 60) && !(await lim('mem_pro', 1)), 'Pro: today\'s limit of 60');
ok(await lim('mem_agency', 60, 'wsaaaaaaaaaa') && await lim('mem_agency', 60, 'wsbbbbbbbbbb'), 'Agency: limits per client workspace');

// The owner's own login: every tool without a plan
process.env.SENDWIZE_ADMIN_MEMBER_IDS = 'mem_owner, mem_other';
ok(P.isAdminMember('mem_owner') && !P.isAdminMember('mem_none') && !P.isAdminMember(''), 'admin list');
r = await call(claims, { member: 'mem_owner', action: 'list' });
ok(r.status !== 403, 'owner login: Claims watch opens with no plan');
r = await call(profile, { member: 'mem_owner', action: 'plan' });
eq(r.body.plan.tier, 'agency', 'owner login counts as Agency');
r = await call(claims, { member: 'mem_none', action: 'list' });
eq(r.status, 403, 'someone not on the list with no plan is still refused');
delete process.env.SENDWIZE_ADMIN_MEMBER_IDS;

// Tiers off: everything as before
delete process.env.SENDWIZE_STARTER_PLAN_IDS; delete process.env.SENDWIZE_PRO_PLAN_IDS;
r = await call(claims, { member: 'mem_starter', action: 'list' });
ok(r.status !== 403, 'tiers off: Starter keeps Claims watch');
r = await call(conns, { member: 'mem_starter', method: 'POST', action: 'connect', body: { provider: 'mailchimp', apiKey: FAKE_MC_KEY } });
ok(r.body?.code !== 'upgrade_required', 'tiers off: no connection cap');

console.log(`check-plans: ${pass} checks passed`);
