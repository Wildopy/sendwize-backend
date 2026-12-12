// node scripts/check-pricing.mjs — v1.0. Opens the pricing page
// (public/pricing/) in a headless browser with a fake Memberstack and checks:
// the right price id goes to checkout for each plan, billing and founding
// choice; nothing reaches checkout until the terms box is ticked; a
// visitor signs up first; a member sees their current plan; the savings
// estimate adds up. Needs Playwright (npm i playwright, or a machine that
// has it).
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.log('check-pricing: Playwright not installed, skipped'); process.exit(0); }

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = { '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html' };
const srv = http.createServer((q, r) => {
  let f = path.join(ROOT, decodeURIComponent(q.url.split('?')[0]));
  if (!f.startsWith(ROOT)) { r.writeHead(403); return r.end(); }
  if (f.endsWith('/')) f += 'index.html';
  fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'text/plain' }); r.end(d); });
}).listen(0);
const URL_ = `http://localhost:${srv.address().port}/pricing/`;

let pass = 0;
const eq = (a, b, m) => { assert.deepEqual(a, b, m); pass++; };
const ok = (c, m) => { assert.ok(c, m); pass++; };

// A fake Memberstack: records signups and checkouts instead of leaving the page
const fakeMs = member => `
  window.__calls = [];
  window.$memberstackDom = {
    _m: ${JSON.stringify(member)},
    getCurrentMember: async function () { return { data: this._m }; },
    openModal: async function (t) { __calls.push(['modal', t]); this._m = { id: 'mem_new', planConnections: [] }; return { type: 'SIGNUP' }; },
    hideModal: function () {},
    purchasePlansWithCheckout: async function (o) { __calls.push(['checkout', o.priceId, o.metadata && o.metadata.term]); return { data: { url: '#paid' } }; },
  };`;

const b = await chromium.launch();
async function page(member, before = '') {
  const p = await b.newPage();
  await p.addInitScript(before + fakeMs(member));
  await p.goto(URL_);
  await p.waitForSelector('.swp-card');
  return p;
}
async function buy(p, k) {
  await p.click(`[data-act=buy][data-k=${k}]`);
  ok(await p.isDisabled('#swp-go'), 'Continue is off until the terms box is ticked');
  await p.check('#swp-ag');
  await p.click('#swp-go');
  await p.waitForFunction(() => __calls.some(c => c[0] === 'checkout'));
  return p.evaluate(() => __calls);
}

// Signed in, founding offer open (today is before 1 March 2027)
let p = await page({ id: 'mem_1', planConnections: [] });
eq(await p.textContent('.swp-card:nth-child(1) .swp-amt'), '£79', 'Starter founding monthly');
eq((await p.evaluate(() => __calls)).length, 0, 'nothing happens on load');
let calls = await buy(p, 'pro');
eq(calls, [['checkout', 'prc_pro-founding-monthly-il1ow0v55', '12 months']], 'Pro founding monthly price goes to checkout');
await p.close();

p = await page({ id: 'mem_1', planConnections: [] });
await p.click('[data-act=bill][data-v=annual]');
eq(await p.textContent('.swp-card:nth-child(3) .swp-amt'), '£4,490', 'Agency founding annual');
ok(/two months free/.test(await p.textContent('.swp-card:nth-child(3) .swp-bill')), 'annual says two months free');
calls = await buy(p, 'agency');
eq(calls[0][1], 'prc_agency-founding-annual-om1je0eab', 'Agency founding annual price goes to checkout');
await p.close();

// Founding offer closed: standard prices
p = await page({ id: 'mem_1', planConnections: [] }, 'window.SW_FOUNDING_OPEN = false;');
eq(await p.textContent('.swp-card:nth-child(1) .swp-amt'), '£119', 'Starter standard monthly');
ok(!(await p.$('.swp-found')), 'no founding banner once closed');
calls = await buy(p, 'starter');
eq(calls[0][1], 'prc_starter-monthly-is25l00em', 'Starter standard monthly price goes to checkout');
await p.close();
p = await page({ id: 'mem_1', planConnections: [] }, 'window.SW_FOUNDING_OPEN = false;');
await p.click('[data-act=bill][data-v=annual]');
calls = await buy(p, 'pro');
eq(calls[0][1], 'prc_pro-annual-hh25u00q1', 'Pro standard annual');
await p.close();

// Visitor: signs up first, then checkout
p = await page(null);
calls = await buy(p, 'starter');
eq(calls, [['modal', 'SIGNUP'], ['checkout', 'prc_starter-founding-monthly-ws25o0010', '12 months']], 'a visitor signs up, then goes to checkout');
await p.close();

// Cancel in the confirm box: no checkout
p = await page({ id: 'mem_1', planConnections: [] });
await p.click('[data-act=buy][data-k=pro]');
await p.click('#swp-cancel');
eq((await p.evaluate(() => __calls)).length, 0, 'cancel goes nowhere');
ok(!(await p.$('.swp-ov')), 'confirm box closes');
await p.close();

// A member on Pro sees it as their current plan and can't buy a second one
p = await page({ id: 'mem_2', planConnections: [{ planId: 'pln_pro-annual-1j1ot0v0f', status: 'ACTIVE' }] });
await p.waitForSelector('.swp-btn-cur');
ok(/Your current plan/.test(await p.textContent('.swp-card:nth-child(2) .swp-btn')), 'Pro card shows current plan');
ok(!(await p.$('[data-act=buy]')), 'no buy buttons for a member who already has a plan');
await p.close();

// Savings estimate: 40,000 contacts, 25% never engage, £10 per 1,000
p = await page(null);
eq(await p.textContent('#swp-cn'), '£100', 'default estimate');
await p.fill('#swp-c', '100000');
eq(await p.textContent('#swp-cn'), '£250', '100,000 contacts');
ok(!(await p.$('.swp-vat')), 'no VAT line unless switched on');
await p.close();

await b.close();
srv.close();
console.log(`check-pricing: ${pass} checks passed`);
