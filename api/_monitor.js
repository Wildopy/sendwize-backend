// ─────────────────────────────────────────────────────────────
// SENDWIZE — _monitor.js v1.0 (Dec 2026)
// Underscore prefix: not an endpoint. Error monitoring with Sentry,
// with no extra package: errors go to Sentry's HTTP endpoint.
//
// Switch it on by setting SENTRY_DSN in Vercel (Sentry → Settings →
// Projects → your project → Client Keys (DSN)). Without it nothing is sent.
//
// What is reported: every console.error() in any endpoint (each route
// already logs its failures that way), plus unhandled errors. Imported
// once by _auth.js, which every endpoint loads.
//
// Privacy: only the error message and stack are sent, never request
// bodies, headers or contact lists. Email addresses, Airtable record ids,
// member ids and API keys are masked in the text before it leaves.
// At most 20 reports per warm function per minute, and the same message
// at most once a minute.
// ─────────────────────────────────────────────────────────────
import { randomUUID } from 'node:crypto';

const MAX_PER_MIN = 20;
let windowStart = 0, sentInWindow = 0;
const recent = new Map();

export function parseDsn(dsn) {
  const m = String(dsn || '').trim().match(/^https:\/\/([^@/]+)@([^/]+)\/(?:.*\/)?(\d+)$/);
  return m ? { key: m[1], host: m[2], project: m[3], dsn: String(dsn).trim() } : null;
}

// Masks personal data and secrets in text sent to Sentry
export function scrub(text) {
  return String(text == null ? '' : text)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\bmem_[A-Za-z0-9]+/g, 'mem_[id]')
    .replace(/\brec[A-Za-z0-9]{14}\b/g, 'rec[id]')
    .replace(/\b(sk-ant-|sk_live_|sk_test_|pk_|re_|Bearer\s+)[A-Za-z0-9._-]{12,}/g, '$1[secret]')
    .replace(/\bpat[A-Za-z0-9]{14}\.[A-Za-z0-9]{20,}/g, 'pat[secret]')
    .slice(0, 8000);
}

function describe(args) {
  const err = args.find(a => a instanceof Error);
  const text = args.map(a => (a instanceof Error ? a.message : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
  return { err, text: scrub(text) };
}

function frames(stack) {
  return String(stack || '').split('\n').slice(1, 30).map(l => {
    const m = l.match(/at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/);
    return m ? { function: m[1] || '?', filename: m[2].replace(/^.*\/api\//, 'api/'), lineno: +m[3], colno: +m[4], in_app: !/node_modules|node:/.test(m[2]) } : null;
  }).filter(Boolean).reverse();
}

export function buildEvent(args, level = 'error', env = process.env) {
  const { err, text } = describe(args);
  const ev = {
    event_id: randomUUID().replace(/-/g, ''),
    timestamp: Date.now() / 1000,
    platform: 'node',
    level,
    logger: 'console',
    environment: env.VERCEL_ENV || 'development',
    release: env.VERCEL_GIT_COMMIT_SHA ? env.VERCEL_GIT_COMMIT_SHA.slice(0, 12) : undefined,
    server_name: 'sendwize-backend',
    message: { formatted: text },
  };
  if (err) {
    ev.exception = { values: [{ type: err.name || 'Error', value: scrub(err.message), stacktrace: { frames: frames(err.stack) } }] };
  }
  return ev;
}

export async function report(args, level = 'error', env = process.env) {
  const d = parseDsn(env.SENTRY_DSN);
  if (!d) return false;
  const now = Date.now();
  if (now - windowStart > 60000) { windowStart = now; sentInWindow = 0; }
  if (sentInWindow >= MAX_PER_MIN) return false;
  const ev = buildEvent(args, level, env);
  const sig = ev.message.formatted.slice(0, 200);
  if (recent.has(sig) && now - recent.get(sig) < 60000) return false;
  recent.set(sig, now);
  if (recent.size > 200) recent.clear();
  sentInWindow++;
  const body = [
    JSON.stringify({ event_id: ev.event_id, sent_at: new Date().toISOString(), dsn: d.dsn }),
    JSON.stringify({ type: 'event' }),
    JSON.stringify(ev),
  ].join('\n');
  const send = fetch(`https://${d.host}/api/${d.project}/envelope/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-sentry-envelope', 'X-Sentry-Auth': `Sentry sentry_version=7, sentry_key=${d.key}, sentry_client=sendwize/1.0` },
    body,
  }).then(r => r.ok).catch(() => false);
  // Keep the function alive until the report is sent (Vercel's waitUntil)
  try { globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(send); } catch {}
  return send;
}

// Install once per warm function
if (!globalThis.__swMonitor) {
  globalThis.__swMonitor = true;
  const original = console.error.bind(console);
  console.error = (...args) => {
    original(...args);
    try { report(args); } catch {}
  };
  process.on('unhandledRejection', e => { original('[unhandledRejection]', e); report(['Unhandled rejection:', e instanceof Error ? e : new Error(String(e))], 'fatal').catch(() => {}); });
}
