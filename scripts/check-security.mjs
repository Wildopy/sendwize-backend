// node scripts/check-security.mjs — v1.0. Checks the security settings:
// only Sendwize's own websites may call the API from a browser (CORS),
// error reports to Sentry mask personal data and secrets, no endpoint
// answers every website with "*" except the Site guard beacon, and every
// endpoint checks who is calling.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const ok = (c, m) => { assert.ok(c, m); pass++; };

const C = await import('../api/_cors.js');
for (const o of ['https://sendwize.co.uk', 'https://www.sendwize.co.uk', 'https://new-mvp-v2.webflow.io', 'https://sendwize-backend.vercel.app',
  'https://sendwize-backend-git-claude-plan-t-4553ca-ian-wildishs-projects.vercel.app']) ok(C.originAllowed(o, {}), `allowed: ${o}`);
for (const o of ['https://evil.example', 'https://sendwize.co.uk.evil.example', 'http://sendwize.co.uk', 'https://new-mvp-v2.webflow.io.evil.io',
  'https://sendwize-backend-x-someone-else.vercel.app', 'null', '', undefined]) ok(!C.originAllowed(o, {}), `refused: ${o}`);
ok(C.originAllowed('https://app.example.com', { SENDWIZE_ALLOWED_ORIGINS: 'https://app.example.com/' }), 'extra origin from the setting');
const headers = {};
C.setCors({ headers: { origin: 'https://evil.example' } }, { setHeader: (k, v) => { headers[k] = v; } });
ok(!headers['Access-Control-Allow-Origin'], 'no CORS header for another website');
C.setCors({ headers: { origin: 'https://sendwize.co.uk' } }, { setHeader: (k, v) => { headers[k] = v; } });
ok(headers['Access-Control-Allow-Origin'] === 'https://sendwize.co.uk' && headers.Vary === 'Origin', 'own site gets its origin back');

const M = await import('../api/_monitor.js');
const s = M.scrub('Failed for jo.bloggs@shop.co.uk mem_abc123XYZ recABCDEFGHIJKLMN sk-ant-api03-aaaaaaaaaaaaaaaaaaaa Bearer eyJhbGciOiJIUzI1NiJ9');
ok(!/jo\.bloggs|abc123XYZ|ABCDEFGHIJKLMN|aaaaaaaaaaaa|eyJhbGci/.test(s), `masked: ${s}`);
ok(M.parseDsn('https://k@o1.ingest.sentry.io/42')?.project === '42', 'reads a Sentry DSN');
ok(M.parseDsn('not a dsn') === null, 'ignores a bad DSN');
ok((await M.report(['x'], 'error', {})) === false, 'sends nothing without SENTRY_DSN');

// Every endpoint: no "*" CORS (except the guard beacon), and an identity check
const api = path.join(ROOT, 'api');
for (const f of fs.readdirSync(api).filter(f => /^[a-z].*\.js$/.test(f))) {
  const src = fs.readFileSync(path.join(api, f), 'utf8');
  const stars = (src.match(/Access-Control-Allow-Origin',\s*'\*'/g) || []).length;
  ok(stars === (f === 'guard.js' ? 1 : 0), `${f}: "*" CORS only on the guard beacon`);
  ok(/requireAuth|requireInternal|authenticate\(|verifyAuth\(/.test(src), `${f}: checks who is calling`);
}
const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
const all = (vercel.headers || []).find(h => h.source === '/(.*)');
for (const k of ['X-Content-Type-Options', 'Referrer-Policy', 'Strict-Transport-Security', 'Content-Security-Policy'])
  ok(all && all.headers.some(h => h.key === k), `security header ${k}`);

console.log(`check-security: ${pass} checks passed`);
