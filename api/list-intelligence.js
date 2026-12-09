// ─────────────────────────────────────────────────────────────
// SENDWIZE — list-intelligence.js v2.2
// v2.2 (legal review): company addresses don't fall below the consent
// threshold, and a charity's soft opt-in contacts aren't flagged.
// v2.0: "your real list" (green / amber / red with reasons), consent clock on
// the member's chosen period (default 24 months) replacing the half-life
// model, sign-up source quality joined to Site Sweep form findings, evidence
// pack, unsubscribe leaks across lists (List_Optouts), soft opt-in misuse,
// Case Twin and Black Friday plan. Logic lives in _list-insights.js.
//
// v1.9 (security): every request authenticated via _auth.js; the verified
//   member id replaces any userId from the browser. Calls to generate-fix
//   carry the internal secret. CORS allows the Authorization header.
//
// POST /api/list-intelligence?action=upload       — CSV analysis
// GET  /api/list-intelligence?action=load         — load latest or specific list
// GET  /api/list-intelligence?action=lists        — summary of every named list
// POST /api/list-intelligence?action=certificate  — pre-send clearance
// POST /api/list-intelligence?action=detect       — column detection (AI + fallback)
// POST /api/list-intelligence?action=draft-reconsent — AI re-consent email draft
// GET  /api/list-intelligence?action=list-exposure — per-list exposure for dashboard
//
// v1.8 changes from v1.7:
//   + Exposure calculation per regulator (ICO/ASA/CMA) on every upload
//   + Certificate lifecycle: ExpiresAt, Status (Current/Review Required/Expired)
//   + list-exposure action for dashboard aggregation
//   + Exposure comparison between uploads (£ delta + summary sentence)
//   + snapshotList stores exposure data
//   + buildListComparison includes exposure delta
//
// v1.7 preserved: draft-reconsent, AI column mapper, narrative, per-list fixes
// ─────────────────────────────────────────────────────────────

import { claudeFetch } from './_claude.js';
import { setCors } from './_cors.js';
import crypto from 'crypto';
import { atFetch } from './_airtable.js';
import { requireAuth, internalHeaders, CORS_HEADERS } from './_auth.js';
import { checkLimit } from './_limits.js';
import { smartDetect, smartValidate } from './_smart-import.js';
import { validateListUpload, normaliseListRow } from './_normalise.js';
import { buildListInsights, emailKey, DEFAULT_CONSENT_MONTHS, isCompanyAddress } from './_list-insights.js';
import { buildLibrary } from './_cases.js';
import { lapsedBetween } from './_memory.js';
import { buildExposureForFix, refineExposure, clusterExposure, profileContext, normaliseSector, BAND_LABELS, ICO_LEGAL_MAX, NOT_LEGAL_ADVICE } from './_exposure.js';


const APP_URL = 'https://sendwize-backend.vercel.app';
const BASE_ID = process.env.BASE_ID;
const AT_TOKEN = process.env.AIRTABLE_TOKEN;
const AT_BASE  = `https://api.airtable.com/v0/${BASE_ID}`;

const LEGACY_LIST_NAME = 'Main list';

const atH = () => ({
  Authorization:  `Bearer ${AT_TOKEN}`,
  'Content-Type': 'application/json',
});

function slugify(name) {
  return String(name || LEGACY_LIST_NAME)
    .toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'main-list';
}

function normaliseListName(raw) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return clean || LEGACY_LIST_NAME;
}

function listNameFormulaFragment(listName) {
  const target = String(listName).replace(/'/g, "\\'");
  if (listName === LEGACY_LIST_NAME) {
    return `OR({ListName}='${target}',{ListName}='')`;
  }
  return `{ListName}='${target}'`;
}

async function atGet(table, formula, sort = '', max = 100) {
  let url = `${AT_BASE}/${encodeURIComponent(table)}?maxRecords=${max}`;
  if (formula) url += `&filterByFormula=${encodeURIComponent(formula)}`;
  if (sort)    url += `&${sort}`;
  const r = await atFetch(url, { headers: atH() });
  if (!r.ok) throw new Error(`AT GET ${table}: ${r.status}`);
  return (await r.json()).records || [];
}

async function atCreate(table, fields) {
  const clean = Object.fromEntries(
    Object.entries(fields).filter(([, v]) => v !== null && v !== undefined)
  );
  const r = await atFetch(`${AT_BASE}/${encodeURIComponent(table)}`, {
    method: 'POST', headers: atH(),
    body: JSON.stringify({ records: [{ fields: clean }] }),
  });
  if (!r.ok) throw new Error(`AT POST ${table}: ${r.status} — ${await r.text()}`);
  return (await r.json()).records?.[0];
}

async function atPatch(table, id, fields) {
  const clean = Object.fromEntries(
    Object.entries(fields).filter(([, v]) => v !== null && v !== undefined)
  );
  const r = await atFetch(`${AT_BASE}/${encodeURIComponent(table)}/${id}`, {
    method: 'PATCH', headers: atH(),
    body: JSON.stringify({ fields: clean }),
  });
  if (!r.ok) throw new Error(`AT PATCH ${table}: ${r.status}`);
  return await r.json();
}

function hashEmail(email) {
  return crypto.createHash('sha256').update((email || '').toLowerCase().trim()).digest('hex');
}

// ─────────────────────────────────────────────────────────────
// EXPOSURE CONSTANTS — ASA and CMA labels only.
// ICO £ figures come from the shared engine in _exposure.js (v2.1)
// ─────────────────────────────────────────────────────────────

const EXPOSURE_ANCHORS = {
  asa: {
    roleBasedPerContact: 0.05,
    disposablePerContact: 0.02,
    label: 'ASA (CAP Code)',
    basis: 'Reputational exposure — ASA publishes rulings naming the brand',
  },
  cma: {
    dataQualityPerContact: 0.10,
    label: 'CMA (DMCCA 2024)',
    basis: 'Anchored to DMCCA 2024 enforcement range (£300k–10% turnover)',
  },
};

const DEFAULT_REVENUE_PER_CONTACT = 0.50;
const DEFAULT_RECONSENT_SUCCESS_RATE = 0.30;
const CERT_EXPIRY_DAYS = 90;

// ─────────────────────────────────────────────────────────────
// AI COLUMN MAPPER — v1.6 (unchanged)
// ─────────────────────────────────────────────────────────────

const AI_MAP_LIST_SYSTEM = `You are a CSV column classifier for a contact list analysis tool.

You will receive column headers and sample values from a contact list CSV export (typically from Klaviyo, Mailchimp, Dotdigital, HubSpot, or a CRM). Your job is to map each column to exactly one target field, or "ignore" if it doesn't fit any target.

TARGET FIELDS (use these exact strings):
- email              — email address
- date_added         — when the contact was added, joined, signed up, subscribed, or created
- optin_time         — the exact time the person opted in (e.g. Mailchimp OPTIN_TIME, consent timestamp)
- optin_ip           — IP address recorded at opt-in
- confirm_time       — when a double opt-in was confirmed (e.g. Mailchimp CONFIRM_TIME)
- last_engagement    — last activity date: last open, last active, last visit
- last_click         — last click date
- last_purchase      — last purchase or order date
- engagement_type    — type of engagement: purchase, click, open, visit
- engagement_score   — an engagement rating such as Mailchimp MEMBER_RATING (1-5)
- segment            — list name, segment, group, tag, audience
- source             — where or how they signed up: source, signup form, lead source, original source, UTM source
- status             — subscription status: subscribed, unsubscribed, cleaned, bounced, pending
- marketing_consent  — whether they consented to marketing: yes/no, SUBSCRIBED / NEVER_SUBSCRIBED, "Accepts Email Marketing"
- unsubscribed_flag  — a yes/no or true/false column saying the person unsubscribed or is blacklisted
- unsub_time         — when they unsubscribed (e.g. Mailchimp UNSUB_TIME)
- consent_basis      — the legal basis: consent, double opt-in, soft opt-in, legitimate interest, purchased, partner
- order_value        — order value, spend, total spent, customer lifetime value (monetary)
- order_count        — number of orders or purchases (integer)
- engagement_count   — number of opens, clicks or sessions (integer count)
- ignore             — names, IDs, phone numbers, addresses, or anything else

CRITICAL RULES:
1. Email columns contain @ signs. Map the first one found, ignore duplicates.
2. Date columns contain values like 2023-01-15, 15/01/2023, Jan 15 2023. Distinguish:
   - "created", "joined", "signed_up", "subscribed", "added" → date_added
   - "last_open", "last_click", "last_active", "last_engagement" → last_engagement
   - "last_purchase", "last_order", "last_buy" → last_purchase
   - "last_click" → last_click; "optin_time", "consent date" → optin_time; "confirm_time" → confirm_time; "unsub_time" → unsub_time
   - If ambiguous and only one date column exists, prefer date_added.
3. Status columns have values like "subscribed", "active", "bounced", "unsubscribed".
4. Monetary columns (£, $, values like 65.00, 120.50) → order_value.
5. Integer count columns (opens: 12, clicks: 5) → engagement_count; order or purchase counts → order_count.
5b. Yes/no consent columns ("Accepts Email Marketing", "Email Marketing Consent") → marketing_consent; yes/no unsubscribe columns → unsubscribed_flag.
6. Each target can only be assigned once.
7. Names, phone numbers, addresses, company names → ignore.

Respond with ONLY a JSON object, no markdown, no explanation:
{
  "columns": [
    { "header": "email_address", "target": "email", "confidence": "high" },
    { "header": "created_at", "target": "date_added", "confidence": "high" }
  ]
}

confidence: "high" if obvious, "medium" if reasonable guess, "low" if uncertain.`;

async function aiMapListColumns(headers, sampleRows) {
  const sample = headers.map(h => {
    const vals = sampleRows.slice(0, 5).map(r => r[h]).filter(v => v !== null && v !== undefined && v !== '').slice(0, 3);
    return { header: h, samples: vals };
  });
  try {
    const res = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ max_tokens: 1000, system: AI_MAP_LIST_SYSTEM, messages: [{ role: 'user', content: `Map these CSV columns:\n${JSON.stringify(sample)}` }] }),
    });
    if (!res.ok) { console.error('AI list column mapper HTTP error:', res.status); return null; }
    const msg = await res.json();
    const raw = msg.content?.[0]?.text || '';
    const cleaned = raw.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    return JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);
  } catch (e) { console.error('AI list column mapper failed (falling back to deterministic):', e.message); return null; }
}

// ─────────────────────────────────────────────────────────────
// COLUMN AUTO-DETECTION (deterministic fallback) — unchanged
// ─────────────────────────────────────────────────────────────
function detectListColumns(headers, rows) {
  const sample = rows.slice(0, 30);
  const mapping = {};
  const dateRe  = /^\d{4}-\d{2}-\d{2}|^\d{2}\/\d{2}\/\d{4}|^\d{1,2}\/\d{1,2}\/\d{2,4}/;
  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  for (const h of headers) {
    const vals = sample.map(r => String(r[h] || '').trim()).filter(Boolean);
    const lc   = h.toLowerCase();
    if (vals.filter(v => emailRe.test(v)).length / Math.max(vals.length, 1) > 0.7) { mapping[h] = 'email'; continue; }
    if (vals.filter(v => dateRe.test(v)).length / Math.max(vals.length, 1) > 0.7) {
      if (lc.includes('join') || lc.includes('sign') || lc.includes('add') || lc.includes('creat') || lc.includes('subscri')) { mapping[h] = 'date_added'; }
      else if (lc.includes('engag') || lc.includes('open') || lc.includes('click') || lc.includes('activ') || lc.includes('last')) { mapping[h] = 'last_engagement'; }
      else if (lc.includes('purchas') || lc.includes('order') || lc.includes('buy')) { mapping[h] = 'last_purchase'; }
      else { mapping[h] = 'date_added'; }
      continue;
    }
    if (lc.includes('source') || lc.includes('signup form') || lc.includes('sign up form')) { mapping[h] = 'source'; continue; }
    if (lc.includes('consent basis') || lc.includes('legal basis') || lc.includes('lawful basis')) { mapping[h] = 'consent_basis'; continue; }
    if (lc.includes('accepts') || lc.includes('marketing consent')) { mapping[h] = 'marketing_consent'; continue; }
    if (lc.includes('engag') || lc.includes('type') || lc.includes('action') || lc.includes('event')) { mapping[h] = 'engagement_type'; continue; }
    if (lc.includes('segment') || lc.includes('list') || lc.includes('group') || lc.includes('tag')) { mapping[h] = 'segment'; continue; }
    if (lc.includes('status') || lc.includes('state') || lc.includes('subscri')) { mapping[h] = 'status'; continue; }
    if (lc.includes('name') || lc.includes('first') || lc.includes('last')) { mapping[h] = 'ignore'; continue; }
    const nums = vals.map(v => parseFloat(v)).filter(n => !isNaN(n));
    if (nums.length / Math.max(vals.length, 1) > 0.8) {
      if (lc.includes('order') || lc.includes('purchas') || lc.includes('value') || lc.includes('spend') || lc.includes('ltv')) { mapping[h] = 'order_value'; continue; }
      if (lc.includes('count') || lc.includes('num') || lc.includes('open') || lc.includes('click')) { mapping[h] = 'engagement_count'; continue; }
    }
    mapping[h] = 'ignore';
  }
  return mapping;
}

function normaliseDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const uk = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (uk) return `${uk[3]}-${uk[2]}-${uk[1]}`;
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (us) { const yr = us[3].length === 2 ? '20' + us[3] : us[3]; return `${yr}-${String(us[1]).padStart(2,'0')}-${String(us[2]).padStart(2,'0')}`; }
  return null;
}

const DISPOSABLE_DOMAINS = new Set(['mailinator.com','guerrillamail.com','10minutemail.com','throwam.com','yopmail.com','tempmail.com','fakeinbox.com','trashmail.com','sharklasers.com','guerrillamailblock.com','grr.la','guerrillamail.info','spam4.me','tempr.email','dispostable.com','mailnull.com']);
const ROLE_PREFIXES = new Set(['admin','info','support','help','contact','sales','marketing','noreply','no-reply','postmaster','webmaster','abuse','hello','office','team','billing','accounts','enquiries','enquiry','mail','email']);
const SPAM_TRAP_INDICATORS = ['spam','trap','test','fake','invalid','bounce'];
const TYPO_DOMAINS = {'gmai.com':'gmail.com','gmial.com':'gmail.com','gamil.com':'gmail.com','hotmial.com':'hotmail.com','hotmai.com':'hotmail.com','yahooo.com':'yahoo.com','yaho.com':'yahoo.com','outlok.com':'outlook.com','outloo.com':'outlook.com','livee.com':'live.com','iclod.com':'icloud.com'};
// v2.1: a contact's value is a year of email revenue, not one send. The
// benchmark gives the value of one campaign to one contact; a list that
// sends one campaign a month earns twelve of those a year. One campaign a
// month is deliberately conservative (most ecommerce lists send weekly).
const CAMPAIGNS_PER_YEAR = 12;
const SECTOR_BENCHMARKS = { ecommerce:{conversionRate:0.025,avgOrderMultiplier:1.0}, finance:{conversionRate:0.008,avgOrderMultiplier:4.0}, healthcare:{conversionRate:0.012,avgOrderMultiplier:2.5}, agency:{conversionRate:0.015,avgOrderMultiplier:3.0}, other:{conversionRate:0.018,avgOrderMultiplier:1.2} };

// ─────────────────────────────────────────────────────────────
// DIMENSIONS 1–4 + LIST ANALYSIS — unchanged from v1.6
// ─────────────────────────────────────────────────────────────
// v2.0: consent clock. Consent runs from the latest sign-up or sign of
// interest (open, click, purchase) for the period the member chooses
// (default 24 months). The ICO sets no fixed period, so this is the
// member's own policy applied consistently, not an invented decay curve.
// Strength is the share of the period left; 0 means it has run out.
const DEFAULT_VALIDITY_DAYS = Math.round(DEFAULT_CONSENT_MONTHS * 30.44);
const CONSENT_THRESHOLD = 1;

function dimension1_consent(contact, validityDays = DEFAULT_VALIDITY_DAYS) {
  const consentDecayRate0 = parseFloat((100 * 30 / validityDays).toFixed(2));
  // v2.2: a company address is a corporate subscriber; PECR consent rules don't
  // cover it, so it never falls below the consent threshold (_list-insights v1.2)
  if (isCompanyAddress(contact.email)) return { consentStrength: 60, consentDecayRate: consentDecayRate0, daysToThreshold: null };
  const t = d => { const x = d ? new Date(d).getTime() : NaN; return isNaN(x) ? 0 : x; };
  const signup = t(contact.optinTime) || t(contact.confirmTime) || t(contact.dateAdded);
  const anchor = Math.max(signup, t(contact.lastEngagement), t(contact.lastClick), t(contact.lastPurchase));
  const consentDecayRate = parseFloat((100 * 30 / validityDays).toFixed(2));
  // No dates at all: unknown, not expired. Flagged separately as "no sign-up record".
  if (!anchor) return { consentStrength: 60, consentDecayRate, daysToThreshold: null };
  const daysLeft = (anchor + validityDays * 86400000 - Date.now()) / 86400000;
  if (daysLeft <= 0) return { consentStrength: 0, consentDecayRate, daysToThreshold: null };
  return { consentStrength: Math.max(1, Math.min(100, Math.round(100 * daysLeft / validityDays))), consentDecayRate, daysToThreshold: Math.round(daysLeft) };
}

function dimension2_deliverability(contact, domainCounts, totalContacts) {
  const email = (contact.email || '').toLowerCase().trim(); const parts = email.split('@');
  if (parts.length !== 2) return { deliverabilityScore: 0, primaryRisk: 'invalid_format' };
  const local = parts[0]; const domain = parts[1]; let score = 100; let primaryRisk = null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { deliverabilityScore: 0, primaryRisk: 'invalid_format' };
  if (DISPOSABLE_DOMAINS.has(domain)) return { deliverabilityScore: 10, primaryRisk: 'disposable_domain' };
  if (SPAM_TRAP_INDICATORS.some(t => local.includes(t))) { score -= 50; primaryRisk = primaryRisk || 'spam_trap_indicator'; }
  if (TYPO_DOMAINS[domain]) { score -= 40; primaryRisk = primaryRisk || 'typo_domain'; }
  const localPrefix = local.split('+')[0].split('.')[0];
  if (ROLE_PREFIXES.has(localPrefix)) { score -= 25; primaryRisk = primaryRisk || 'role_based'; }
  if (/\d{1,4}$/.test(local) && parseInt(local.match(/\d+$/)[0]) < 100) { score -= 10; primaryRisk = primaryRisk || 'sequential_pattern'; }
  const domainPct = (domainCounts[domain] || 0) / Math.max(totalContacts, 1);
  if (domainPct > 0.4) { score -= 20; primaryRisk = primaryRisk || 'domain_concentration'; } else if (domainPct > 0.25) score -= 10;
  if (contact.lastEngagement) { const daysOld = (new Date() - new Date(contact.dateAdded || new Date())) / 86400000; const daysSinceEng = (new Date() - new Date(contact.lastEngagement)) / 86400000; const engRatio = daysOld > 0 ? Math.min(1, 1 - daysSinceEng / daysOld) : 0.5; if (engRatio > 0.7) score += 10; else if (engRatio < 0.2) score -= 15; } else score -= 10;
  return { deliverabilityScore: Math.max(0, Math.min(100, Math.round(score))), primaryRisk: primaryRisk || 'none' };
}

function dimension3_commercial(contact, sector, aov) {
  const benchmark = SECTOR_BENCHMARKS[sector] || SECTOR_BENCHMARKS.other;
  // v1.9: Use actual per-contact order value when available, fall back to user-provided AOV
  const contactAov = (contact.orderValue && contact.orderValue > 0) ? contact.orderValue : (aov || 50);
  const baseValue = benchmark.conversionRate * contactAov * benchmark.avgOrderMultiplier;
  let engMultiplier = 0.5;
  if (contact.lastEngagement) {
    const daysSinceEng = (new Date() - new Date(contact.lastEngagement)) / 86400000;
    const engType = (contact.engagementType || '').toLowerCase();
    if (engType.includes('purchas') || engType.includes('order')) engMultiplier = daysSinceEng < 90 ? 2.5 : daysSinceEng < 180 ? 1.8 : 1.2;
    else if (engType.includes('click')) engMultiplier = daysSinceEng < 90 ? 1.5 : daysSinceEng < 180 ? 1.1 : 0.8;
    else if (engType.includes('open')) engMultiplier = daysSinceEng < 90 ? 1.1 : daysSinceEng < 180 ? 0.9 : 0.6;
    else engMultiplier = daysSinceEng < 90 ? 0.9 : daysSinceEng < 365 ? 0.7 : 0.4;
  }
  const commercialValue = parseFloat((baseValue * engMultiplier * CAMPAIGNS_PER_YEAR).toFixed(2));
  const decayedMultiplier = engMultiplier * 0.85;
  const interventionValue = parseFloat((baseValue * (engMultiplier - decayedMultiplier) * CAMPAIGNS_PER_YEAR).toFixed(2));
  const direction = engMultiplier > 1.0 ? 'growing' : engMultiplier > 0.7 ? 'stable' : 'declining';
  return { commercialValue, interventionValue, direction };
}

function dimension4_risk(consentResult) {
  const { consentStrength, consentDecayRate, daysToThreshold } = consentResult;
  const thresholdProximity = Math.max(0, 1 - (consentStrength - CONSENT_THRESHOLD) / 80);
  const riskAcceleration = parseFloat((consentDecayRate * (1 + thresholdProximity)).toFixed(3));
  return { riskAcceleration, daysToThreshold };
}

function prioritisationScore(consent, commercial, risk, deliverability, maxCommercial) {
  const cScore = consent.consentStrength / 100;
  const comScore = maxCommercial > 0 ? commercial.commercialValue / maxCommercial : 0;
  const rScore = risk.daysToThreshold !== null ? Math.min(1, risk.daysToThreshold / 365) : 1;
  const dScore = deliverability.deliverabilityScore / 100;
  return parseFloat((cScore * 0.35 + comScore * 0.30 + rScore * 0.25 + dScore * 0.10).toFixed(4));
}

function analyseList(contacts, sector, aov, validityDays = DEFAULT_VALIDITY_DAYS) {
  const domainCounts = {}; const emails = new Set(); let duplicates = 0;
  for (const c of contacts) { const email = (c.email || '').toLowerCase().trim(); if (emails.has(email)) { duplicates++; continue; } emails.add(email); const domain = email.split('@')[1] || ''; domainCounts[domain] = (domainCounts[domain] || 0) + 1; }
  const seen = new Set(); const unique = contacts.filter(c => { const email = (c.email || '').toLowerCase().trim(); if (seen.has(email)) return false; seen.add(email); return true; });
  const analysed = unique.map(c => { const d1 = dimension1_consent(c, validityDays); const d2 = dimension2_deliverability(c, domainCounts, unique.length); const d3 = dimension3_commercial(c, sector, aov); const d4 = dimension4_risk(d1); return { ...c, ...d1, ...d2, ...d3, ...d4 }; });
  const maxCommercial = Math.max(...analysed.map(c => c.commercialValue), 1);
  const scored = analysed.map(c => ({ ...c, priorityScore: prioritisationScore({ consentStrength: c.consentStrength }, { commercialValue: c.commercialValue }, { daysToThreshold: c.daysToThreshold }, { deliverabilityScore: c.deliverabilityScore }, maxCommercial) }));
  const active = scored.filter(c => c.consentStrength >= 60 && c.deliverabilityScore >= 60);
  const recoverable = scored.filter(c => c.consentStrength >= CONSENT_THRESHOLD && c.consentStrength < 60 && c.deliverabilityScore >= 40);
  const atRisk = scored.filter(c => c.consentStrength >= CONSENT_THRESHOLD && c.deliverabilityScore < 40);
  const liability = scored.filter(c => c.consentStrength < CONSENT_THRESHOLD);
  const assetValue = parseFloat([...active, ...recoverable].reduce((s, c) => s + c.commercialValue, 0).toFixed(2));
  const aboveThreshold = scored.filter(c => c.daysToThreshold !== null);
  const expiring30 = aboveThreshold.filter(c => c.daysToThreshold <= 30).length;
  const expiring60 = aboveThreshold.filter(c => c.daysToThreshold > 30 && c.daysToThreshold <= 60).length;
  const expiring90 = aboveThreshold.filter(c => c.daysToThreshold > 60 && c.daysToThreshold <= 90).length;
  const valueExpiring90 = parseFloat(aboveThreshold.filter(c => c.daysToThreshold <= 90).reduce((s, c) => s + c.commercialValue, 0).toFixed(2));
  const liabilityPct = unique.length > 0 ? liability.length / unique.length : 0;
  let icoStatus = 'Good standing';
  if (liabilityPct > 0.3) icoStatus = 'High risk \u2014 significant portion below consent threshold';
  else if (liabilityPct > 0.1) icoStatus = 'Review recommended \u2014 contacts approaching threshold';
  const roleBasedCount = scored.filter(c => c.primaryRisk === 'role_based').length;
  const disposableCount = scored.filter(c => c.primaryRisk === 'disposable_domain').length;
  const domainConc = Object.values(domainCounts).some(n => n / unique.length > 0.4);
  const asaSignals = [];
  if (roleBasedCount > 0) asaSignals.push(`${roleBasedCount} role-based address${roleBasedCount !== 1 ? 'es' : ''} (e.g. info@, admin@) — promotional email to these may not reach a named individual.`);
  if (disposableCount > 0) asaSignals.push(`${disposableCount} disposable domain${disposableCount !== 1 ? 's' : ''} — unlikely to reach a real individual.`);
  if (liabilityPct > 0.1) asaSignals.push(`${liability.length} contacts (${Math.round(liabilityPct * 100)}%) below consent threshold.`);
  const asaNote = asaSignals.length ? 'ASA signals: ' + asaSignals.join(' ') : null;
  const cmaSignals = [];
  if (liabilityPct > 0.15) cmaSignals.push(`${liability.length} contacts below consent threshold.`);
  if (domainConc) cmaSignals.push('Domain concentration detected — over 40% from one domain.');
  const spamCount = scored.filter(c => c.primaryRisk === 'spam_trap_indicator').length;
  if (spamCount > 0) cmaSignals.push(`${spamCount} spam trap indicator${spamCount !== 1 ? 's' : ''}.`);
  const cmaNote = cmaSignals.length ? 'CMA signals: ' + cmaSignals.join(' ') : null;
  const invalidFormat = scored.filter(c => c.primaryRisk === 'invalid_format').length;
  const roleBased = scored.filter(c => c.primaryRisk === 'role_based').length;
  const typos = scored.filter(c => c.primaryRisk === 'typo_domain').length;
  const spamTraps = scored.filter(c => c.primaryRisk === 'spam_trap_indicator').length;
  const concentrated = Object.values(domainCounts).filter(n => n / unique.length > 0.4).length > 0;
  const dataQualityFlags = [];
  if (invalidFormat > 0) dataQualityFlags.push(`${invalidFormat} invalid email format${invalidFormat !== 1 ? 's' : ''}`);
  if (disposableCount > 0) dataQualityFlags.push(`${disposableCount} disposable domain${disposableCount !== 1 ? 's' : ''}`);
  if (roleBased > 0) dataQualityFlags.push(`${roleBased} role-based address${roleBased !== 1 ? 'es' : ''}`);
  if (typos > 0) dataQualityFlags.push(`${typos} likely typo domain${typos !== 1 ? 's' : ''}`);
  if (spamTraps > 0) dataQualityFlags.push(`${spamTraps} spam trap indicator${spamTraps !== 1 ? 's' : ''}`);
  if (duplicates > 0) dataQualityFlags.push(`${duplicates} duplicate${duplicates !== 1 ? 's' : ''} removed`);
  if (concentrated) dataQualityFlags.push('Domain concentration risk \u2014 over 40% from one domain');
  return { totalContacts: unique.length, duplicatesRemoved: duplicates, activeCount: active.length, recoverableCount: recoverable.length, atRiskCount: atRisk.length, liabilityCount: liability.length, liabilityPct: parseFloat(liabilityPct.toFixed(4)), assetValue, icoStatus, asaNote, cmaNote, dataQualityFlags, expiring30, expiring60, expiring90, valueExpiring90, scored, active, recoverable, atRisk, liability, activeIndices: active.map(c => c.originalIndex), recoverableIndices: recoverable.map(c => c.originalIndex), atRiskIndices: atRisk.map(c => c.originalIndex), liabilityIndices: liability.map(c => c.originalIndex) };
}

function generateOpportunities(analysis) {
  const opps = []; const { recoverable, active, scored } = analysis;
  if (recoverable.length > 0) { const totalValue = recoverable.reduce((s, c) => s + c.commercialValue, 0); opps.push({ type: 'Re-engagement campaign', description: `${recoverable.length.toLocaleString()} contacts have declining consent but are still above the ICO threshold. Between them they are worth about £${Math.round(totalValue).toLocaleString('en-GB')} a year in email revenue, which is lost if their consent runs out.`, estimatedValue: parseFloat(totalValue.toFixed(2)), currentValue: parseFloat(totalValue.toFixed(2)), decayRate: 2.5, recommendedAction: 'Send a preference-update or re-consent email to this segment within the next 30 days.', templateAvailable: false }); }
  if (analysis.liabilityCount > 0) { opps.push({ type: 'Suppression \u2014 liability contacts', description: `${analysis.liabilityCount.toLocaleString()} contacts below consent threshold. Suppress immediately.`, estimatedValue: 0, currentValue: 0, decayRate: 0, recommendedAction: 'Add these contacts to your suppression registry. Do not send marketing until re-consent is obtained.', templateAvailable: false }); }
  const approachingRisk = active.filter(c => c.daysToThreshold !== null && c.daysToThreshold < 90);
  if (approachingRisk.length > 0) { const totalValue = approachingRisk.reduce((s, c) => s + c.commercialValue, 0); opps.push({ type: 'Priority send window', description: `${approachingRisk.length.toLocaleString()} high-value contacts with < 90 days before consent drops.`, estimatedValue: parseFloat(totalValue.toFixed(2)), currentValue: parseFloat(totalValue.toFixed(2)), decayRate: 3.0, recommendedAction: 'Run a promotional campaign to this segment within 30 days.', templateAvailable: false }); }
  const poorDeliverability = scored.filter(c => c.deliverabilityScore < 40 && c.consentStrength >= CONSENT_THRESHOLD);
  if (poorDeliverability.length > 10) { opps.push({ type: 'Deliverability clean', description: `${poorDeliverability.length.toLocaleString()} contacts with poor deliverability signals.`, estimatedValue: 0, currentValue: 0, decayRate: 0, recommendedAction: 'Remove or quarantine these addresses before your next send.', templateAvailable: false }); }
  return opps;
}

// ─────────────────────────────────────────────────────────────
// EXPOSURE CALCULATION — v1.8
// ─────────────────────────────────────────────────────────────

// v2.1: priced with the shared case-based engine (_exposure.js), the same
// way the dashboard prices the fixes this list raises. Each finding gets the
// published-case range for its issue type, scaled by the member's turnover
// band and sector and positioned by their profile. Findings are clustered
// the way a regulator would investigate them. The old per-contact rate
// (£0.28 a contact) produced figures like £7 that no regulator would issue.
const LIST_EXPOSURE_ENGINE = 'cases-1';

const FINDING_LABELS = {
  consent_expired: 'Contacts past your consent period',
  suppression_breach: 'Unsubscribed contacts still active',
  consent_missing: 'Soft opt-in contacts with no sale on record',
  third_party_list: 'Bought, rented or partner data',
  invalid_consent_mechanism: 'Contacts from a sign-up form with issues',
};

// The ICO findings in this upload: the same ones emitted as fixes below
function listFindings(listName, analysis, insights, consentMonths) {
  const out = [];
  const add = (fixType, count, description) => { if (count > 0) out.push({ fixType, contactVolume: count, description }); };
  add('consent_expired', analysis.liabilityCount, `${analysis.liabilityCount} contacts in "${listName}" have had no sign-up or engagement within the ${consentMonths}-month consent period.`);
  if (insights) {
    add('suppression_breach', insights.leaks?.count || 0, `${insights.leaks?.count} contacts unsubscribed in an earlier upload but are active here.`);
    if (insights.softOptIn?.checked) add('consent_missing', insights.softOptIn.noPurchase || 0, `${insights.softOptIn.noPurchase} contacts held on soft opt-in have no sale or quote on record.`);
    add('third_party_list', insights.thirdParty || 0, `${insights.thirdParty} contacts came from bought, rented or partner data.`);
    const badForm = (insights.provenance?.sources || []).find(g => g.sweepFindings && g.sweepFindings.length);
    if (insights.provenance?.available && badForm) add('invalid_consent_mechanism', badForm.count || 0, `${badForm.count} contacts came from a sign-up form where Site Sweep found: ${badForm.sweepFindings[0].title}.`);
  }
  return out;
}

async function loadProfileContext(userId, uploadSector) {
  try {
    const rec = (await atGet('User_Profile', `{UserID}='${userId}'`, '', 1))[0];
    if (rec) return { ...profileContext(rec.fields || {}), hasProfile: true };
  } catch (e) { console.warn('User_Profile read skipped:', e.message); }
  return { revenueBand: 'under_1m', sector: normaliseSector(uploadSector || 'general'), inputs: {}, hasProfile: false };
}

function calculateListExposure(analysis, findings = [], profile = null) {
  const { activeCount, recoverableCount, atRiskCount, liabilityCount, asaNote, cmaNote, scored } = analysis;
  const ctx = profile || { revenueBand: 'under_1m', sector: 'general', inputs: {}, hasProfile: false };

  // ICO: each finding priced from comparable published cases, then clustered
  const priced = findings.map((f, i) => {
    const fix = { id: `li-${i}`, fixType: f.fixType, description: f.description, contactVolume: f.contactVolume, status: 'pending' };
    fix.exposure = refineExposure(buildExposureForFix(f.fixType, ctx.revenueBand, null, null, ctx.sector), fix, ctx.sector, null, ctx.inputs || {});
    return fix;
  });
  const cluster = clusterExposure(priced);
  const lead = [...priced].sort((a, b) => (b.exposure.realisticHigh || 0) - (a.exposure.realisticHigh || 0))[0];
  const icoExposure = {
    liabilityContacts: liabilityCount,
    atRiskContacts: atRiskCount,
    expiring30: analysis.expiring30, expiring60: analysis.expiring60, expiring90: analysis.expiring90,
    estimatedExposure: priced.length ? cluster.totalMostLikely : 0,
    low: priced.length ? cluster.totalLow : 0,
    high: priced.length ? cluster.totalHigh : 0,
    mostLikely: priced.length ? cluster.totalMostLikely : 0,
    confidence: cluster.confidence,
    findings: priced.map(f => ({ fixType: f.fixType, label: FINDING_LABELS[f.fixType] || f.fixType, contacts: f.contactVolume, low: f.exposure.realisticLow, high: f.exposure.realisticHigh, mostLikely: f.exposure.mostLikely })),
    closestCases: lead?.exposure?.closestCases || [],
    tighten: lead?.exposure?.tighten || [],
    legalMax: ICO_LEGAL_MAX,
    label: 'ICO (PECR)',
    basis: 'Comparable published ICO cases for the same issue, scaled by your turnover band and sector. The same method as your dashboard.',
  };

  // ASA
  const roleBasedCount = (scored || []).filter(c => c.primaryRisk === 'role_based').length;
  const disposableCount = (scored || []).filter(c => c.primaryRisk === 'disposable_domain').length;
  const asaExposure = {
    roleBasedContacts: roleBasedCount, disposableContacts: disposableCount,
    // Spec: ASA risk is reputational, never a £ figure
    estimatedExposure: 0, reputationalOnly: true, flaggedContacts: roleBasedCount + disposableCount,
    label: EXPOSURE_ANCHORS.asa.label, basis: EXPOSURE_ANCHORS.asa.basis, signals: asaNote || null,
  };

  // CMA
  const spamTrapCount = (scored || []).filter(c => c.primaryRisk === 'spam_trap_indicator').length;
  const typoCount = (scored || []).filter(c => c.primaryRisk === 'typo_domain').length;
  const cmaContactCount = spamTrapCount + typoCount;
  const cmaExposure = {
    affectedContacts: cmaContactCount,
    // Spec: CMA shown as statutory maximum only, never a per-contact £ figure
    estimatedExposure: 0, statutoryMaxOnly: true, flaggedContacts: cmaContactCount,
    label: EXPOSURE_ANCHORS.cma.label, basis: EXPOSURE_ANCHORS.cma.basis, signals: cmaNote || null,
  };

  const estimatedValue = analysis.assetValue != null ? analysis.assetValue : parseFloat(((activeCount + recoverableCount) * DEFAULT_REVENUE_PER_CONTACT).toFixed(2));
  // A year of the recoverable contacts' own value, times the share a re-consent email typically wins back
  const recoverableValue = parseFloat(((analysis.recoverable || []).reduce((t, c) => t + (c.commercialValue || 0), 0) * DEFAULT_RECONSENT_SUCCESS_RATE).toFixed(2));
  // ICO only: ASA and CMA never carry a £ figure, and are never added in
  const totalExposure = icoExposure.estimatedExposure;

  return {
    engine: LIST_EXPOSURE_ENGINE,
    totalExposure, totalLow: icoExposure.low, totalHigh: icoExposure.high,
    estimatedValue, recoverableValue, ico: icoExposure, asa: asaExposure, cma: cmaExposure,
    profile: { hasProfile: !!ctx.hasProfile, revenueBand: ctx.revenueBand, revenueBandLabel: BAND_LABELS[ctx.revenueBand] || null, sector: ctx.sector },
    methodology: NOT_LEGAL_ADVICE,
  };
}

// £ figures from the old per-contact method can't be compared with these
const sameExposureEngine = (a, b) => !!a && !!b && a.engine === LIST_EXPOSURE_ENGINE && b.engine === LIST_EXPOSURE_ENGINE;

function buildExposureComparison(currentExposure, previousExposure) {
  if (!sameExposureEngine(currentExposure, previousExposure)) return null;
  const totalDelta = parseFloat((currentExposure.totalExposure - (previousExposure.totalExposure || 0)).toFixed(2));
  const valueDelta = parseFloat((currentExposure.estimatedValue - (previousExposure.estimatedValue || 0)).toFixed(2));
  const direction = totalDelta > 5 ? 'increased' : totalDelta < -5 ? 'decreased' : 'stable';
  const parts = [];
  if (direction === 'increased') {
    parts.push(`Estimated exposure increased £${Math.abs(totalDelta).toFixed(0)}`);
    const newLiability = currentExposure.ico.liabilityContacts - (previousExposure.ico?.liabilityContacts || 0);
    if (newLiability > 0) parts.push(`${newLiability} additional contact${newLiability !== 1 ? 's' : ''} crossed the consent threshold`);
  } else if (direction === 'decreased') {
    parts.push(`Estimated exposure decreased £${Math.abs(totalDelta).toFixed(0)}`);
  } else {
    parts.push('Exposure broadly unchanged');
  }
  if (valueDelta < -10) parts.push(`Estimated commercial value decreased £${Math.abs(valueDelta).toFixed(0)}`);
  else if (valueDelta > 10) parts.push(`Estimated commercial value increased £${valueDelta.toFixed(0)}`);
  return { direction, totalDelta, valueDelta, summary: parts.join('. ') + '.' };
}

// ─────────────────────────────────────────────────────────────
// FIX EMISSION + SNAPSHOTS + COMPARISON + LISTS SUMMARY
// v1.8: snapshotList and buildListComparison updated
// ─────────────────────────────────────────────────────────────
function liabilitySourceId(listName) { return `li-liability:${slugify(listName)}`; }
function commercialLossSourceId(listName) { return `li-commercial:${slugify(listName)}`; }

async function findPendingLIFix(userId, fixType, sourceRecordId) {
  const formula = `AND({UserID}="${userId}",{FixType}="${fixType}",{Tool}="List Intelligence",{SourceRecordID}="${sourceRecordId}",{Status}="Pending")`;
  try { const records = await atGet('Compliance_Fixes', formula, '', 1); return records[0] || null; } catch (e) { console.error('findPendingLIFix error (non-fatal):', e); return null; }
}

async function markLIFixImproved(fixId, previousDescription, newStateSummary) {
  try { const hint = { previousState: previousDescription || '', newState: newStateSummary, detectedAt: new Date().toISOString(), source: 'list-intelligence' }; await atPatch('Compliance_Fixes', fixId, { ImprovedOnRerun: JSON.stringify(hint) }); } catch (e) { console.error('markLIFixImproved error (non-fatal):', e); }
}

async function refreshLIFix(fixId, description, exposureLow, exposureHigh) {
  try { const fields = { Description: description, ImprovedOnRerun: '' }; if (exposureLow != null) fields.ExposureLow = exposureLow; if (exposureHigh != null) fields.ExposureHigh = exposureHigh; await atPatch('Compliance_Fixes', fixId, fields); } catch (e) { console.error('refreshLIFix error (non-fatal):', e); }
}

async function emitLIFix(userId, listName, spec) {
  const existing = await findPendingLIFix(userId, spec.fixType, spec.sourceRecordId);
  if (!spec.presentNow) { if (existing) { await markLIFixImproved(existing.id, existing.fields?.Description || '', spec.resolvedSummary || `Finding resolved on rerun for "${listName}" (${new Date().toISOString().split('T')[0]}).`); } return; }
  if (existing) { await refreshLIFix(existing.id, spec.description, spec.exposureLow ?? null, spec.exposureHigh ?? null); return; }
  try { const broadFormula = `AND({UserID}="${userId}",{FixType}="${spec.fixType}",{Tool}="List Intelligence",{Status}="Pending",FIND("${slugify(listName)}",{SourceRecordID}))`; const others = await atGet('Compliance_Fixes', broadFormula, '', 3); if (others.length > 0) { console.warn(`[list-intelligence] SUSPECTED DEDUPE MISS for ${spec.fixType} list="${listName}"`); } } catch (e) { console.error('emitLIFix dedupe-miss check failed (non-fatal):', e); }
  try { const body = { userId, fixType: spec.fixType, description: spec.description, tool: 'List Intelligence', severity: spec.severity, sourceRecordId: spec.sourceRecordId }; if (spec.contactVolume != null) body.contactVolume = spec.contactVolume; if (spec.exposureLow != null) body.exposureLow = spec.exposureLow; if (spec.exposureHigh != null) body.exposureHigh = spec.exposureHigh; await fetch(`${APP_URL}/api/generate-fix`, { method: 'POST', headers: internalHeaders(), body: JSON.stringify(body) }); } catch (e) { console.error(`emitLIFix create ${spec.fixType} non-fatal:`, e); }
}

// v1.8: accepts optional exposure parameter
async function snapshotList(userId, listName, analysis, exposure) {
  await atCreate('List_Intelligence_Snapshots', {
    UserID: userId, ListName: listName,
    SnapshotDate: new Date().toISOString().slice(0, 10),
    SnapshotTimestamp: new Date().toISOString(),
    TotalContacts: analysis.totalContacts, ActiveCount: analysis.activeCount,
    RecoverableCount: analysis.recoverableCount, AtRiskCount: analysis.atRiskCount,
    LiabilityCount: analysis.liabilityCount, LiabilityPct: analysis.liabilityPct,
    AssetValue: analysis.assetValue,
    Expiring30: analysis.expiring30, Expiring60: analysis.expiring60, Expiring90: analysis.expiring90,
    EstimatedExposure: exposure?.totalExposure || null,
    ExposureJson: exposure ? JSON.stringify(exposure) : null,
  });
}

async function getListSnapshots(userId, listName, max = 12) {
  const formula = `AND({UserID}='${userId}',${listNameFormulaFragment(listName)})`;
  const records = await atGet('List_Intelligence_Snapshots', formula, 'sort[0][field]=SnapshotTimestamp&sort[0][direction]=desc', max);
  return records.map(r => ({
    date: r.fields.SnapshotDate, timestamp: r.fields.SnapshotTimestamp || r.fields.SnapshotDate,
    totalContacts: r.fields.TotalContacts || 0, activeCount: r.fields.ActiveCount || 0,
    recoverableCount: r.fields.RecoverableCount || 0, atRiskCount: r.fields.AtRiskCount || 0,
    liabilityCount: r.fields.LiabilityCount || 0, liabilityPct: r.fields.LiabilityPct != null ? r.fields.LiabilityPct : 0,
    assetValue: r.fields.AssetValue != null ? r.fields.AssetValue : 0,
    expiring30: r.fields.Expiring30 || 0, expiring60: r.fields.Expiring60 || 0, expiring90: r.fields.Expiring90 || 0,
    estimatedExposure: r.fields.EstimatedExposure || null,
    exposureEngine: (() => { try { return JSON.parse(r.fields.ExposureJson || 'null')?.engine || null; } catch { return null; } })(),
    _exposureJson: r.fields.ExposureJson || null,
  }));
}

function daysBetween(aIso, bIso) { if (!aIso || !bIso) return null; const a = new Date(aIso), b = new Date(bIso); if (isNaN(a) || isNaN(b)) return null; return Math.abs(Math.round((a - b) / 86400000)); }

// v1.8: includes exposureDelta and exposureSummary
function buildListComparison(cur, prev) {
  if (!prev) return null;
  const valueDelta = parseFloat((cur.assetValue - prev.assetValue).toFixed(2));
  const liabilityDelta = cur.liabilityCount - prev.liabilityCount;
  const activeDelta = cur.activeCount - prev.activeCount;
  const totalDelta = cur.totalContacts - prev.totalContacts;
  const expiring30Delta = cur.expiring30 - prev.expiring30;
  let direction = 'same';
  if (valueDelta > 0 || liabilityDelta < 0 || activeDelta > 0) direction = 'improved';
  if (liabilityDelta > 0 || valueDelta < 0) direction = liabilityDelta > Math.abs(activeDelta) ? 'worsened' : direction;
  if (valueDelta < 0 && liabilityDelta > 0) direction = 'worsened';

  const curExposure = cur.estimatedExposure || 0;
  const prevExposure = prev.estimatedExposure || 0;
  // Only compare £ when both checks were priced the same way
  const comparable = cur.exposureEngine === LIST_EXPOSURE_ENGINE && prev.exposureEngine === LIST_EXPOSURE_ENGINE;
  const exposureDelta = comparable ? parseFloat((curExposure - prevExposure).toFixed(2)) : null;

  const parts = [];
  if (liabilityDelta > 0) parts.push(`${liabilityDelta} more contact${liabilityDelta !== 1 ? 's' : ''} crossed the consent threshold`);
  if (liabilityDelta < 0) parts.push(`${Math.abs(liabilityDelta)} contact${Math.abs(liabilityDelta) !== 1 ? 's' : ''} moved back above the consent threshold`);
  if (exposureDelta > 5) parts.push(`Estimated exposure increased £${Math.round(Math.abs(exposureDelta)).toLocaleString('en-GB')}`);
  if (exposureDelta < -5) parts.push(`Estimated exposure decreased £${Math.round(Math.abs(exposureDelta)).toLocaleString('en-GB')}`);
  const exposureSummary = parts.length ? parts.join('. ') + '.' : null;

  return {
    direction, daysSincePrevious: daysBetween(new Date().toISOString(), prev.timestamp),
    valueDelta, liabilityDelta, activeDelta, totalDelta, expiring30Delta,
    exposureDelta, exposureSummary,
    previous: { assetValue: prev.assetValue, liabilityCount: prev.liabilityCount, activeCount: prev.activeCount, totalContacts: prev.totalContacts, expiring30: prev.expiring30, date: prev.date, estimatedExposure: comparable ? prevExposure : null }
  };
}

async function getListsSummary(userId) {
  const records = await atGet('List_Intelligence_Checks', `{UserID}='${userId}'`, 'sort[0][field]=CheckDate&sort[0][direction]=desc', 500);
  const byList = new Map();
  for (const r of records) { const rawName = r.fields.ListName; const listName = rawName && String(rawName).trim() ? String(rawName).trim() : LEGACY_LIST_NAME; if (byList.has(listName)) continue; byList.set(listName, r.fields); }
  const now = new Date().toISOString().slice(0, 10); const out = [];
  for (const [listName, f] of byList.entries()) { const days = daysBetween(now, f.CheckDate); const liability = f.LiabilityCount || 0; const stale = days != null && days >= 14; out.push({ listName, checkDate: f.CheckDate, daysSinceLastCheck: days, totalContacts: f.TotalContacts || 0, assetValue: f.AssetValue || 0, liabilityCount: liability, icoStatus: f.ICOStatus || 'Good standing', sector: f.Sector || null, estimatedExposure: f.EstimatedExposure || null, needsAttention: liability > 0 || stale, needsAttentionReasons: [...(liability > 0 ? [`${liability} contact${liability !== 1 ? 's' : ''} below consent threshold`] : []), ...(stale ? [`No check in ${days} days`] : [])] }); }
  out.sort((a, b) => { if (a.needsAttention !== b.needsAttention) return a.needsAttention ? -1 : 1; return (b.checkDate || '').localeCompare(a.checkDate || ''); });
  return out;
}

// ─────────────────────────────────────────────────────────────
// AI NARRATIVE — unchanged from v1.6
// ─────────────────────────────────────────────────────────────
const LIST_NARRATIVE_SYSTEM = `You are a UK email marketing analyst writing for marketing managers who don't think in compliance terms. You receive list valuation and compliance data and write ONE short paragraph (3-5 sentences) explaining what the numbers mean. Be specific, cite actual numbers, be actionable. Never say "compliant" or "in breach". Not legal advice.`;

async function generateListNarrative(listName, analysis, changes) {
  const context = { listName, totalContacts: analysis.totalContacts, activeCount: analysis.activeCount, recoverableCount: analysis.recoverableCount, atRiskCount: analysis.atRiskCount, liabilityCount: analysis.liabilityCount, assetValue: analysis.assetValue, icoStatus: analysis.icoStatus, expiring30: analysis.expiring30, expiring60: analysis.expiring60, expiring90: analysis.expiring90, valueExpiring90: analysis.valueExpiring90, dataQualityFlags: analysis.dataQualityFlags, changes: changes ? { direction: changes.direction, valueDelta: changes.valueDelta, liabilityDelta: changes.liabilityDelta, activeDelta: changes.activeDelta, daysSincePrevious: changes.daysSincePrevious } : null };
  try {
    const res = await claudeFetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, body: JSON.stringify({ max_tokens: 300, system: LIST_NARRATIVE_SYSTEM, messages: [{ role: 'user', content: `Explain this list's state:\n${JSON.stringify(context)}` }] }) });
    if (!res.ok) return null;
    const msg = await res.json(); return msg.content?.[0]?.text?.trim() || null;
  } catch (e) { console.error('List narrative failed (non-fatal):', e.message); return null; }
}

// ─────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────
// v2.0 — CONTEXT FOR THE REVEALS
// Opt-out register (List_Optouts): truncated email hashes of everyone
// who unsubscribed or complained in each list's latest upload, so a
// later upload of any list can spot people who opted out but are
// active again. One record per chunk; older chunks for the same list
// are replaced on each upload. Every call here is optional: if a
// table is missing the reveal says it couldn't check.
// ─────────────────────────────────────────────────────────────
const OPTOUT_TABLE = 'List_Optouts';
const OPTOUT_CHUNK = 7000; // 13 chars per key, well under Airtable's 100k long-text limit
const OPTOUT_MAX_RECORDS = 60;

async function loadOptouts(userId) {
  const keys = new Set(); const sources = new Map();
  try {
    const recs = await atGet(OPTOUT_TABLE, `{UserID}='${userId}'`, 'sort[0][field]=CheckDate&sort[0][direction]=desc', OPTOUT_MAX_RECORDS);
    for (const r of recs) {
      for (const k of String(r.fields.Hashes || '').split(',')) {
        if (k.length !== 12 || keys.has(k)) continue;
        keys.add(k); sources.set(k, r.fields.ListName || LEGACY_LIST_NAME);
      }
    }
    return { ok: true, keys, sources };
  } catch (e) { console.warn('List_Optouts read skipped:', e.message); return { ok: false, keys, sources }; }
}

async function saveOptouts(userId, listName, contacts) {
  const optedOut = contacts.filter(c => c.status === 'unsubscribed' || c.status === 'complained' || c.marketingConsent === 'opted_out' || c.unsubTime || c.unsubscribedFlag);
  try {
    const old = await atGet(OPTOUT_TABLE, `AND({UserID}='${userId}',${listNameFormulaFragment(listName)})`, '', 100);
    for (let i = 0; i < old.length; i += 10) {
      const qs = old.slice(i, i + 10).map(r => 'records[]=' + r.id).join('&');
      await atFetch(`${AT_BASE}/${OPTOUT_TABLE}?${qs}`, { method: 'DELETE', headers: atH() });
    }
    // Cumulative: an opt-out seen once stays on file even when a later export
    // of this list leaves that person out, so re-imports are always caught
    const keys = [...new Set([...old.flatMap(r => String(r.fields.Hashes || '').split(',').filter(k => k.length === 12)), ...optedOut.map(c => emailKey(c.email))])];
    const today = new Date().toISOString().split('T')[0];
    for (let i = 0; i < keys.length && i / OPTOUT_CHUNK < 20; i += OPTOUT_CHUNK) {
      const chunk = keys.slice(i, i + OPTOUT_CHUNK);
      await atCreate(OPTOUT_TABLE, { UserID: userId, ListName: listName, CheckDate: today, Count: chunk.length, Hashes: chunk.join(',') });
    }
    return keys.length;
  } catch (e) { console.warn('List_Optouts write skipped:', e.message); return null; }
}

// Sign-up form findings from the member's latest Site Sweep
async function loadSweepFindings(userId) {
  try {
    const recs = await atGet('Site_Sweeps', `{UserID}='${userId}'`, 'sort[0][field]=LastSweptAt&sort[0][direction]=desc', 3);
    for (const r of recs) {
      let sweep = null; try { sweep = JSON.parse(r.fields.SweepJson || 'null'); } catch {}
      const findings = sweep?.findings || [];
      if (!findings.length) continue;
      return findings.filter(f => f.category === 'capture' || /^capture_/.test(String(f.checkId || '')))
        .map(f => ({ fixType: f.checkId || 'capture', title: f.title || '', page: f.page || '', domain: r.fields.Domain || '' }));
    }
  } catch (e) { console.warn('Site_Sweeps read skipped:', e.message); }
  return [];
}

async function loadCaseLibrary() {
  try { return buildLibrary(await atGet('Sector_Intelligence_Feed', '', 'sort[0][field]=PublishedDate&sort[0][direction]=desc', 200)); }
  catch (e) { return buildLibrary([]); }
}

// Fixes for the new reveals, deduplicated per list like the others
async function emitInsightFixes(userId, listName, ins) {
  const slug = slugify(listName); const today = new Date().toISOString().split('T')[0];
  const resolved = what => `${what} resolved on rerun of "${listName}" (${today}).`;
  await emitLIFix(userId, listName, { fixType: 'suppression_breach', sourceRecordId: `li-leak:${slug}`, presentNow: ins.leaks.count > 0,
    description: `${ins.leaks.count.toLocaleString()} contacts on "${listName}" unsubscribed in an earlier upload but are active here. Suppress them unless they re-subscribed.`,
    severity: 'High', contactVolume: ins.leaks.count, resolvedSummary: resolved('Unsubscribe leak') });
  if (ins.softOptIn.checked) await emitLIFix(userId, listName, { fixType: 'consent_missing', sourceRecordId: `li-softoptin:${slug}`, presentNow: ins.softOptIn.noPurchase > 0,
    description: `${(ins.softOptIn.noPurchase || 0).toLocaleString()} contacts on "${listName}" are held on soft opt-in with no sale or quote on record. Soft opt-in only covers people who bought or asked about buying and were offered an opt-out then: check each one, or ask them to opt in.`,
    severity: 'Medium', contactVolume: ins.softOptIn.noPurchase, resolvedSummary: resolved('Soft opt-in gap') });
  await emitLIFix(userId, listName, { fixType: 'third_party_list', sourceRecordId: `li-thirdparty:${slug}`, presentNow: ins.thirdParty > 0,
    description: `${ins.thirdParty.toLocaleString()} contacts on "${listName}" came from bought, rented or partner data. Under PECR, people at personal addresses need consent that named your business.`,
    severity: 'High', contactVolume: ins.thirdParty, resolvedSummary: resolved('Third-party data') });
  const badForm = (ins.provenance.sources || []).find(g => g.sweepFindings && g.sweepFindings.length);
  if (ins.provenance.available) await emitLIFix(userId, listName, { fixType: 'invalid_consent_mechanism', sourceRecordId: `li-source:${slug}`, presentNow: !!badForm,
    description: badForm ? `${badForm.count.toLocaleString()} contacts on "${listName}" came from "${badForm.source}", where Site Sweep found: ${badForm.sweepFindings[0].title.toLowerCase()} (${badForm.sweepFindings[0].page}). Their consent may not be valid.` : '',
    severity: 'High', contactVolume: badForm?.count, resolvedSummary: resolved('Sign-up form issue') });
}

// Strip the per-row parts before saving to Airtable
function storableInsights(ins) { const { _rowFlags, _indices, ...rest } = ins; return rest; }

// MAIN HANDLER — v1.8
// ─────────────────────────────────────────────────────────────

// ── Performance layer: list composition, freshness, engagement gaps ──
function analyseDomainComposition(emails) {
  const FREE_DOMAINS=new Set(['gmail.com','googlemail.com','yahoo.com','yahoo.co.uk','hotmail.com','hotmail.co.uk','outlook.com','live.com','live.co.uk','msn.com','aol.com','aol.co.uk','icloud.com','me.com','mac.com','protonmail.com','proton.me','zoho.com','mail.com','gmx.com','gmx.co.uk','ymail.com','rocketmail.com']);
  const ISP_DOMAINS=new Set(['btinternet.com','bt.com','sky.com','virginmedia.com','virgin.net','talktalk.net','plusnet.com','zen.co.uk','ee.co.uk','o2.co.uk']);
  const EDU_PATTERNS=['.ac.uk','.edu','.edu.uk','.sch.uk'], GOV_PATTERNS=['.gov.uk','.gov','.nhs.uk','.nhs.net','.police.uk'];
  const counts={free:0,corporate:0,isp:0,educational:0,government:0,other:0},domainCounts={},total=emails.length;
  for(const email of emails){const domain=(email.split('@')[1]||'').toLowerCase().trim();if(!domain)continue;domainCounts[domain]=(domainCounts[domain]||0)+1;if(FREE_DOMAINS.has(domain))counts.free++;else if(ISP_DOMAINS.has(domain))counts.isp++;else if(EDU_PATTERNS.some(p=>domain.endsWith(p)))counts.educational++;else if(GOV_PATTERNS.some(p=>domain.endsWith(p)))counts.government++;else counts.corporate++;}
  const topDomains=Object.entries(domainCounts).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([domain,count])=>({domain,count,pct:Math.round(count/total*100)}));
  const composition={};for(const [cat,count] of Object.entries(counts))if(count>0)composition[cat]={count,pct:Math.round(count/total*100)};
  const corpPct=composition.corporate?.pct||0,freePct=composition.free?.pct||0;let insight='';if(corpPct>=60)insight='Strong corporate domain mix — suggests a B2B or professional audience with higher conversion potential.';else if(corpPct>=30)insight='Mixed audience — '+corpPct+'% corporate, '+freePct+'% free email. Typical for ecommerce with a B2B segment.';else if(freePct>=70)insight='Consumer-dominant list — '+freePct+'% free email providers. Typical for B2C ecommerce and newsletter audiences.';else insight='Varied domain mix across free, corporate, and ISP addresses.';
  return {composition,topDomains,insight,totalAnalysed:total};
}
function analyseListFreshness(contacts){
  const now=new Date(),buckets={under30:{label:'Last 30 days',count:0},under90:{label:'1-3 months',count:0},under180:{label:'3-6 months',count:0},under365:{label:'6-12 months',count:0},under730:{label:'1-2 years',count:0},over730:{label:'2+ years',count:0}};let total=0,totalDays=0,oldest=null,newest=null;
  for(const c of contacts){const d=c.dateAdded?new Date(c.dateAdded):null;if(!d||isNaN(d.getTime()))continue;const days=Math.floor((now-d)/86400000);total++;totalDays+=days;if(!oldest||d<oldest)oldest=d;if(!newest||d>newest)newest=d;if(days<=30)buckets.under30.count++;else if(days<=90)buckets.under90.count++;else if(days<=180)buckets.under180.count++;else if(days<=365)buckets.under365.count++;else if(days<=730)buckets.under730.count++;else buckets.over730.count++;}
  if(!total)return null;const avgAgeDays=Math.round(totalDays/total),distribution={};for(const [key,b] of Object.entries(buckets))if(b.count>0)distribution[key]={label:b.label,count:b.count,pct:Math.round(b.count/total*100)};const stale=(buckets.under730.count+buckets.over730.count)/total;let verdict,freshState;if(stale>=0.6){verdict='Your list is aging — '+Math.round(stale*100)+'% of contacts were added over a year ago. Consent strength decays with time.';freshState='stale';}else if(stale>=0.3){verdict='Mixed freshness — you have recent additions alongside older contacts. The older segment needs monitoring.';freshState='mixed';}else{verdict='Healthy list freshness — most contacts were added within the last year.';freshState='fresh';}
  return {distribution,avgAgeDays,oldest:oldest?.toISOString().slice(0,10),newest:newest?.toISOString().slice(0,10),verdict,freshState,totalAnalysed:total};
}
function analyseEngagementGaps(contacts){
  const now=new Date(),gaps=[];let neverEngaged=0,total=0;for(const c of contacts){const added=c.dateAdded?new Date(c.dateAdded):null,engaged=c.lastEngagement?new Date(c.lastEngagement):null;if(!added||isNaN(added.getTime()))continue;total++;if(!engaged||isNaN(engaged.getTime())){neverEngaged++;continue;}const gapDays=Math.floor((now-engaged)/86400000),ageDays=Math.floor((now-added)/86400000);gaps.push({gapDays,ageDays,ratio:ageDays>0?gapDays/ageDays:0});}
  if(!total)return null;const segments={gold:{label:'Gold — recent engagement',count:0,desc:'Added 6+ months ago, engaged in last 30 days'},active:{label:'Active — regular engagement',count:0,desc:'Engaged in last 90 days'},cooling:{label:'Cooling — engagement declining',count:0,desc:'Engaged 90-180 days ago'},dormant:{label:'Dormant — long gap',count:0,desc:'Last engagement over 180 days ago'},neverEngaged:{label:'Never engaged',count:neverEngaged,desc:'No engagement recorded since signup'}};
  for(const g of gaps){if(g.ageDays>=180&&g.gapDays<=30)segments.gold.count++;else if(g.gapDays<=90)segments.active.count++;else if(g.gapDays<=180)segments.cooling.count++;else segments.dormant.count++;}
  const result={};for(const [key,seg] of Object.entries(segments))if(seg.count>0)result[key]={label:seg.label,desc:seg.desc,count:seg.count,pct:Math.round(seg.count/total*100)};const goldPct=segments.gold.count/total,dormantPct=(segments.dormant.count+neverEngaged)/total;let insight;if(goldPct>=0.2)insight='Strong engagement — '+Math.round(goldPct*100)+'% of your list are long-term contacts who engaged recently. These are your most valuable contacts.';else if(dormantPct>=0.4)insight='Engagement gap risk — '+Math.round(dormantPct*100)+'% of your list is dormant or has never engaged. This segment dilutes your metrics and increases deliverability risk.';else insight='Mixed engagement patterns across your list. Focus re-engagement efforts on the cooling and dormant segments.';
  return {segments:result,neverEngagedPct:Math.round(neverEngaged/total*100),insight,totalAnalysed:total};
}

export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();

  // Identity: the verified member id replaces any userId sent by the browser
  const auth = await requireAuth(req, res);
  if (!auth) return;
  if (req.query?.action === 'upload' && !(await checkLimit(req, res, auth, 'list_upload'))) return;

  const { action, userId } = req.query;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  try {

    // ── DETECT — AI + fallback column detection ─────────────
    if (action === 'detect') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      const { headers, rows } = req.body;
      if (!headers || !Array.isArray(headers)) return res.status(400).json({ error: 'headers required' });

      const sampleRows = (rows || []).slice(0, 30);
      let mapping = null;
      let method = 'deterministic';
      let detection = null;

      // Try AI first
      if (process.env.ANTHROPIC_API_KEY) {
        try {
          const aiResult = await aiMapListColumns(headers, sampleRows);
          if (aiResult?.columns && Array.isArray(aiResult.columns)) {
            mapping = {};
            for (const col of aiResult.columns) {
              if (col.header && col.target) mapping[col.header] = col.target;
            }
            method = 'ai';

            // Validate AI result — fix count/rate confusion
            const validated = smartValidate(mapping, headers, sampleRows, 'list');
            mapping = validated.mapping;

            // Build detection-like structure from AI result
            const recognized = [];
            const ignored = [];
            for (const h of headers) {
              if (mapping[h] && mapping[h] !== '' && mapping[h] !== 'ignore') {
                recognized.push({ header: h, field: mapping[h], friendlyName: mapping[h].replace(/_/g, ' '), confidence: 'high' });
              } else {
                ignored.push(h);
                if (!(h in mapping)) mapping[h] = 'ignore';
              }
            }
            detection = {
              recognized, ignored, ambiguous: [], corrections: validated.corrections || [],
              summary: {
                recognizedCount: recognized.length,
                ignoredCount: ignored.length,
                canAnalyse: Object.values(mapping).includes('email'),
                hasEmail: Object.values(mapping).includes('email'),
                hasDate: Object.values(mapping).includes('date_added') || Object.values(mapping).includes('last_engagement'),
              },
            };
          }
        } catch (e) { /* AI failed — fall through to deterministic */ }
      }

      // Fallback: smart deterministic detection
      if (!mapping) {
        detection = smartDetect(headers, sampleRows, 'list');
        mapping = detection.mapping;
        method = 'deterministic';
      }

      return res.json({
        success: true,
        mapping,
        method,
        recognized: detection.recognized,
        ignored: detection.ignored,
        ambiguous: detection.ambiguous || [],
        corrections: detection.corrections || [],
        summary: detection.summary,
      });
    }

    // ── LISTS — summary of all named lists ──────────────────
    if (action === 'lists') {
      if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
      const lists = await getListsSummary(userId);
      return res.json({ success: true, lists });
    }

    // ── LOAD — load latest (or specific) list check ─────────
    if (action === 'load') {
      if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
      const listName = normaliseListName(req.query.listName || LEGACY_LIST_NAME);
      const formula  = `AND({UserID}='${userId}',${listNameFormulaFragment(listName)})`;
      const records  = await atGet('List_Intelligence_Checks', formula, 'sort[0][field]=CheckDate&sort[0][direction]=desc', 1);
      if (!records.length) return res.json({ success: true, found: false, listName });
      const r = records[0];
      let results = null;
      try { results = r.fields.Results ? JSON.parse(r.fields.Results) : null; } catch(e) {}
      // Memory: what has happened to this list since it was uploaded, from the stored consent timeline
      const mem = results?.insights?.memory;
      if (mem && r.fields.CheckDate) {
        const from = new Date(r.fields.CheckDate).getTime(), now = Date.now();
        results.insights.sinceUpload = { checkDate: r.fields.CheckDate, days: Math.floor((now - from) / 86400000), lapsed: lapsedBetween(mem, from, now + 86400000), next30: lapsedBetween(mem, now + 86400000, now + 31 * 86400000), marketable: mem.marketable };
      }
      const snapshots = await getListSnapshots(userId, listName, 12);
      const changes   = snapshots.length >= 2 ? buildListComparison(snapshots[0], snapshots[1]) : null;

      let exposure = null;
      try { exposure = r.fields.ExposureJson ? JSON.parse(r.fields.ExposureJson) : null; } catch(e) {}

      let certificateStatus = null;
      try {
        const certRecords = await atGet('List_Intelligence_Certificates', `AND({UserID}='${userId}',{ListName}='${listName.replace(/'/g, "\\'")}')`, 'sort[0][field]=IssuedDate&sort[0][direction]=desc', 1);
        if (certRecords.length) {
          const cert = certRecords[0].fields;
          const daysSinceIssue = Math.round((new Date() - new Date(cert.IssuedDate)) / 86400000);
          if (daysSinceIssue >= CERT_EXPIRY_DAYS) {
            certificateStatus = { status: 'Expired', reason: `Certificate issued ${daysSinceIssue} days ago. Upload a current list to reassess.`, daysSinceIssue, daysUntilExpiry: 0 };
          } else if (exposure?.engine === LIST_EXPOSURE_ENGINE && cert.ExposureAtIssue != null && !(cert.ExposureAtIssue > 0 && cert.ExposureAtIssue < 1000) && (exposure.totalExposure - cert.ExposureAtIssue) >= 1000) {
            // Figures under £1,000 at issue came from the old per-contact method, so they aren't compared
            certificateStatus = { status: 'Review Required', reason: `Estimated exposure increased £${Math.round(exposure.totalExposure - cert.ExposureAtIssue).toLocaleString('en-GB')} since certificate was issued.`, daysSinceIssue, daysUntilExpiry: CERT_EXPIRY_DAYS - daysSinceIssue };
          } else {
            certificateStatus = { status: 'Current', reason: null, daysSinceIssue, daysUntilExpiry: CERT_EXPIRY_DAYS - daysSinceIssue };
          }
          certificateStatus.certificateId = cert.CertificateID;
          certificateStatus.issuedDate = cert.IssuedDate;
        }
      } catch (e) { console.error('Cert status check non-fatal:', e); }

      return res.json({ success: true, found: true, listName, checkDate: r.fields.CheckDate, sector: r.fields.Sector || null, results, snapshots, changes, exposure, certificateStatus });
    }

    // ── CERTIFICATE — pre-send compliance clearance ─────────
    if (action === 'certificate') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      const { listName: rawListName, totalContacts, activeCount, liabilityCount, assetValue, icoStatus, sector, totalExposure } = req.body;
      const listName = normaliseListName(rawListName);
      const certId   = `CERT-${slugify(listName)}-${Date.now().toString(36).toUpperCase()}`;
      const now      = new Date().toISOString();

      await atCreate('List_Intelligence_Certificates', {
        UserID: userId, CertificateID: certId, ListName: listName, IssuedDate: now,
        TotalContacts: totalContacts || 0, ActiveCount: activeCount || 0,
        LiabilityCount: liabilityCount || 0, AssetValue: assetValue || 0,
        ICOStatus: icoStatus || 'Good standing', Sector: sector || null,
        ExpiresAt: new Date(Date.now() + CERT_EXPIRY_DAYS * 86400000).toISOString().slice(0, 10),
        Status: 'Current',
        ExposureAtIssue: totalExposure || 0,
      });

      return res.json({
        success: true, certificateId: certId, issuedDate: now, listName,
        message: 'Pre-send compliance clearance issued.',
        certificateStatus: { status: 'Current', daysUntilExpiry: CERT_EXPIRY_DAYS, daysSinceIssue: 0, reason: null },
      });
    }

    // ══════════════════════════════════════════════════════════
    // ── UPLOAD — v1.9: NORMALISATION LAYER ──────────────────
    // This is the ONLY section that changed from v1.8.
    // ══════════════════════════════════════════════════════════
    if (action === 'upload') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

      // v1.9: Validate — accepts both rows/contacts AND fieldMapping/columnMapping
      const validation = validateListUpload(req.body);
      if (!validation.valid) return res.status(validation.status).json({ error: validation.error });
      const { rows: uploadRows, mapping } = validation;
      const listName = normaliseListName(req.body.listName);
      const sector   = req.body.sector || 'other';
      const aov      = parseFloat(req.body.aov) || 50;

      // v1.9: Normalise every row through the mapping
      // Handles: £1,250.00 → 1250, 15/03/2023 → Date, N/A → null, Opted In → active
      const mapped = [];
      const seenEmails = new Set();
      let normDuplicates = 0;
      for (let i = 0; i < uploadRows.length; i++) {
        const contact = normaliseListRow(uploadRows[i], mapping);
        contact.originalIndex = i;
        if (!contact.email) continue;
        if (seenEmails.has(contact.email)) { normDuplicates++; continue; }
        seenEmails.add(contact.email);
        mapped.push(contact);
      }
      if (mapped.length === 0) return res.status(400).json({ error: 'No valid email addresses found after processing. Check your column mapping.' });
      // ── Everything below is unchanged from v1.8 ───────────

      // v2.0: the member's consent period (months), default 24
      const consentMonths = Math.min(120, Math.max(6, parseInt(req.body.consentMonths, 10) || DEFAULT_CONSENT_MONTHS));
      const analysis = analyseList(mapped, sector, aov, Math.round(consentMonths * 30.44));
      const opportunities = generateOpportunities(analysis);

      // v2.0: the reveals. Opt-outs from earlier uploads, Site Sweep form findings
      // and the case library are loaded before this upload's opt-outs are saved.
      const [optouts, sweepFindings, library, profileCtx] = await Promise.all([loadOptouts(userId), loadSweepFindings(userId), loadCaseLibrary(), loadProfileContext(userId, sector)]);
      const valueByIndex = new Map(analysis.scored.map(c => [c.originalIndex, c.commercialValue]));
      const insights = buildListInsights(mapped, {
        mapping, consentMonths, sector, library, sweepFindings, charity: profileCtx.sector === 'charity',
        optoutKeys: optouts.ok ? optouts.keys : null, optoutSources: optouts.sources,
        value: c => valueByIndex.get(c.originalIndex) || 0,
      });
      const optoutsSaved = await saveOptouts(userId, listName, mapped);
      insights.leaks.registerSaved = optoutsSaved != null;

      // ── Performance layer: domain composition, freshness, engagement gaps ──
      const allEmails = mapped.map(c=>c.email).filter(Boolean);
      const domainAnalysis = analyseDomainComposition(allEmails);
      const freshnessData = mapped.some(c=>c.dateAdded) ? analyseListFreshness(mapped) : null;
      const gapData = (mapped.some(c=>c.dateAdded) && mapped.some(c=>c.lastEngagement)) ? analyseEngagementGaps(mapped) : null;

      // v2.1: exposure from the shared case-based engine, using the member's profile
      const exposure = calculateListExposure(analysis, listFindings(listName, analysis, insights, consentMonths), profileCtx);

      // Snapshots + comparison
      const snapshots = await getListSnapshots(userId, listName, 12);
      const changes = snapshots.length > 0 ? buildListComparison({ ...analysis, estimatedExposure: exposure.totalExposure, exposureEngine: exposure.engine }, snapshots[0]) : null;

      let previousExposure = null;
      if (snapshots.length > 0 && snapshots[0]._exposureJson) {
        try { previousExposure = JSON.parse(snapshots[0]._exposureJson); } catch(e) {}
      }
      const exposureChanges = previousExposure ? buildExposureComparison(exposure, previousExposure) : null;

      await snapshotList(userId, listName, analysis, exposure);

      const narrative = await generateListNarrative(listName, analysis, changes);

      const checkFields = {
        UserID: userId, ListName: listName, CheckDate: new Date().toISOString().split('T')[0],
        TotalContacts: analysis.totalContacts, ActiveCount: analysis.activeCount,
        RecoverableCount: analysis.recoverableCount, AtRiskCount: analysis.atRiskCount,
        LiabilityCount: analysis.liabilityCount, LiabilityPct: analysis.liabilityPct,
        AssetValue: analysis.assetValue, ICOStatus: analysis.icoStatus, Sector: sector || null,
        Expiring30: analysis.expiring30, Expiring60: analysis.expiring60, Expiring90: analysis.expiring90,
        EstimatedExposure: exposure.totalExposure,
        EstimatedValue: exposure.estimatedValue,
        RecoverableValue: exposure.recoverableValue,
        ExposureJson: JSON.stringify(exposure),
        Results: JSON.stringify({
          totalContacts: analysis.totalContacts, activeCount: analysis.activeCount,
          recoverableCount: analysis.recoverableCount, atRiskCount: analysis.atRiskCount,
          liabilityCount: analysis.liabilityCount, liabilityPct: analysis.liabilityPct,
          assetValue: analysis.assetValue, icoStatus: analysis.icoStatus, asaNote: analysis.asaNote,
          cmaNote: analysis.cmaNote, dataQualityFlags: analysis.dataQualityFlags,
          expiring30: analysis.expiring30, expiring60: analysis.expiring60, expiring90: analysis.expiring90,
          valueExpiring90: analysis.valueExpiring90, opportunities, narrative, sector: sector || null, domainAnalysis, freshness: freshnessData, engagementGaps: gapData,
          insights: storableInsights(insights),
        }),
      };
      await atCreate('List_Intelligence_Checks', checkFields);

      // Emit fixes
      const liabSrc = liabilitySourceId(listName);
      const comSrc  = commercialLossSourceId(listName);
      await emitLIFix(userId, listName, { fixType: 'consent_expired', sourceRecordId: liabSrc, presentNow: analysis.liabilityCount > 0, description: `${analysis.liabilityCount.toLocaleString()} contacts in "${listName}" have had no sign-up or engagement within your ${consentMonths}-month consent period. Suppress or re-permission them before sending.`, severity: analysis.liabilityPct > 0.2 ? 'High' : analysis.liabilityPct > 0.05 ? 'Medium' : 'Low', contactVolume: analysis.liabilityCount, resolvedSummary: `Liability contacts resolved on rerun of "${listName}" (${new Date().toISOString().split('T')[0]}).` });
      const commercialLoss = analysis.liabilityCount > 0 ? parseFloat((analysis.liability.reduce((s, c) => s + c.commercialValue, 0)).toFixed(2)) : 0;
      await emitInsightFixes(userId, listName, insights);
      await emitLIFix(userId, listName, { fixType: 'commercial_loss', sourceRecordId: comSrc, presentNow: commercialLoss > 50, description: `About £${Math.round(commercialLoss).toLocaleString('en-GB')} a year in email revenue sits with contacts in "${listName}" you can no longer market to.`, severity: commercialLoss > 500 ? 'High' : commercialLoss > 100 ? 'Medium' : 'Low', exposureLow: Math.round(commercialLoss * 0.5), exposureHigh: Math.round(commercialLoss * 1.5), resolvedSummary: `Commercial loss resolved on rerun of "${listName}" (${new Date().toISOString().split('T')[0]}).` });

      return res.json({
        success: true, listName, totalContacts: analysis.totalContacts, duplicatesRemoved: analysis.duplicatesRemoved,
        activeCount: analysis.activeCount, recoverableCount: analysis.recoverableCount,
        atRiskCount: analysis.atRiskCount, liabilityCount: analysis.liabilityCount, liabilityPct: analysis.liabilityPct,
        assetValue: analysis.assetValue, icoStatus: analysis.icoStatus, asaNote: analysis.asaNote, cmaNote: analysis.cmaNote,
        dataQualityFlags: analysis.dataQualityFlags, expiring30: analysis.expiring30, expiring60: analysis.expiring60,
        expiring90: analysis.expiring90, valueExpiring90: analysis.valueExpiring90, opportunities, narrative, sector: sector || null, domainAnalysis, freshness: freshnessData, engagementGaps: gapData,
        changes, snapshots: await getListSnapshots(userId, listName, 12),
        activeIndices: analysis.activeIndices, recoverableIndices: analysis.recoverableIndices,
        atRiskIndices: analysis.atRiskIndices, liabilityIndices: analysis.liabilityIndices,
        // v1.8
        exposure, exposureChanges,
        downloadIndices: { active: analysis.activeIndices, recoverable: analysis.recoverableIndices, atRisk: analysis.atRiskIndices, liability: analysis.liabilityIndices, green: insights._indices.green, amber: insights._indices.amber, red: insights._indices.red },
        // v2.0
        insights: storableInsights(insights), rowFlags: insights._rowFlags, fieldMapping: mapping,
      });
    }

    // ── LIST-EXPOSURE — v1.8: dashboard aggregation ─────────
    if (action === 'list-exposure') {
      if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

      const lists = await getListsSummary(userId);
      const exposureByList = [];
      let totalExposure = 0, totalValue = 0, totalRecoverable = 0;

      for (const list of lists) {
        const snaps = await getListSnapshots(userId, list.listName, 1);
        const snap = snaps[0];
        let listExposure = null;

        if (snap && snap._exposureJson) {
          try { listExposure = JSON.parse(snap._exposureJson); } catch (e) {}
        }

        // Checks priced with the old per-contact rate show no £ figure until re-run
        const priced = listExposure?.engine === LIST_EXPOSURE_ENGINE;
        if (!priced) {
          const liab = list.liabilityCount || 0;
          const total = list.totalContacts || 0;
          listExposure = {
            totalExposure: null, needsRerun: true,
            estimatedValue: listExposure?.estimatedValue ?? parseFloat(((total - liab) * DEFAULT_REVENUE_PER_CONTACT).toFixed(2)),
            recoverableValue: listExposure?.recoverableValue || 0,
            ico: { estimatedExposure: null, liabilityContacts: liab },
          };
        }

        exposureByList.push({
          listName: list.listName, lastCheckDate: list.checkDate, daysSinceLastCheck: list.daysSinceLastCheck,
          totalContacts: list.totalContacts, liabilityContacts: listExposure.ico?.liabilityContacts || list.liabilityCount || 0,
          totalExposure: listExposure.totalExposure, totalLow: listExposure.totalLow ?? null, totalHigh: listExposure.totalHigh ?? null, needsRerun: !!listExposure.needsRerun, estimatedValue: listExposure.estimatedValue || 0,
          recoverableValue: listExposure.recoverableValue || 0, state: list.icoStatus, needsAttention: list.needsAttention,
        });
        totalExposure += listExposure.totalExposure || 0;
        totalValue += listExposure.estimatedValue || 0;
        totalRecoverable += listExposure.recoverableValue || 0;
      }

      return res.json({
        success: true,
        totalExposure: parseFloat(totalExposure.toFixed(2)),
        estimatedValue: parseFloat(totalValue.toFixed(2)),
        recoverableValue: parseFloat(totalRecoverable.toFixed(2)),
        lists: exposureByList,
      });
    }

    // ── AI List Health Brief ──
    if (action === 'health-brief') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      const { listName, totalContacts, activeCount, recoverableCount, liabilityCount, atRiskCount, assetValue, exposure, domainAnalysis, freshness, engagementGaps, sector } = req.body;
      const parts=[];
      parts.push(`List: ${listName||'Unknown'}, ${totalContacts||0} contacts, sector: ${sector||'ecommerce'}`);
      parts.push(`Tiers: ${activeCount||0} active, ${recoverableCount||0} recoverable, ${atRiskCount||0} at-risk, ${liabilityCount||0} liability`);
      if(assetValue)parts.push(`Estimated value: £${Math.round(assetValue).toLocaleString()}`);
      if(exposure?.engine===LIST_EXPOSURE_ENGINE&&exposure.totalExposure>0)parts.push(`ICO exposure if the regulator acted: £${Math.round(exposure.totalLow||0).toLocaleString('en-GB')} to £${Math.round(exposure.totalHigh||0).toLocaleString('en-GB')}, most likely about £${Math.round(exposure.totalExposure).toLocaleString('en-GB')} (comparable published fines, not a prediction). ASA and CMA findings carry no £ figure.`);
      if(domainAnalysis?.insight)parts.push(`Domains: ${domainAnalysis.insight}`);if(freshness?.verdict)parts.push(`Freshness: ${freshness.verdict}`);if(engagementGaps?.insight)parts.push(`Engagement gaps: ${engagementGaps.insight}`);
      const prompt=`You are a UK email marketing data strategist. Based on this contact list analysis, write a health brief in three short paragraphs:\n\n1. LIST QUALITY — assess the overall quality based on tier distribution, domain composition, and freshness. Be specific with numbers.\n2. RISKS — flag consent decay, engagement gaps, domain issues, or exposure. If the list is clean, say so.\n3. ACTIONS — give 2-3 specific next steps. Be concrete and use £ figures where available.\n\n${parts.join('\n')}\n\nWrite for a marketing manager. Be direct. Three paragraphs, 150 words maximum. No headers or bullet points.`;
      try{const aiRes=await claudeFetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'x-api-key':process.env.ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01','Content-Type':'application/json'},body:JSON.stringify({max_tokens:400,messages:[{role:'user',content:prompt}]})});if(!aiRes.ok)return res.status(500).json({success:false,error:'Brief generation failed'});const msg=await aiRes.json();return res.json({success:true,brief:msg.content?.[0]?.text||''});}catch(e){return res.status(500).json({success:false,error:'Brief generation failed'});}
    }

    // ── DRAFT RE-CONSENT EMAIL — v1.8 ───────────────────────
    // v1.8: never fails the button. If Claude is unavailable (bad key, no
    // credit, overloaded, model override wrong, refusal, timeout) we return a
    // vetted template draft instead, flagged source:'template', and log the
    // real Claude error so it can be found in the Vercel logs.
    if (action === 'draft-reconsent') {
      if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'POST only' });
      const { listName, sector, recoverableCount, totalContacts } = req.body || {};
      const sectorLabels = { ecommerce: 'an ecommerce / retail brand', finance: 'a financial services company', healthcare: 'a health and wellness brand', agency: 'a B2B services company', other: 'a UK business' };
      const sectorDesc = sectorLabels[sector] || sectorLabels.other;
      const template = {
        subject: 'Quick check \u2014 do you still want to hear from us?',
        body: 'Hi,\n\nYou signed up to hear from us a while ago, and we haven\u2019t heard from you in some time. We only want to email people who still find our emails useful.\n\nIf you\u2019d like to keep hearing from us, just click below:\n\n[Yes, keep me subscribed]\n\nIf not, there\u2019s nothing you need to do. We\u2019ll stop emailing you, and you can also unsubscribe at any time using the link at the bottom of this email.\n\nThanks for being with us.',
      };
      const fallback = (reason) => res.status(200).json({
        success: true, source: 'template', reason,
        notice: 'Our AI writer is unavailable right now, so here is a ready-made re-consent email you can use instead. Try Regenerate in a minute for a tailored version.',
        ...template,
      });

      if (!process.env.ANTHROPIC_API_KEY) {
        console.error('draft-reconsent: ANTHROPIC_API_KEY is not set');
        return fallback('not_configured');
      }

      const request = {
        method: 'POST',
        body: JSON.stringify({
          max_tokens: 800,
          system: `You write re-consent / re-permission emails for UK email marketers. The email must:\n- Let the recipient clearly opt in or opt out (PECR)\n- Not use fake urgency, countdown timers, or misleading claims (DMCCA 2024)\n- Not use guilt, pressure, or dark patterns\n- Be honest about why they are receiving the email\n- Include a clear "Yes, keep me subscribed" call to action\n- Include a clear unsubscribe option\n- Be under 120 words in the body\n- Match the tone of ${sectorDesc}\n- Be plain text only, no HTML tags\n\nReturn a JSON object with "subject" and "body".`,
          messages: [{ role: 'user', content: `Write a re-consent email for the list "${String(listName || 'our list').slice(0, 120)}". ${Number(recoverableCount) || 0} contacts have declining consent and will cross the PECR threshold within 90 days. Total list size: ${Number(totalContacts) || 0}. Sector: ${sector || 'ecommerce'}.` }],
        }),
      };
      const schema = {
        type: 'object',
        properties: { subject: { type: 'string' }, body: { type: 'string' } },
        required: ['subject', 'body'],
        additionalProperties: false,
      };

      let claudeRes = null;
      let errInfo = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          claudeRes = await claudeFetch('https://api.anthropic.com/v1/messages', request, { schema });
        } catch (e) {
          claudeRes = null;
          errInfo = { status: 0, type: 'network', message: e.message };
        }
        if (claudeRes?.ok) break;
        if (claudeRes) {
          const data = await claudeRes.json().catch(() => ({}));
          errInfo = { status: claudeRes.status, type: data?.error?.type || 'unknown', message: data?.error?.message || '' };
        }
        // Only retry what can succeed on a second try: rate limit, overload, server errors, network.
        const retryable = !errInfo || errInfo.status === 0 || errInfo.status === 429 || errInfo.status >= 500;
        if (!retryable) break;
        if (attempt === 0) await new Promise(r => setTimeout(r, 1200));
      }

      if (!claudeRes?.ok) {
        console.error('draft-reconsent: Claude call failed', JSON.stringify(errInfo));
        const s = errInfo?.status;
        const reason = s === 401 || s === 403 ? 'auth'
          : s === 404 || (s === 400 && /model/i.test(errInfo?.message || '')) ? 'model'
          : s === 400 && /credit|billing/i.test(errInfo?.message || '') ? 'billing'
          : s === 422 ? 'refusal'
          : s === 429 ? 'rate_limit'
          : s === 529 || s === 503 ? 'overloaded'
          : s === 0 ? 'network'
          : 'api_error';
        return fallback(reason);
      }

      const result = await claudeRes.json();
      const text = result.content?.[0]?.text || '';
      let parsed = null;
      try {
        const cleaned = text.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
        const match = cleaned.match(/\{[\s\S]*\}/);
        parsed = JSON.parse(match ? match[0] : cleaned);
      } catch (e) { parsed = null; }
      if (!parsed?.subject || !parsed?.body) {
        console.error('draft-reconsent: unreadable Claude reply', text.slice(0, 300));
        return fallback('unreadable_reply');
      }
      return res.status(200).json({ success: true, source: 'ai', subject: String(parsed.subject).trim(), body: String(parsed.body).trim() });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });

  } catch (error) {
    console.error('list-intelligence error:', error);
    return res.status(500).json({ error: 'Internal server error', detail: error.message });
  }
}
