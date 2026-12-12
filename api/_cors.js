// ─────────────────────────────────────────────────────────────
// SENDWIZE — _cors.js v1.0 (Dec 2026)
// Underscore prefix: not an endpoint. Which websites' pages may call
// the Sendwize API from a browser. Every endpoint used to answer
// Access-Control-Allow-Origin: *, so any website could call it from a
// visitor's browser and read the answer. Now only Sendwize's own sites can.
//
// Allowed:
//   https://sendwize.co.uk and https://www.sendwize.co.uk (live site)
//   https://new-mvp-v2.webflow.io (Webflow staging)
//   https://sendwize-backend.vercel.app and this project's Vercel previews
//   anything in SENDWIZE_ALLOWED_ORIGINS (comma separated, e.g. a new domain)
//
// Calls with no Origin header (cron, server to server, curl) are not a
// browser matter and carry on as before: login checks still apply.
// The Site guard beacon (guard.js ?action=collect) and g.js stay open to
// every site on purpose, since customers' own websites post to them.
// ─────────────────────────────────────────────────────────────

export const DEFAULT_ORIGINS = [
  'https://sendwize.co.uk',
  'https://www.sendwize.co.uk',
  'https://new-mvp-v2.webflow.io',
  'https://sendwize-backend.vercel.app',
];
// Vercel preview deployments of this project only
const PREVIEW = /^https:\/\/sendwize-backend-[a-z0-9-]+-ian-wildishs-projects\.vercel\.app$/;

export function originAllowed(origin, env = process.env) {
  if (!origin || typeof origin !== 'string') return false;
  const o = origin.trim().replace(/\/+$/, '').toLowerCase();
  const extra = String(env.SENDWIZE_ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean);
  return DEFAULT_ORIGINS.includes(o) || extra.includes(o) || PREVIEW.test(o);
}

// Sets the CORS headers for this request. Use in place of
// res.setHeader('Access-Control-Allow-Origin', '*').
export function setCors(req, res) {
  const origin = req.headers?.origin;
  res.setHeader('Vary', 'Origin');
  if (originAllowed(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
}
