// api/audience-read.js — Sendwize Audience Read v8.0
// v8.0: 12-month list forecast, per-send table (people lost, £ value, net,
// complaints against the 0.3% Gmail / Yahoo limit), best campaign by net,
// third-send-in-a-week effect, next-send call and Black Friday plan, all from
// _campaign-insights.js. Campaign saves are batched and skip sends already
// stored; loads paginate and dedupe.
// v7.8 (security): every request (except the public methodology text)
//   authenticated via _auth.js; the verified member id replaces any userId
//   from the browser. Calls to generate-fix and send-alert carry the
//   internal secret. CORS allows the Authorization header.
// Seven deterministic algorithms + derived send-window projection.
// Zero AI in scoring. Zero external data.
//
// v7.6 changes from v7.5:
//   - Column detection replaced with Claude API call (aiMapColumns).
//     Falls back to deterministic autoMapColumns if API fails.
//     Fixes: underscore word-boundary bug (contacts_sent → ignore),
//     count-vs-rate confusion (clicks=149 → "149%?"), and handles
//     arbitrary ESP export formats without regex maintenance.
//   - New target fields: open_count, click_count. Upload handler
//     converts counts → rates when volume_sent is present.
//   - detect response includes detectedUnit per rate column so the
//     frontend can pre-select the unit toggle.
//   - generateNarrative: after algorithms run, one Claude call
//     synthesises the numbers into a plain-English paragraph for
//     marketing managers. Sits ON TOP of deterministic output,
//     never replaces it. Labelled as AI-generated interpretation.
//   - Pre-send narrative: algorithm 6 Monte Carlo results explained
//     in the user's specific context.
//
// v7.5 changes preserved: PreviousState capture, maybeFireTransitionAlert,
//   upsertSegment returns { priorState, newState, isNew, recordId }.
// v7.4 changes preserved: normaliseRate explicit unit hint, implausible
//   baseline guard, scoreColumn detection model, rate-unit toggle,
//   no-segment detection.

const BASE_ID = process.env.BASE_ID;
const AT_TOKEN = process.env.AIRTABLE_TOKEN;
const AT_BASE = `https://api.airtable.com/v0/${BASE_ID}`;
import { claudeFetch } from './_claude.js';
import { setCors } from './_cors.js';
import { smartDetect, smartValidate } from './_smart-import.js';
import { requireAuth, internalHeaders, CORS_HEADERS } from './_auth.js';
import { checkLimit } from './_limits.js';
import { validateAudienceUpload } from './_normalise.js';
import { buildCampaignInsights } from './_campaign-insights.js';
import { contactSavings } from './_esp-cost.js';

const APP_URL = 'https://sendwize-backend.vercel.app';
const AT_HEADERS = () => ({
  Authorization: `Bearer ${AT_TOKEN}`,
  'Content-Type': 'application/json',
});

const IMPLAUSIBLE_BASELINE_THRESHOLD = 0.05; // >5% avg unsub = broken mapping


const AUDIENCE_EXPOSURE_ANCHORS = {
  ico: { perContactLiability: 0.28, label: 'ICO (PECR)', basis: 'Anchored to HelloFresh £140,000 (2024), scaled by affected contacts' },
  asa: { fatiguePerContact: 0.05, label: 'ASA (CAP Code)', basis: 'Reputational exposure — over-frequency is an ASA complaint signal' },
};
 
const STATE_DAMAGE_RATIOS = {
  'Complaint risk':            { damaged: 0.40, declining: 0.30, healthy: 0.30 },
  'Damaged':                   { damaged: 0.30, declining: 0.30, healthy: 0.40 },
  'Fatigue building':          { damaged: 0.10, declining: 0.35, healthy: 0.55 },
  'Cooling':                   { damaged: 0.05, declining: 0.25, healthy: 0.70 },
  'Recovering':                { damaged: 0.05, declining: 0.15, healthy: 0.80 },
  'Neutral':                   { damaged: 0.02, declining: 0.10, healthy: 0.88 },
  'Healthy':                   { damaged: 0.00, declining: 0.05, healthy: 0.95 },
  'Highly receptive post-gap': { damaged: 0.00, declining: 0.03, healthy: 0.97 },
  'Peak receptiveness':        { damaged: 0.00, declining: 0.02, healthy: 0.98 },
};
 
const DEFAULT_REVENUE_PER_CONTACT = 0.50;
const DEFAULT_REENGAGEMENT_SUCCESS_RATE = 0.20;
 
function calculateAudienceExposure(segmentData) {
  const state = segmentData.sentiment?.state || 'Neutral';
  const ratios = STATE_DAMAGE_RATIOS[state] || STATE_DAMAGE_RATIOS['Neutral'];
  const audienceSize = segmentData._latestVolumeSent || 1000;
  const damagedContacts = Math.round(audienceSize * ratios.damaged);
  const decliningContacts = Math.round(audienceSize * ratios.declining);
  const healthyContacts = Math.round(audienceSize * ratios.healthy);
 
  const icoExposure = {
    affectedContacts: damagedContacts,
    estimatedExposure: parseFloat((damagedContacts * AUDIENCE_EXPOSURE_ANCHORS.ico.perContactLiability).toFixed(2)),
    label: AUDIENCE_EXPOSURE_ANCHORS.ico.label, basis: AUDIENCE_EXPOSURE_ANCHORS.ico.basis,
  };
  const asaExposure = {
    affectedContacts: state === 'Fatigue building' ? decliningContacts : 0,
    estimatedExposure: parseFloat((state === 'Fatigue building' ? decliningContacts * AUDIENCE_EXPOSURE_ANCHORS.asa.fatiguePerContact : 0).toFixed(2)),
    label: AUDIENCE_EXPOSURE_ANCHORS.asa.label, basis: AUDIENCE_EXPOSURE_ANCHORS.asa.basis,
  };
 
  const excessUnsubs = segmentData.subscriberLoss?.totalExcessUnsubs || 0;
  const totalExposure = parseFloat((icoExposure.estimatedExposure + asaExposure.estimatedExposure).toFixed(2));
  const estimatedValue = parseFloat((healthyContacts * DEFAULT_REVENUE_PER_CONTACT).toFixed(2));
  const recoverableValue = parseFloat((decliningContacts * DEFAULT_REVENUE_PER_CONTACT * DEFAULT_REENGAGEMENT_SUCCESS_RATE).toFixed(2));
 
  return {
    totalExposure, estimatedValue, recoverableValue,
    commercialLoss: parseFloat((excessUnsubs * DEFAULT_REVENUE_PER_CONTACT).toFixed(2)),
    ico: icoExposure, asa: asaExposure, audienceSize, state, excessUnsubs,
    methodology: 'Indicative estimates based on published UK enforcement benchmarks and audience behaviour signals. Not a prediction of regulatory outcome.',
  };
}

// State ordering used by transition detection and change comparison.
// Lower rank = worse. Regressions (newRank < priorRank) fire alerts.
const STATE_RANK = {
  'Complaint risk': 0, 'Damaged': 1, 'Fatigue building': 2, 'Cooling': 3,
  'Recovering': 4, 'Neutral': 5, 'Healthy': 6,
  'Highly receptive post-gap': 7, 'Peak receptiveness': 8,
};

const BENCHMARKS = {
  ecommerce: {
    label: 'Ecommerce / Retail',
    unsubGood:      0.001, unsubNormal:    0.003, unsubConcern:   0.005, unsubDamaged:   0.010,
    openGood:       0.35,  openNormal:     0.25,  openPoor:       0.15,
    clickGood:      0.025, clickNormal:    0.015, clickPoor:      0.005,
    source: 'Klaviyo 400k campaign analysis + GDMA 2024',
  },
  b2b: {
    label: 'B2B / Professional Services',
    unsubGood:      0.0005, unsubNormal:    0.0015, unsubConcern:   0.003, unsubDamaged:   0.008,
    openGood:       0.30,   openNormal:     0.20,   openPoor:       0.12,
    clickGood:      0.030,  clickNormal:    0.020,  clickPoor:      0.008,
    source: 'DMA UK 2025 + GDMA International Benchmark 2024',
  },
  saas: {
    label: 'SaaS / Technology',
    unsubGood:      0.0008, unsubNormal:    0.002, unsubConcern:   0.004, unsubDamaged:   0.008,
    openGood:       0.28,   openNormal:     0.20,  openPoor:       0.12,
    clickGood:      0.028,  clickNormal:    0.018, clickPoor:      0.006,
    source: 'MailerLite 2025 industry breakdown',
  },
  media: {
    label: 'Media / Publishing / Newsletter',
    unsubGood:      0.001,  unsubNormal:    0.0022, unsubConcern:   0.005, unsubDamaged:   0.010,
    openGood:       0.40,   openNormal:     0.28,   openPoor:       0.18,
    clickGood:      0.035,  clickNormal:    0.020,  clickPoor:      0.008,
    source: 'MailerLite 2025 + DMA UK 2025',
  },
  charity: {
    label: 'Charity / Non-profit',
    unsubGood:      0.0008, unsubNormal:    0.002, unsubConcern:   0.004, unsubDamaged:   0.008,
    openGood:       0.35,   openNormal:     0.25,  openPoor:       0.15,
    clickGood:      0.025,  clickNormal:    0.015, clickPoor:      0.005,
    source: 'DMA UK 2025',
  },
  finance: {
    label: 'Finance / Financial Services',
    unsubGood:      0.0005, unsubNormal:    0.0015, unsubConcern:   0.003, unsubDamaged:   0.007,
    openGood:       0.28,   openNormal:     0.20,   openPoor:       0.12,
    clickGood:      0.025,  clickNormal:    0.015,  clickPoor:      0.005,
    source: 'DMA UK 2025 + GDMA International Benchmark 2024',
  },
  health: {
    label: 'Health / Healthcare',
    unsubGood:      0.0006, unsubNormal:    0.0018, unsubConcern:   0.004, unsubDamaged:   0.008,
    openGood:       0.30,   openNormal:     0.22,   openPoor:       0.13,
    clickGood:      0.025,  clickNormal:    0.015,  clickPoor:      0.005,
    source: 'MailerLite 2025 + DMA UK 2025',
  },
  general: {
    label: 'General / Mixed',
    unsubGood:      0.001,  unsubNormal:    0.0022, unsubConcern:   0.005, unsubDamaged:   0.010,
    openGood:       0.35,   openNormal:     0.25,   openPoor:       0.15,
    clickGood:      0.025,  clickNormal:    0.015,  clickPoor:      0.005,
    source: 'MailerLite 2025 + GDMA 2024 + DMA UK 2025',
  },
};

// ─────────────────────────────────────────────────────────────
// AIRTABLE HELPERS — unchanged
// ─────────────────────────────────────────────────────────────
async function atGet(table, formula, sort = '', max = 100) {
  let url = `${AT_BASE}/${encodeURIComponent(table)}?maxRecords=${max}`;
  if (formula) url += `&filterByFormula=${encodeURIComponent(formula)}`;
  if (sort) url += `&${sort}`;
  const r = await fetch(url, { headers: AT_HEADERS() });
  if (!r.ok) throw new Error(`Airtable GET ${table} failed: ${r.status}`);
  return (await r.json()).records || [];
}
async function atCreate(table, fields) {
  const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined));
  const r = await fetch(`${AT_BASE}/${encodeURIComponent(table)}`, {
    method: 'POST', headers: AT_HEADERS(),
    body: JSON.stringify({ records: [{ fields: clean }] }),
  });
  if (!r.ok) { const body = await r.text(); throw new Error(`Airtable POST ${table} failed: ${r.status} — ${body}`); }
  return (await r.json()).records?.[0];
}
async function atPatch(table, recordId, fields) {
  const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined));
  const r = await fetch(`${AT_BASE}/${encodeURIComponent(table)}/${recordId}`, {
    method: 'PATCH', headers: AT_HEADERS(),
    body: JSON.stringify({ fields: clean }),
  });
  if (!r.ok) throw new Error(`Airtable PATCH ${table} failed: ${r.status}`);
  return await r.json();
}

// ─────────────────────────────────────────────────────────────
// AI COLUMN MAPPER — v7.6
// One Claude call replaces 120 lines of regex. Falls back to
// deterministic autoMapColumns if the API call fails.
// ─────────────────────────────────────────────────────────────

const AI_MAP_SYSTEM = `You are a CSV column classifier for an email marketing analytics tool.

You will receive column headers and a few sample values from a campaign performance CSV export. Your job is to map each column to exactly one target field, or "ignore" if it doesn't fit any target.

TARGET FIELDS (use these exact strings):
- date              — when the campaign was sent
- segment           — list name, audience name, segment, cohort, tag
- campaign_name     — campaign title, email name, subject
- campaign_type     — e.g. promotional, newsletter, transactional
- unsubscribe_rate  — unsub rate as a decimal or percentage
- unsubscribe_count — raw number of unsubscribes
- open_rate         — open rate as a decimal or percentage
- open_count        — raw number of opens (NOT a rate)
- click_rate        — click-through rate as a decimal or percentage
- click_count       — raw number of clicks (NOT a rate)
- complaint_count   — spam complaints, abuse reports
- volume_sent       — contacts sent, emails delivered, recipients, list size
- delivered_count   — emails/messages successfully delivered (not bounced)
- bounce_count      — hard or soft bounces
- revenue           — revenue, sales, or order value from this campaign (any currency)
- conversions       — conversion, order, purchase, or transaction count
- cost              — campaign cost, spend, or send cost (any currency)
- channel           — send channel: email, sms, push, direct_mail
- consent_basis     — legal basis: direct_opt_in, soft_opt_in, legitimate_interest, purchased, partner, mixed, unknown
- ignore            — internal IDs, URLs, timestamps, or anything else

CRITICAL RULES:
1. Distinguish COUNTS from RATES. A column with values like 566, 1200, 42 is a COUNT. A column with values like 0.35, 22.5%, 0.003 is a RATE. Never map a count column to a rate target or vice versa.
2. "delivered" with large integer values (e.g. 1178) is volume_sent, not a rate.
3. "opens" or "unique_opens" with integer values is open_count. "open_rate" with decimal/percentage values is open_rate.
4. "clicks" with integer values is click_count. "click_rate" or "ctr" with decimal/percentage values is click_rate.
5. "contacts_sent", "emails_sent", "recipients", "sent" with large integers = volume_sent.
6. Each target can only be assigned once. If two columns could be volume_sent (e.g. "contacts_sent" and "delivered"), pick the one that better represents total audience size (usually "contacts_sent" or "sent"). Map the other to "ignore".
7. For rate columns, note whether the values appear to be percentages (22.5, 3.1) or decimal fractions (0.225, 0.031). Set "unit" to "percentage" or "decimal_fraction".

Respond with ONLY a JSON object, no markdown, no explanation:
{
  "columns": [
    { "header": "campaign_date", "target": "date", "confidence": "high" },
    { "header": "opens", "target": "open_count", "confidence": "high", "unit": null },
    { "header": "open_rate", "target": "open_rate", "confidence": "high", "unit": "decimal_fraction" }
  ]
}

confidence: "high" if obvious, "medium" if reasonable guess, "low" if uncertain.
unit: only for rate targets. null for everything else.`;

async function aiMapColumns(headers, sampleRows) {
  const sample = headers.map(h => {
    const vals = sampleRows
      .slice(0, 5)
      .map(r => r[h])
      .filter(v => v !== null && v !== undefined && v !== '')
      .slice(0, 3);
    return { header: h, samples: vals };
  });

  try {
    const res = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        max_tokens: 1000,
        system: AI_MAP_SYSTEM,
        messages: [{ role: 'user', content: `Map these CSV columns:\n${JSON.stringify(sample)}` }],
      }),
    });

    if (!res.ok) {
      console.error('AI column mapper HTTP error:', res.status);
      return null;
    }

    const msg = await res.json();
    const raw = msg.content?.[0]?.text || '';
    const cleaned = raw.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    return JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);
  } catch (e) {
    console.error('AI column mapper failed (falling back to deterministic):', e.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// AI NARRATIVE GENERATION — v7.6
// Synthesises deterministic algorithm outputs into a plain-English
// paragraph for marketing managers. Sits ON TOP of the scoring —
// never replaces it. Non-blocking: if it fails, upload still succeeds.
// ─────────────────────────────────────────────────────────────

const NARRATIVE_SYSTEM = `You are a UK email marketing analyst writing for marketing managers who don't think in statistical terms. You receive algorithm outputs from a compliance tool and write ONE short paragraph (3-5 sentences) explaining what the numbers mean in plain English.

Rules:
- Be specific: name the segment, cite the actual rates and benchmarks, mention the campaign types that caused damage.
- Be actionable: say what to do and when.
- Never invent numbers. Only use figures from the data provided.
- Never say "compliant" or "in breach". Use "the ICO expects..." or "this pattern is one regulators monitor" if relevant.
- If the state is Healthy or Peak receptiveness, keep it short and encouraging.
- If there's a state transition, lead with what changed and why.
- Write as a knowledgeable colleague, not a chatbot. No greetings, no "here's what I found".
- This is not legal advice. Don't add a disclaimer — the product handles that.`;

async function generateNarrative(segmentName, data, priorState) {
  const context = {
    segment: segmentName,
    state: data.sentiment?.state,
    previousState: priorState || null,
    verdict: data.sentiment?.verdict,
    action: data.sentiment?.action,
    avgUnsubRate: data.fingerprint?.selfBaseline,
    benchmarkRate: data.bench?.unsubNormal,
    benchmarkLabel: data.bench?.label,
    trustDirection: data.trustVelocity?.direction,
    capital: data.capital,
    toleranceRemaining: data.freqTolerance?.toleranceRemaining,
    recentSendCount: data.freqTolerance?.recentSendCount,
    optimalNextSend: data.freqTolerance?.optimalNextSend,
    campaignCount: data.fingerprint?.campaignCount,
    excessUnsubs: data.subscriberLoss?.totalExcessUnsubs,
    typeSensitivity: data.fingerprint?.campaignTypeSensitivity,
    sendWindow: data.sendWindow ? {
      windowType: data.sendWindow.windowType,
      earliestSafeDate: data.sendWindow.earliestSafeDate,
      reasoning: data.sendWindow.reasoning,
    } : null,
    worstImpacts: (data.impacts || [])
      .filter(i => i.category === 'Damaged' || i.category === 'Caused fatigue')
      .slice(-3)
      .map(i => ({ campaign: i.campaign_name, date: i.date, category: i.category, excessUnsubs: i.excessUnsubs })),
  };

  try {
    const res = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        max_tokens: 300,
        system: NARRATIVE_SYSTEM,
        messages: [{ role: 'user', content: `Explain this segment's state to a marketing manager:\n${JSON.stringify(context)}` }],
      }),
    });

    if (!res.ok) return null;
    const msg = await res.json();
    return msg.content?.[0]?.text?.trim() || null;
  } catch (e) {
    console.error('Narrative generation failed (non-fatal):', e.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// PRE-SEND NARRATIVE — v7.6
// Explains the Monte Carlo pre-send check results in context.
// ─────────────────────────────────────────────────────────────

const PRESEND_NARRATIVE_SYSTEM = `You are a UK email marketing analyst. You receive pre-send prediction data from a Monte Carlo simulation and write ONE short paragraph (3-4 sentences) explaining the risk to a marketing manager.

Rules:
- Name the segment and campaign type.
- Cite the predicted unsub range and benchmark.
- If there are alternatives, explain the safest option and why.
- Be direct: "Send it" or "Hold off" — then explain.
- Never invent numbers. Only use figures from the data provided.
- No greetings, no disclaimers, no chatbot tone.`;

async function generatePresendNarrative(segment, campaignType, prediction, bench) {
  const context = {
    segment,
    campaignType,
    verdict: prediction.verdict,
    spikeProb: prediction.spikeProb,
    predictedRange: prediction.predictedUnsubRange,
    benchmarkRate: prediction.benchmarkRate,
    benchmarkLabel: bench?.label,
    alternatives: prediction.alternatives,
    mappingIssue: prediction.mappingIssue || false,
  };

  try {
    const res = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        max_tokens: 250,
        system: PRESEND_NARRATIVE_SYSTEM,
        messages: [{ role: 'user', content: `Explain this pre-send prediction:\n${JSON.stringify(context)}` }],
      }),
    });

    if (!res.ok) return null;
    const msg = await res.json();
    return msg.content?.[0]?.text?.trim() || null;
  } catch (e) {
    console.error('Pre-send narrative failed (non-fatal):', e.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// COLUMN DETECTION (deterministic fallback) — unchanged from v7.4
// Kept as safety net if Claude API is unreachable.
// ─────────────────────────────────────────────────────────────
function scoreColumn(header, values) {
  const lc = String(header).toLowerCase().trim();
  const sample = values.filter(v => v !== null && v !== undefined && v !== '');
  const scores = {
    date: 0, segment: 0, campaign_name: 0, campaign_type: 0,
    unsubscribe_rate: 0, unsubscribe_count: 0,
    open_rate: 0, click_rate: 0,
    complaint_count: 0, volume_sent: 0,
  };
  if (!sample.length) return scores;

  const dateRe = /^\d{4}-\d{2}-\d{2}|^\d{1,2}\/\d{1,2}\/\d{2,4}/;
  const dateHitRatio = sample.filter(v => dateRe.test(String(v).trim())).length / sample.length;
  const nums = sample.map(v => parseFloat(String(v).replace('%', '').replace(/,/g, ''))).filter(n => !isNaN(n));
  const numRatio = nums.length / sample.length;
  const hasPct = sample.some(v => String(v).includes('%'));
  const allSubOne = nums.length && nums.every(n => n >= 0 && n <= 1);
  const allSubHundred = nums.length && nums.every(n => n >= 0 && n <= 100);
  const bigNums = nums.length && nums.every(n => n > 10);

  if (/\b(date|sent[_ ]?on|send[_ ]?date|delivered[_ ]?at|timestamp)\b/.test(lc)) scores.date += 50;
  if (dateHitRatio > 0.8) scores.date += 60;
  else if (dateHitRatio > 0.5) scores.date += 30;

  if (/\b(segment|list|audience|list[_ ]?name|audience[_ ]?name)\b/.test(lc)) scores.segment += 70;
  if (/\b(group|tag|cohort)\b/.test(lc)) scores.segment += 45;
  if (numRatio < 0.3 && !dateHitRatio) scores.segment += 10;

  if (/^(campaign|email|subject)( |_)?name?$/i.test(lc)) scores.campaign_name += 75;
  if (/\b(campaign|subject|email[_ ]?name)\b/.test(lc)) scores.campaign_name += 50;
  if (lc === 'name') scores.campaign_name += 30;

  if (/\b(type|kind|category|template)\b/.test(lc)) scores.campaign_type += 60;

  const isUnsub = /\b(unsub|opt[-_ ]?out|opted[-_ ]?out|opt out)\b/.test(lc);
  if (isUnsub) {
    if (/\brate\b/.test(lc) || hasPct) scores.unsubscribe_rate += 80;
    else if (/\bcount\b/.test(lc) || /\bnumber\b/.test(lc) || /#/.test(lc)) scores.unsubscribe_count += 80;
    else {
      if (hasPct || allSubOne) scores.unsubscribe_rate += 65;
      else if (bigNums) scores.unsubscribe_count += 65;
      else { scores.unsubscribe_rate += 40; scores.unsubscribe_count += 40; }
    }
  }

  if (/\bopen/.test(lc) && !/\bopened\b/.test(lc)) {
    if (hasPct || allSubOne || allSubHundred) scores.open_rate += 75;
    else scores.open_rate += 45;
  }

  if (/\bclick/.test(lc) && !/\bunique\b/.test(lc) && !/\bthrough\b/.test(lc)) {
    if (hasPct || allSubOne || allSubHundred) scores.click_rate += 75;
    else scores.click_rate += 45;
  }
  if (/\bctr\b|click[_ ]?rate|click[_ ]?through/.test(lc)) scores.click_rate += 20;

  if (/\b(complaint|spam|abuse|reported)\b/.test(lc)) scores.complaint_count += 75;

  if (/\b(sent|volume|delivered|recipients|sends|total[_ ]?sent)\b/.test(lc)) {
    if (bigNums || numRatio > 0.8) scores.volume_sent += 70;
    else scores.volume_sent += 35;
  }

  if (/\b(bounce|revenue|£|\$|gbp|usd|sales|orders)\b/.test(lc)) {
    for (const k of Object.keys(scores)) scores[k] = 0;
  }

  return scores;
}

function autoMapColumns(headers, rows) {
  const sampleSize = Math.min(rows.length, 20);
  const allScores = {};
  for (const h of headers) allScores[h] = scoreColumn(h, rows.slice(0, sampleSize).map(r => r[h]));
  const claims = [];
  for (const h of headers) {
    for (const [target, score] of Object.entries(allScores[h])) {
      if (score >= 30) claims.push({ h, target, score });
    }
  }
  claims.sort((a, b) => b.score - a.score);
  const mapping = {};
  const confidence = {};
  const usedHeader = new Set();
  const usedTarget = new Set();
  for (const c of claims) {
    if (usedHeader.has(c.h) || usedTarget.has(c.target)) continue;
    mapping[c.h] = c.target;
    confidence[c.h] = c.score >= 70 ? 'high' : c.score >= 45 ? 'medium' : 'low';
    usedHeader.add(c.h);
    usedTarget.add(c.target);
  }
  for (const h of headers) {
    if (!(h in mapping)) { mapping[h] = ''; confidence[h] = 'none'; }
  }
  return { mapping, confidence };
}

// ─────────────────────────────────────────────────────────────
// DATE + RATE NORMALISATION — unchanged
// ─────────────────────────────────────────────────────────────
function normaliseDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // v8.0: "15/03/2024 10:00" from campaign exports
  const ds = s.replace(/\s+\d{1,2}:\d{2}.*$/, '');
  const uk = ds.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (uk) return `${uk[3]}-${uk[2]}-${uk[1]}`;
  const us = ds.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (us) {
    const yr = us[3].length === 2 ? '20' + us[3] : us[3];
    return `${yr}-${String(us[1]).padStart(2, '0')}-${String(us[2]).padStart(2, '0')}`;
  }
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

function normaliseRate(v, unit) {
  if (v === null || v === undefined || v === '') return null;
  const raw = String(v).trim();
  const hasPct = raw.includes('%');
  const n = parseFloat(raw.replace('%', '').replace(/,/g, ''));
  if (isNaN(n)) return null;
  if (hasPct) return n / 100;
  if (unit === 'percentage') return n / 100;
  if (unit === 'decimal_fraction') return n;
  return n > 1 ? n / 100 : n;
}

function getBenchmark(sector) { return BENCHMARKS[sector] || BENCHMARKS.general; }
function normaliseConsentBasis(raw) {
  if (!raw) return null;
  const lc = raw.toLowerCase().replace(/[-_ ]+/g, '_').trim();
  if (/^(direct_opt_in|explicit_consent|double_opt_in|confirmed_opt_in|opt_in|optin)$/.test(lc)) return 'direct_opt_in';
  if (/^(soft_opt_in|soft_optin|existing_customer|transactional)$/.test(lc)) return 'soft_opt_in';
  if (/^(legitimate_interest|li|legit_interest)$/.test(lc)) return 'legitimate_interest';
  if (/^(purchased|bought|rented|third_party_list|acquired)$/.test(lc)) return 'purchased';
  if (/^(partner|affiliate|shared|co_registration)$/.test(lc)) return 'partner';
  if (/^(mixed|multiple|various)$/.test(lc)) return 'mixed';
  return 'unknown';
}



// ── Performance layer: engagement benchmarks ─────────────────
const ENGAGEMENT_BENCHMARKS = {
  ecommerce: { openGood:0.25, openNormal:0.18, openConcern:0.12, openDamaged:0.08, clickGood:0.035, clickNormal:0.025, clickConcern:0.015, clickDamaged:0.008, ctoGood:0.18, ctoNormal:0.12, ctoConcern:0.08, ctoDamaged:0.05, openSource:'Klaviyo 400k campaigns 2024', clickSource:'Klaviyo 400k campaigns 2024' },
  b2b: { openGood:0.30, openNormal:0.22, openConcern:0.15, openDamaged:0.10, clickGood:0.04, clickNormal:0.03, clickConcern:0.018, clickDamaged:0.01, ctoGood:0.16, ctoNormal:0.11, ctoConcern:0.07, ctoDamaged:0.04, openSource:'GDMA 2024 + MailerLite 2025', clickSource:'GDMA 2024 + MailerLite 2025' },
  saas: { openGood:0.28, openNormal:0.20, openConcern:0.14, openDamaged:0.09, clickGood:0.035, clickNormal:0.025, clickConcern:0.015, clickDamaged:0.008, ctoGood:0.16, ctoNormal:0.11, ctoConcern:0.07, ctoDamaged:0.04, openSource:'GetResponse 2024 + GDMA 2024', clickSource:'GetResponse 2024 + GDMA 2024' },
  media: { openGood:0.32, openNormal:0.24, openConcern:0.16, openDamaged:0.10, clickGood:0.05, clickNormal:0.035, clickConcern:0.02, clickDamaged:0.01, ctoGood:0.18, ctoNormal:0.13, ctoConcern:0.08, ctoDamaged:0.05, openSource:'MailerLite 2025 + GDMA 2024', clickSource:'MailerLite 2025 + GDMA 2024' },
  finance: { openGood:0.33, openNormal:0.25, openConcern:0.18, openDamaged:0.12, clickGood:0.04, clickNormal:0.028, clickConcern:0.018, clickDamaged:0.01, ctoGood:0.15, ctoNormal:0.10, ctoConcern:0.06, ctoDamaged:0.04, openSource:'GDMA 2024', clickSource:'GDMA 2024' },
  health: { openGood:0.30, openNormal:0.22, openConcern:0.15, openDamaged:0.10, clickGood:0.035, clickNormal:0.025, clickConcern:0.015, clickDamaged:0.008, ctoGood:0.16, ctoNormal:0.11, ctoConcern:0.07, ctoDamaged:0.04, openSource:'GDMA 2024 + GetResponse 2024', clickSource:'GDMA 2024 + GetResponse 2024' },
  charity: { openGood:0.33, openNormal:0.25, openConcern:0.17, openDamaged:0.11, clickGood:0.045, clickNormal:0.032, clickConcern:0.02, clickDamaged:0.012, ctoGood:0.17, ctoNormal:0.12, ctoConcern:0.08, ctoDamaged:0.05, openSource:'DMA UK 2025', clickSource:'DMA UK 2025' },
  general: { openGood:0.28, openNormal:0.21, openConcern:0.14, openDamaged:0.09, clickGood:0.038, clickNormal:0.028, clickConcern:0.017, clickDamaged:0.009, ctoGood:0.16, ctoNormal:0.11, ctoConcern:0.07, ctoDamaged:0.04, openSource:'MailerLite 2025 + GDMA 2024', clickSource:'MailerLite 2025 + GDMA 2024' },
};
const DELIVERY_BENCHMARKS = { deliveryGood:0.98, deliveryNormal:0.95, deliveryConcern:0.90, bounceGood:0.005, bounceNormal:0.02, bounceConcern:0.05 };
function getEngagementBench(sector) { return ENGAGEMENT_BENCHMARKS[sector] || ENGAGEMENT_BENCHMARKS.general; }

function scoreEngagement(campaigns, sector) {
  const bench = getEngagementBench(sector);
  const result = { openRate:null, clickRate:null, ctoRate:null, deliveryRate:null, bounceRate:null, openBand:null, clickBand:null, ctoBand:null, deliveryBand:null, bounceBand:null, openTrend:null, clickTrend:null, deliveryTrend:null, openVsBenchmark:null, clickVsBenchmark:null, commercial:null, campaignPerformance:[] };
  if (!campaigns || !campaigns.length) return result;
  const withOpen=campaigns.filter(c=>c.open_rate!=null||c.open_count!=null), withClick=campaigns.filter(c=>c.click_rate!=null||c.click_count!=null), withDelivery=campaigns.filter(c=>c.delivered_count!=null||c.delivery_rate!=null), withBounce=campaigns.filter(c=>c.bounce_count!=null||c.bounce_rate!=null), withRevenue=campaigns.filter(c=>c.revenue!=null&&c.revenue>0), withCost=campaigns.filter(c=>c.cost!=null&&c.cost>0), withConversions=campaigns.filter(c=>c.conversions!=null);
  const getOpenRate=c=>c.open_rate!=null?c.open_rate:(c.open_count!=null&&c.volume_sent?c.open_count/c.volume_sent:null);
  const getClickRate=c=>c.click_rate!=null?c.click_rate:(c.click_count!=null&&c.volume_sent?c.click_count/c.volume_sent:null);
  const getDeliveryRate=c=>c.delivery_rate!=null?c.delivery_rate:(c.delivered_count!=null&&c.volume_sent?c.delivered_count/c.volume_sent:null);
  const getBounceRate=c=>c.bounce_rate!=null?c.bounce_rate:(c.bounce_count!=null&&c.volume_sent?c.bounce_count/c.volume_sent:null);
  if(withOpen.length){const rates=withOpen.map(getOpenRate).filter(r=>r!=null);if(rates.length){result.openRate=mean_arr(rates);result.openBand=result.openRate>=bench.openGood?'good':result.openRate>=bench.openNormal?'normal':result.openRate>=bench.openConcern?'concern':'damaged';result.openVsBenchmark=Math.round(((result.openRate-bench.openNormal)/bench.openNormal)*100);if(rates.length>=4){const recent=mean_arr(rates.slice(-3)),older=mean_arr(rates.slice(0,3)),delta=recent-older;result.openTrend=delta>0.02?'improving':delta<-0.02?'declining':'stable';}}}
  if(withClick.length){const rates=withClick.map(getClickRate).filter(r=>r!=null);if(rates.length){result.clickRate=mean_arr(rates);result.clickBand=result.clickRate>=bench.clickGood?'good':result.clickRate>=bench.clickNormal?'normal':result.clickRate>=bench.clickConcern?'concern':'damaged';result.clickVsBenchmark=Math.round(((result.clickRate-bench.clickNormal)/bench.clickNormal)*100);if(rates.length>=4){const recent=mean_arr(rates.slice(-3)),older=mean_arr(rates.slice(0,3)),delta=recent-older;result.clickTrend=delta>0.005?'improving':delta<-0.005?'declining':'stable';}}}
  if(result.openRate&&result.clickRate){result.ctoRate=result.clickRate/result.openRate;result.ctoBand=result.ctoRate>=bench.ctoGood?'good':result.ctoRate>=bench.ctoNormal?'normal':result.ctoRate>=bench.ctoConcern?'concern':'damaged';}
  if(withDelivery.length){const rates=withDelivery.map(getDeliveryRate).filter(r=>r!=null);if(rates.length){result.deliveryRate=mean_arr(rates);result.deliveryBand=result.deliveryRate>=DELIVERY_BENCHMARKS.deliveryGood?'good':result.deliveryRate>=DELIVERY_BENCHMARKS.deliveryNormal?'normal':result.deliveryRate>=DELIVERY_BENCHMARKS.deliveryConcern?'concern':'damaged';if(rates.length>=3){const delta=mean_arr(rates.slice(-2))-mean_arr(rates.slice(0,2));result.deliveryTrend=delta>0.005?'improving':delta<-0.005?'declining':'stable';}}}
  if(withBounce.length){const rates=withBounce.map(getBounceRate).filter(r=>r!=null);if(rates.length){result.bounceRate=mean_arr(rates);result.bounceBand=result.bounceRate<=DELIVERY_BENCHMARKS.bounceGood?'good':result.bounceRate<=DELIVERY_BENCHMARKS.bounceNormal?'normal':result.bounceRate<=DELIVERY_BENCHMARKS.bounceConcern?'concern':'damaged';}}
  if(withRevenue.length||withConversions.length){const c={},totalSent=campaigns.reduce((s,x)=>s+(x.volume_sent||0),0);if(withRevenue.length){const totalRevenue=withRevenue.reduce((s,x)=>s+(x.revenue||0),0);c.totalRevenue=totalRevenue;c.revenuePerRecipient=totalSent>0?totalRevenue/totalSent:0;c.revenuePerCampaign=totalRevenue/withRevenue.length;const totalOpens=campaigns.reduce((s,x)=>s+(x.open_count||0),0),totalClicks=campaigns.reduce((s,x)=>s+(x.click_count||0),0);if(totalOpens>0)c.revenuePerOpen=totalRevenue/totalOpens;if(totalClicks>0)c.revenuePerClick=totalRevenue/totalClicks;if(withRevenue.length>=3){const recent=mean_arr(withRevenue.slice(-2).map(x=>x.revenue||0)),older=mean_arr(withRevenue.slice(0,2).map(x=>x.revenue||0));c.revenueTrend=recent>older*1.1?'growing':recent<older*0.9?'declining':'stable';}}if(withCost.length&&withRevenue.length){const totalCost=withCost.reduce((s,x)=>s+(x.cost||0),0),totalRev=withRevenue.reduce((s,x)=>s+(x.revenue||0),0);c.totalCost=totalCost;c.roi=totalCost>0?totalRev/totalCost:null;c.costPerRecipient=totalSent>0?totalCost/totalSent:0;}if(withConversions.length){const totalConversions=withConversions.reduce((s,x)=>s+(x.conversions||0),0);c.totalConversions=totalConversions;c.conversionRate=totalSent>0?totalConversions/totalSent:0;}result.commercial=c;}
  result.campaignPerformance=campaigns.slice(-8).map(c=>({date:c.date,name:c.campaign_name||c.date,...(getOpenRate(c)!=null?{openRate:getOpenRate(c)}:{}),...(getClickRate(c)!=null?{clickRate:getClickRate(c)}:{}),...(getDeliveryRate(c)!=null?{deliveryRate:getDeliveryRate(c)}:{}),...(c.revenue!=null?{revenue:c.revenue}:{}),...(c.conversions!=null?{conversions:c.conversions}:{}),...(c.volume_sent?{volumeSent:c.volume_sent}:{})}));
  const bands=[result.openBand,result.clickBand,result.ctoBand].filter(Boolean),hasDamaged=bands.includes('damaged'),hasConcern=bands.includes('concern'),allGood=bands.length>0&&bands.every(b=>b==='good');
  if(hasDamaged){result.engagementVerdict='Engagement is significantly below UK benchmarks';result.engagementState='damaged';}else if(hasConcern){result.engagementVerdict='Engagement is below average for your sector';result.engagementState='concern';}else if(allGood){result.engagementVerdict='Engagement is strong — above UK benchmarks';result.engagementState='good';}else if(bands.length){result.engagementVerdict='Engagement is in line with UK benchmarks';result.engagementState='normal';}
  return result;
}

function benchmarkVerdict(unsubRate, bench) {
  if (unsubRate <= bench.unsubGood) return { label: 'Excellent', tier: 'good', pctVsBenchmark: null };
  if (unsubRate <= bench.unsubNormal) return { label: 'Normal', tier: 'normal', pctVsBenchmark: null };
  const pct = Math.round(((unsubRate - bench.unsubNormal) / bench.unsubNormal) * 100);
  if (unsubRate <= bench.unsubConcern) return { label: 'Above average', tier: 'concern', pctVsBenchmark: pct };
  if (unsubRate <= bench.unsubDamaged) return { label: 'High', tier: 'high', pctVsBenchmark: pct };
  return { label: 'Very high', tier: 'damaged', pctVsBenchmark: pct };
}

function calcSubscriberLoss(campaigns, bench) {
  let totalLost = 0;
  let totalDamagingCampaigns = 0;
  const breakdown = [];
  for (const c of campaigns) {
    if (!c.volume_sent) continue;
    const rate = c.unsubscribe_count / c.volume_sent;
    const benchRate = bench.unsubNormal;
    if (rate > benchRate) {
      const expectedUnsubs = Math.round(c.volume_sent * benchRate);
      const actualUnsubs = c.unsubscribe_count;
      const excess = actualUnsubs - expectedUnsubs;
      if (excess > 0) {
        totalLost += excess;
        totalDamagingCampaigns++;
        breakdown.push({ campaign: c.campaign_name || 'Campaign', date: c.date, excess, rate: r4(rate), benchRate });
      }
    }
  }
  return { totalExcessUnsubs: totalLost, damagingCampaigns: totalDamagingCampaigns, breakdown: breakdown.slice(-5) };
}

// ─────────────────────────────────────────────────────────────
// ALGORITHMS 1-7 + SEND WINDOW — unchanged from v7.4
// ─────────────────────────────────────────────────────────────
function algorithm1_fingerprint(campaigns, bench) {
  const n = campaigns.length;
  if (!n) return null;
  const unsubRates = campaigns.map(c => c.unsubscribe_count / Math.max(c.volume_sent || 1000, 1));
  const sorted = [...unsubRates].sort((a, b) => a - b);
  const lo = Math.floor(n * 0.2), hi = Math.ceil(n * 0.8);
  const trimmed = sorted.slice(lo, hi);
  const selfBaseline = trimmed.length ? mean_arr(trimmed) : bench.unsubNormal;
  const effectiveBaseline = Math.max(selfBaseline, bench.unsubGood);
  const openRates = campaigns.map(c => c.open_rate).filter(r => r !== null);
  const clickRates = campaigns.map(c => c.click_rate).filter(r => r !== null);
  const baselineOpen = openRates.length ? mean_arr(openRates) : null;
  const baselineClick = clickRates.length ? mean_arr(clickRates) : null;
  const mean_u = mean_arr(unsubRates);
  const variance = unsubRates.reduce((s, v) => s + Math.pow(v - mean_u, 2), 0) / n;
  const stddev = Math.sqrt(variance);
  const recentRates = unsubRates.slice(-3);
  const olderRates = unsubRates.slice(0, Math.max(3, Math.floor(n / 3)));
  const trendDelta = mean_arr(recentRates) - mean_arr(olderRates);
  let frequencyThreshold = 4;
  if (n >= 5) {
    const dates = campaigns.map(c => new Date(c.date));
    let bestFreq = 4;
    for (let i = 0; i < n; i++) {
      const windowEnd = dates[i];
      const windowStart = new Date(+windowEnd - 30 * 86400000);
      const inWindow = campaigns.filter(c => { const d = new Date(c.date); return d >= windowStart && d <= windowEnd; });
      if (inWindow.length >= 3) {
        const avgUnsub = mean_arr(inWindow.map(c => c.unsubscribe_count / Math.max(c.volume_sent || 1000, 1)));
        if (avgUnsub < effectiveBaseline * 1.2) bestFreq = inWindow.length;
      }
    }
    frequencyThreshold = bestFreq;
  }
  const typeGroups = {};
  for (const c of campaigns) {
    const type = c.campaign_type || 'Unknown';
    if (!typeGroups[type]) typeGroups[type] = [];
    typeGroups[type].push(c.unsubscribe_count / Math.max(c.volume_sent || 1000, 1));
  }
  const typeSensitivity = {};
  for (const [type, rates] of Object.entries(typeGroups)) { typeSensitivity[type] = r4(mean_arr(rates)); }
  return {
    selfBaseline: r4(selfBaseline), effectiveBaseline: r4(effectiveBaseline),
    benchmarkNormal: bench.unsubNormal, baselineOpenRate: baselineOpen !== null ? r4(baselineOpen) : null,
    baselineClickRate: baselineClick !== null ? r4(baselineClick) : null,
    unsubscribeStdDev: r4(stddev), trendDelta: r4(trendDelta),
    frequencyToleranceThreshold: Math.round(frequencyThreshold), campaignTypeSensitivity: typeSensitivity,
    recoveryHalfLife: 3, campaignCount: n, dataCompleteness: dataCompletenessScore(campaigns),
    vsBenchmark: benchmarkVerdict(mean_u, bench),
  };
}

function algorithm2_trustVelocity(campaigns, fingerprint) {
  const n = campaigns.length;
  if (n < 2) return { velocity: 0, direction: 'Stable', magnitude: 0 };
  const unsubRates = campaigns.map(c => c.unsubscribe_count / Math.max(c.volume_sent || 1000, 1));
  const stream1 = secondDerivative(unsubRates);
  const openRates = campaigns.map(c => c.open_rate).filter(r => r !== null);
  let stream2 = 0;
  if (openRates.length >= 3) {
    const deltas = openRates.slice(1).map((r, i) => r - openRates[i]);
    stream2 = mean_arr(deltas);
  }
  const complaintTotal = campaigns.reduce((s, c) => s + (c.complaint_count || 0), 0);
  const unsubTotal = campaigns.reduce((s, c) => s + (c.unsubscribe_count || 0), 0);
  const stream4 = complaintTotal > 0 ? -(complaintTotal * 50) / Math.max(unsubTotal, 1) : 0;
  const velocity = (stream1 * 0.45 + stream2 * 0.30 + stream4 * 0.25);
  let direction;
  if (velocity > 0.5) direction = 'Rapid decline';
  else if (velocity > 0.1) direction = 'Declining';
  else if (velocity < -0.1) direction = 'Improving';
  else direction = 'Stable';
  return { velocity: r4(velocity), direction, magnitude: r4(Math.abs(velocity)) };
}

function algorithm3_campaignImpact(campaign, allCampaigns, fingerprint, bench) {
  if (!fingerprint) return null;
  const volumeSent = campaign.volume_sent || 1000;
  const unsubRate = campaign.unsubscribe_count / volumeSent;
  const benchNormal = bench.unsubNormal;
  const selfBaseline = fingerprint.selfBaseline;
  const zBench = (unsubRate - benchNormal) / (bench.unsubNormal * 0.5 + 0.0001);
  const zSelf = fingerprint.unsubscribeStdDev > 0 ? (unsubRate - selfBaseline) / (fingerprint.unsubscribeStdDev + 0.0001) : 0;
  const zScore = zBench * 0.6 + zSelf * 0.4;
  const impactScore = -zScore;
  const expectedVsBench = Math.round(volumeSent * benchNormal);
  const excessUnsubs = Math.max(0, campaign.unsubscribe_count - expectedVsBench);
  let category, plainVerdict;
  if (impactScore > 0.8) { category = 'Built trust'; plainVerdict = `Below UK benchmark — your audience responded well to this.`; }
  else if (impactScore > 0.2) { category = 'Built trust'; plainVerdict = `Slightly below benchmark — mild positive signal.`; }
  else if (impactScore > -0.3) { category = 'Neutral'; plainVerdict = `Normal unsubscribe rate — within UK benchmark range (${(benchNormal * 100).toFixed(2)}%).`; }
  else if (impactScore > -1.0) { category = 'Caused fatigue'; plainVerdict = `Above UK benchmark${excessUnsubs > 0 ? ` — about ${excessUnsubs} more unsubscribes than expected` : ''}. Audience is signalling too much email.`; }
  else { category = 'Damaged'; plainVerdict = `Significantly above UK benchmark${excessUnsubs > 0 ? ` — ${excessUnsubs} more unsubscribes than expected` : ''}. This send hurt the relationship.`; }
  return { impactScore: r4(impactScore), zScore: r4(zScore), category, plainVerdict, unsubRate: r4(unsubRate), benchmarkRate: benchNormal, excessUnsubs, campaign_name: campaign.campaign_name, date: campaign.date };
}

function algorithm4_frequencyTolerance(campaigns, fingerprint) {
  if (!fingerprint) return { toleranceRemaining: 3, optimalNextSend: null, recommendedType: 'Newsletter' };
  const now = new Date();
  const thirtyDaysAgo = new Date(+now - 30 * 86400000);
  const recentCampaigns = campaigns.filter(c => new Date(c.date) >= thirtyDaysAgo);
  const threshold = fingerprint.frequencyToleranceThreshold || 4;
  const typeWeights = { 'Promotional': 1.5, 'Newsletter': 0.8, 'Re-engagement': 1.2, 'Transactional': 0.3 };
  const effectiveSends = recentCampaigns.reduce((s, c) => s + (typeWeights[c.campaign_type] || 1.0), 0);
  const toleranceRemaining = Math.max(0, Math.round(threshold - effectiveSends));
  const lastSend = campaigns.length ? new Date(campaigns[campaigns.length - 1].date) : now;
  const minGap = toleranceRemaining > 2 ? 3 : 10;
  const optDate = new Date(+lastSend + minGap * 86400000);
  const optimalNextSend = optDate.toISOString().slice(0, 10);
  let recommendedType = toleranceRemaining <= 1 ? 'Transactional' : toleranceRemaining <= 2 ? 'Newsletter' : 'Promotional';
  return { toleranceRemaining, optimalNextSend, recommendedType, recentSendCount: recentCampaigns.length, adjustedThreshold: threshold };
}

function algorithm5_sentimentInference(fingerprint, trustVelocity, freqTolerance, recentImpacts, capital, bench, sector) {
  const cap = capital || 0;
  if (!fingerprint) {
    return { state: 'Neutral', verdict: 'Upload your send history to get a diagnosis', statement: 'We need at least 3 campaigns to generate a meaningful diagnosis for this list.', action: 'Upload a CSV with date, list name, and unsubscribe count to get started.', statementCommercial: null, statementRegulatory: null, regulatoryNote: null, confidence: 0.3 };
  }
  const n = fingerprint.campaignCount;
  const direction = trustVelocity.direction;
  const tolerance = freqTolerance.toleranceRemaining;
  const recentDamage = recentImpacts.filter(i => i.category === 'Damaged' || i.category === 'Caused fatigue').length;
  const recentBuilt = recentImpacts.filter(i => i.category === 'Built trust').length;
  const baseConf = Math.min(0.5 + n * 0.04, 0.95);
  const avgUnsubRate = fingerprint.selfBaseline;
  const benchNormal = bench.unsubNormal;
  const benchGood = bench.unsubGood;
  const benchConcern = bench.unsubConcern;
  const benchDamaged = bench.unsubDamaged;
  const avgPct = (avgUnsubRate * 100).toFixed(2) + '%';
  const benchPct = (benchNormal * 100).toFixed(2) + '%';
  const vsBench = fingerprint.vsBenchmark;
  const aboveBenchBy = vsBench.pctVsBenchmark ? `${vsBench.pctVsBenchmark}% above the UK ${bench.label} benchmark` : null;
  const recoveryDays = Math.round((fingerprint.recoveryHalfLife || 3) * 7);

  const hasComplaints = recentImpacts.some(i => i._hasComplaints);
  if (hasComplaints && avgUnsubRate > benchConcern) {
    return { state: 'Complaint risk', verdict: 'Stop sending to this list now', statement: `This list is generating complaint signals with an average unsubscribe rate of ${avgPct} — well above the UK ${bench.label} benchmark of ${benchPct}. The ICO monitors exactly this pattern.`, action: 'Stop all promotional sends immediately. Run a re-permission campaign — anyone who does not re-consent should be suppressed.', statementCommercial: 'Audiences in complaint territory stop converting before they formally complain. Revenue from this list will be near zero until trust is rebuilt.', statementRegulatory: 'Complaint signals combined with above-benchmark unsubscribe rates is the pattern the ICO identifies before opening PECR Regulation 22 enforcement investigations.', regulatoryNote: 'This pattern is statistically associated with formal ICO complaints. The window to act without enforcement consequences is typically 30–60 days.', confidence: r2(Math.min(baseConf, 0.92)) };
  }
  if (avgUnsubRate > benchDamaged || (avgUnsubRate > benchConcern && direction === 'Rapid decline' && recentDamage >= 2)) {
    const capNote = cap < 0 ? 'The negative goodwill balance means this list has little to absorb further sends.' : 'Some positive goodwill remains — recovery is possible if you act now.';
    return { state: 'Damaged', verdict: 'This list needs a break from you', statement: `Average unsubscribe rate ${avgPct} — ${aboveBenchBy || `above the UK ${bench.label} benchmark of ${benchPct}`}. Recent sends are causing above-average audience exit.`, action: `Pause all promotional sends for at least ${recoveryDays} days. One low-key value newsletter only. Return to promotional sends only after unsubscribes drop back below ${benchPct}.`, statementCommercial: `You have approximately ${recoveryDays} days before this list becomes effectively unreachable for promotional sends. ${capNote}`, statementRegulatory: null, regulatoryNote: null, confidence: r2(Math.min(baseConf, 0.88)) };
  }
  if (avgUnsubRate > benchNormal && tolerance <= 1 && direction !== 'Improving') {
    return { state: 'Fatigue building', verdict: "You're sending too much to this list", statement: `Average unsubscribe rate ${avgPct} vs UK ${bench.label} benchmark of ${benchPct}. You've sent ${freqTolerance.recentSendCount} campaigns in the last 30 days and frequency tolerance is almost gone. The next promotional send is likely to push this above ${(benchConcern * 100).toFixed(2)}%.`, action: `No promotional sends this month. Maximum one newsletter. Give this list a ${recoveryDays}-day gap before any commercial content.`, statementCommercial: 'Fatigued audiences stop opening before they unsubscribe. Open rates will continue dropping even if you reduce frequency — the damage takes 3–4 weeks to reverse.', statementRegulatory: 'High frequency combined with above-benchmark unsubscribes is the pattern the ICO uses to challenge legitimate interest bases under PECR. Your audience is signalling the contact is no longer welcome.', regulatoryNote: cap < -20 ? 'With negative goodwill and rising unsubscribes, your send history would struggle to pass an ICO legitimate interest balance test if reviewed.' : null, confidence: r2(Math.min(baseConf, 0.85)) };
  }
  if (avgUnsubRate > benchNormal && direction === 'Declining') {
    return { state: 'Cooling', verdict: 'This list is losing interest', statement: `Unsubscribes trending up across your last ${Math.min(n, 6)} campaigns. Average ${avgPct} — ${aboveBenchBy || `above UK ${bench.label} benchmark of ${benchPct}`}. You still have ${tolerance} send${tolerance !== 1 ? 's' : ''} of tolerance, but the trend is against you.`, action: 'Try a preference-update email — ask them what they want to hear about. One re-engagement send before resuming your normal schedule.', statementCommercial: 'Cooling audiences convert at a fraction of their peak rate. Sending more will accelerate the decline — the opportunity is to reverse it now while they are still reachable.', statementRegulatory: null, regulatoryNote: null, confidence: r2(Math.min(baseConf, 0.78)) };
  }
  if (avgUnsubRate <= benchGood && direction === 'Improving' && tolerance >= 3 && recentBuilt >= 2) {
    return { state: 'Peak receptiveness', verdict: 'Best window to send — act this week', statement: `Average unsubscribe rate ${avgPct} — well below the UK ${bench.label} benchmark of ${benchPct}. ${recentBuilt} recent sends built trust. You have ${tolerance} sends of remaining tolerance. This is your best window.`, action: 'Send your highest-value promotional or product announcement now. This window typically lasts 2–3 weeks before tolerance starts narrowing.', statementCommercial: 'Peak-receptiveness audiences convert at measurably higher rates than normal. A promotional campaign sent now will outperform the same campaign sent in 2 weeks.', statementRegulatory: null, regulatoryNote: null, confidence: r2(Math.min(baseConf, 0.88)) };
  }
  if ((direction === 'Improving' || direction === 'Stable') && recentDamage >= 1 && recentBuilt >= 1) {
    const conf = r2(Math.min(baseConf, 0.78));
    if (cap >= 40) return { state: 'Recovering', verdict: 'Recovering well — one more careful send', statement: `Recent damage is reversing. Average unsub rate ${avgPct} vs benchmark ${benchPct}. Strong goodwill (+${cap.toFixed(0)}/100) is cushioning the recovery.`, action: `Send one value-first newsletter — no promotional content. If unsubscribes stay below ${benchPct}, resume normal sending in ${Math.round(recoveryDays * 0.6)} days.`, statementCommercial: 'High goodwill means this audience is more forgiving than their recent numbers suggest. A well-timed value send could accelerate recovery.', statementRegulatory: null, regulatoryNote: null, confidence: conf };
    if (cap >= 10) return { state: 'Recovering', verdict: 'Recovering — handle with care', statement: `Early signs of recovery after recent damage. Average unsub rate ${avgPct} vs benchmark ${benchPct}. Goodwill (+${cap.toFixed(0)}/100) is moderate — another poor send would reverse progress.`, action: `High-value sends only for the next ${recoveryDays} days. No promotional campaigns. Monitor every send — if unsubscribes exceed ${(benchConcern * 100).toFixed(2)}% stop immediately.`, statementCommercial: 'Revenue will return, but slowly. One badly timed promotional send now could push this list back into damaged territory.', statementRegulatory: null, regulatoryNote: null, confidence: conf };
    return { state: 'Recovering', verdict: 'Fragile recovery — do not send yet', statement: `Mathematical recovery signs present but goodwill (${cap.toFixed(0)}/100) is too low to risk a send. Average unsub rate ${avgPct} vs benchmark ${benchPct}.`, action: `Do not send anything for at least ${recoveryDays} days. Rebuild goodwill with 3–4 positive sends before attempting any promotional campaign.`, statementCommercial: 'Low-goodwill recoveries are fragile. This list needs more positive campaign history before it will convert at normal rates.', statementRegulatory: cap < 0 ? 'Negative goodwill combined with recent damage is a pattern the ICO and ASA would note as evidence of repeated audience harm if reviewing your send history.' : null, regulatoryNote: null, confidence: r2(conf * 0.9) };
  }
  if (avgUnsubRate <= benchNormal && direction !== 'Declining') {
    const capCtx = cap >= 30 ? `Strong goodwill (+${cap.toFixed(0)}/100).` : cap >= 10 ? `Positive goodwill (+${cap.toFixed(0)}/100).` : 'Goodwill is neutral.';
    return { state: 'Healthy', verdict: 'Looking good — proceed as planned', statement: `Average unsubscribe rate ${avgPct} is at or below the UK ${bench.label} benchmark of ${benchPct}. ${capCtx} No concerning trends detected.`, action: 'Proceed with your planned campaign. Monitor unsubscribes on the next send — flag if they exceed the benchmark.', statementCommercial: 'A healthy list converts at predictable rates. Maintain current frequency and content quality.', statementRegulatory: null, regulatoryNote: null, confidence: r2(Math.min(baseConf, 0.80)) };
  }
  const capNote = cap > 20 ? `Goodwill is positive (+${cap.toFixed(0)}/100).` : cap < -10 ? `Goodwill is negative (${cap.toFixed(0)}/100) — worth reviewing recent performance before sending.` : 'Goodwill is neutral.';
  return { state: 'Neutral', verdict: 'No strong signals — proceed normally', statement: `Average unsubscribe rate ${avgPct} vs UK ${bench.label} benchmark of ${benchPct}. ${capNote} No strong trend in either direction after ${n} campaign${n !== 1 ? 's' : ''}.`, action: 'Proceed with your planned campaign. Monitor unsubscribes on the next send.', statementCommercial: 'Neutral state means sends will perform at your historical average rates.', statementRegulatory: null, regulatoryNote: null, confidence: r2(Math.min(baseConf, 0.65)) };
}

function algorithm6_predictiveSend(segment, campaignType, sendDate, fingerprint, trustVelocity, freqTolerance, bench) {
  if (!fingerprint) return { verdict: 'Amber', confidence: 0.5, reason: 'Not enough historical data to predict impact. Proceed cautiously.', alternatives: [], predictedUnsubRange: null };

  if (fingerprint.selfBaseline > IMPLAUSIBLE_BASELINE_THRESHOLD) {
    return {
      verdict: 'Red',
      confidence: 0.99,
      reason: `Baseline unsubscribe rate for this list is ${(fingerprint.selfBaseline * 100).toFixed(1)}% — implausibly high. This almost always means your unsubscribe-rate column was interpreted in the wrong unit at upload. Re-check the mapping (was 0.22 meant as 22% or 0.22%?) before running a pre-send check.`,
      alternatives: [],
      predictedUnsubRange: null,
      mappingIssue: true,
    };
  }

  const baseline = fingerprint.effectiveBaseline;
  const stddev = fingerprint.unsubscribeStdDev || baseline * 0.3;
  const typeWeights = { 'Promotional': 1.5, 'Newsletter': 0.8, 'Re-engagement': 1.3, 'Transactional': 0.3 };
  const typeMultiplier = typeWeights[campaignType] || 1.0;
  const velAdjust = 1 + trustVelocity.velocity * 0.3;
  const expectedRate = baseline * typeMultiplier * Math.max(0.5, velAdjust);
  const results = [];
  for (let i = 0; i < 1000; i++) results.push(Math.max(0, expectedRate + gaussianRandom(0, stddev)));
  results.sort((a, b) => a - b);
  const p10 = results[100], p50 = results[500], p90 = results[900];
  const spikeProb = results.filter(r => r > bench.unsubConcern).length / 1000;
  const benchNormal = bench.unsubNormal;
  let verdict, reason, confidence;
  if (spikeProb < 0.15 && freqTolerance.toleranceRemaining > 1 && p50 <= benchNormal) { verdict = 'Green'; reason = `Low risk. Predicted unsubscribe rate ${(p50 * 100).toFixed(2)}%–${(p90 * 100).toFixed(2)}% — within UK ${bench.label} benchmark range (${(benchNormal * 100).toFixed(2)}%).`; confidence = r2(0.85 - spikeProb); }
  else if (spikeProb < 0.4 || freqTolerance.toleranceRemaining === 1) { verdict = 'Amber'; reason = `Moderate risk. ${Math.round(spikeProb * 100)}% chance of exceeding UK benchmark. Predicted rate ${(p50 * 100).toFixed(2)}% vs benchmark ${(benchNormal * 100).toFixed(2)}%.`; confidence = r2(0.7 - spikeProb * 0.3); }
  else { verdict = 'Red'; reason = `High risk. ${Math.round(spikeProb * 100)}% chance of exceeding UK concern threshold. Current list state is not ready for a ${campaignType} send.`; confidence = r2(0.9 - spikeProb * 0.2); }
  const alternatives = [];
  if (verdict !== 'Green') {
    const safestType = freqTolerance.recommendedType;
    if (safestType !== campaignType) alternatives.push({ change: `Switch to ${safestType}`, reason: `${safestType} sends have lower unsubscribe impact for this list right now.` });
    alternatives.push({ change: `Send on ${freqTolerance.optimalNextSend} instead`, reason: 'Waiting for the tolerance window to recover would reduce spike probability.' });
    alternatives.push({ change: 'Test with 30% of the list first', reason: 'A smaller test send lets you measure response before committing the full list.' });
  }
  return { verdict, confidence, reason, predictedUnsubRange: { low: r4(p10), mid: r4(p50), high: r4(p90) }, spikeProb: r2(spikeProb), benchmarkRate: benchNormal, alternatives };
}

function algorithm7_relationshipCapital(campaigns, fingerprint, bench) {
  if (!fingerprint || !campaigns.length) return 0;
  const decayHalfLife = 60;
  const now = new Date();
  const benchNormal = bench.unsubNormal;
  const isNewSegment = campaigns.length < 3;
  let capital = isNewSegment ? 20 : 0;
  for (const c of campaigns) {
    const daysAgo = (+now - new Date(c.date)) / 86400000;
    const decayFactor = Math.pow(0.5, daysAgo / decayHalfLife);
    const rate = c.unsubscribe_count / Math.max(c.volume_sent || 1000, 1);
    const impactRaw = (benchNormal - rate) / (benchNormal + 0.001) * 20;
    const recoveryBonus = capital < -20 && impactRaw > 0 ? impactRaw * 0.5 : 0;
    capital += (impactRaw + recoveryBonus) * decayFactor;
    capital = sigmoidBound(capital, 100);
  }
  return r2(Math.max(-100, Math.min(100, capital)));
}

function computeSendWindow(campaigns, fingerprint, freqTolerance, sentiment, capital, bench) {
  if (!fingerprint || !campaigns.length) {
    return { earliestSafeDate: null, avoidUntil: null, optimalWindow: null, windowType: 'unknown', recommendedType: 'Newsletter', reasoning: 'Not enough send history to project a window.', dayScores: [] };
  }
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const projectionDays = 30;
  const threshold = fingerprint.frequencyToleranceThreshold || 4;
  const typeWeights = { 'Promotional': 1.5, 'Newsletter': 0.8, 'Re-engagement': 1.2, 'Transactional': 0.3, 'Unknown': 1.0 };
  const state = sentiment?.state || 'Neutral';
  const cap = capital || 0;
  const recoveryHalfLife = fingerprint.recoveryHalfLife || 3;
  const recoveryDays = Math.round(recoveryHalfLife * 7);
  let noSendFloor;
  if (state === 'Complaint risk') noSendFloor = Math.max(recoveryDays, 30);
  else if (state === 'Damaged')   noSendFloor = recoveryDays;
  else if (state === 'Fatigue building') noSendFloor = 14;
  else if (state === 'Recovering') noSendFloor = cap >= 40 ? 3 : cap >= 10 ? 7 : 14;
  else if (state === 'Cooling')    noSendFloor = 3;
  else                             noSendFloor = 0;

  const dayScores = [];
  for (let d = 0; d < projectionDays; d++) {
    const day = new Date(+today + d * 86400000);
    const dayIso = day.toISOString().slice(0, 10);
    const windowStart = new Date(+day - 30 * 86400000);
    const inWindow = campaigns.filter(c => { const cd = new Date(c.date); return cd >= windowStart && cd <= day; });
    const effectiveSends = inWindow.reduce((s, c) => s + (typeWeights[c.campaign_type] || 1.0), 0);
    const toleranceAt = Math.max(0, threshold - effectiveSends);
    let score;
    if (d < noSendFloor) score = 0;
    else if (toleranceAt < 1) score = 0;
    else if (state === 'Peak receptiveness' && toleranceAt >= 3) score = 3;
    else if (state === 'Healthy' && toleranceAt >= 3) score = 3;
    else if (state === 'Healthy' && toleranceAt >= 2) score = 2;
    else if (state === 'Peak receptiveness' && toleranceAt >= 2) score = 2;
    else if (toleranceAt >= 2) score = 2;
    else score = 1;
    dayScores.push({ date: dayIso, score, tolerance: toleranceAt });
  }

  const earliestSafe = dayScores.find(d => d.score >= 2);
  const earliestSafeDate = earliestSafe?.date || null;
  let avoidUntil = null;
  if (dayScores[0]?.score === 0 && earliestSafeDate) avoidUntil = earliestSafeDate;

  let bestStart = null, bestEnd = null, bestLen = 0, bestHasPeak = false;
  let curStart = null, curLen = 0, curHasPeak = false;
  for (let i = 0; i < dayScores.length; i++) {
    if (dayScores[i].score >= 2) {
      if (curStart === null) { curStart = i; curLen = 0; curHasPeak = false; }
      curLen++;
      if (dayScores[i].score >= 3) curHasPeak = true;
      const better = (curHasPeak && !bestHasPeak) || (curHasPeak === bestHasPeak && curLen > bestLen);
      if (better) { bestStart = curStart; bestEnd = i; bestLen = curLen; bestHasPeak = curHasPeak; }
    } else { curStart = null; curLen = 0; curHasPeak = false; }
  }
  const optimalWindow = bestStart !== null ? { start: dayScores[bestStart].date, end: dayScores[bestEnd].date, days: bestLen, hasPeak: bestHasPeak } : null;

  let windowType;
  if (!earliestSafeDate) windowType = 'avoid';
  else if (optimalWindow?.hasPeak) windowType = 'peak';
  else if (optimalWindow && optimalWindow.days >= 5) windowType = 'good';
  else if (earliestSafeDate) windowType = 'cautious';
  else windowType = 'avoid';

  const recType = freqTolerance.recommendedType || 'Newsletter';
  let reasoning;
  if (windowType === 'peak') reasoning = `${optimalWindow.days}-day optimal window — list is receptive and tolerance is well-recovered. ${recType} sends can go now.`;
  else if (windowType === 'good') reasoning = `Safe ${optimalWindow.days}-day send window — no active damage signals and tolerance is intact.`;
  else if (windowType === 'cautious') reasoning = `Earliest safe send is ${earliestSafeDate}. List tolerance is tight — send one ${recType.toLowerCase()} and monitor unsub rate.`;
  else reasoning = `No safe send window in the next ${projectionDays} days. List needs longer recovery before any commercial send.`;

  return { earliestSafeDate, avoidUntil, optimalWindow, windowType, recommendedType: recType, reasoning, dayScores: dayScores.map(d => ({ date: d.date, score: d.score })) };
}

function runAlgorithms(campaigns, sector = 'general') {
  const bench = getBenchmark(sector);
  const fingerprint = algorithm1_fingerprint(campaigns, bench);
  const trustVelocity = algorithm2_trustVelocity(campaigns, fingerprint);
  const freqTolerance = algorithm4_frequencyTolerance(campaigns, fingerprint);
  const impacts = campaigns.map(c => algorithm3_campaignImpact(c, campaigns, fingerprint, bench) || null).filter(Boolean);
  const capital = algorithm7_relationshipCapital(campaigns, fingerprint, bench);
  const sentiment = algorithm5_sentimentInference(fingerprint, trustVelocity, freqTolerance, impacts, capital, bench, sector);
  const subscriberLoss = calcSubscriberLoss(campaigns, bench);
  const sendWindow = computeSendWindow(campaigns, fingerprint, freqTolerance, sentiment, capital, bench);
  const engagement = scoreEngagement(campaigns, sector);
  const hasOpenRates = campaigns.some(c => c.open_rate !== null);
  const hasClickRates = campaigns.some(c => c.click_rate !== null);
  const hasComplaints = campaigns.some(c => c.complaint_count !== null && c.complaint_count > 0);
  const hasSendHistory = campaigns.some(c => c.volume_sent !== null);
  let dataQuality = 'Minimal';
  if (hasSendHistory && hasOpenRates) dataQuality = 'Partial';
  if (hasSendHistory && hasOpenRates && hasClickRates && hasComplaints) dataQuality = 'Full';
  const missingData = [];
  const hasUnsubData = campaigns.some(c => c.unsubscribe_count !== null && c.unsubscribe_count !== undefined);
  if (!hasUnsubData) missingData.push({ field: 'Unsubscribes', message: 'Unsubscribe data was not included in this export, so unsubscribe-rate and subscriber-loss findings are omitted rather than estimated.' });
  if (!hasSendHistory) missingData.push({ field: 'Volume sent', message: 'Add volume sent per campaign and we can calculate exactly how many subscribers you\'re losing above the UK benchmark.' });
  if (!hasOpenRates) missingData.push({ field: 'Open rates', message: 'Add open rates to build a full engagement decay curve and compare against UK sector benchmarks.' });
  if (!hasComplaints) missingData.push({ field: 'Spam complaints', message: 'Complaints carry 50× the weight of an unsubscribe. Adding them makes the Trust Velocity score significantly more accurate.' });
  return { fingerprint, trustVelocity, freqTolerance, sentiment, capital, sendWindow, impacts: impacts.slice(-10), dataQuality, missingData, subscriberLoss, engagement, bench: { label: bench.label, unsubNormal: bench.unsubNormal, unsubGood: bench.unsubGood, unsubConcern: bench.unsubConcern, unsubDamaged: bench.unsubDamaged, openNormal: bench.openNormal, clickNormal: bench.clickNormal, source: bench.source }, sector };
}

function buildSegmentData(campaigns) {
  const bySegment = {};
  for (const c of campaigns) {
    const seg = c.segment || 'Default';
    if (!bySegment[seg]) bySegment[seg] = [];
    bySegment[seg].push(c);
  }
  for (const seg of Object.keys(bySegment)) { bySegment[seg].sort((a, b) => new Date(a.date) - new Date(b.date)); }
  return bySegment;
}

async function generateFixes(userId, segmentName, sentiment, sourceRecordId) {
  const fixes = [];
  const { state, confidence, regulatoryNote } = sentiment;
  if (state === 'Complaint risk' && confidence >= 0.7) fixes.push({ fixType: 'consent_missing', description: `Audience Read — ${segmentName}: Complaint risk detected. ${sentiment.statement}`.trim(), severity: 'critical' });
  if (state === 'Fatigue building' && confidence >= 0.7) fixes.push({ fixType: 'legitimate_interest_abuse', description: `Audience Read — ${segmentName}: Send frequency above UK benchmark is building fatigue. ${regulatoryNote || ''}`.trim(), severity: 'high' });
  if (state === 'Damaged' && confidence >= 0.7) fixes.push({ fixType: 'data_quality', description: `Audience Read — ${segmentName}: Campaign damage detected. Unsubscribe rate significantly above UK benchmark.`.trim(), severity: 'medium' });
  for (const fix of fixes) {
    try {
      await fetch(`${APP_URL}/api/generate-fix`, { method: 'POST', headers: internalHeaders(), body: JSON.stringify({ userId, fixType: fix.fixType, description: fix.description, tool: 'Audience Read', severity: fix.severity, sourceRecordId: sourceRecordId || null }) });
    } catch (err) { console.error(`generate-fix failed for ${fix.fixType} (${segmentName}):`, err); }
  }
}

// ─────────────────────────────────────────────────────────────
// STATE-TRANSITION ALERTS — v7.5, unchanged
// ─────────────────────────────────────────────────────────────
async function maybeFireTransitionAlert(userId, segmentName, priorState, newState, sentiment) {
  if (!priorState || priorState === newState) return;
  const priorRank = STATE_RANK[priorState] != null ? STATE_RANK[priorState] : 5;
  const newRank   = STATE_RANK[newState]   != null ? STATE_RANK[newState]   : 5;
  if (newRank >= priorRank) return;
  if (newRank > STATE_RANK['Cooling']) return;

  const severe    = ['Damaged', 'Complaint risk'].includes(newState);
  const alertType = severe ? 'audience_damaged' : 'segment_state_change';

  try {
    await fetch(`${APP_URL}/api/data?action=send-alert`, {
      method:  'POST',
      headers: internalHeaders(),
      body: JSON.stringify({
        userId,
        alertType,
        segmentName,
        previousState:  priorState,
        sentimentState: newState,
        regulatoryNote: sentiment?.regulatoryNote || null,
      }),
    });
  } catch (err) {
    console.error('transition alert failed (non-fatal):', err);
  }
}

// ─────────────────────────────────────────────────────────────
// UPSERT SEGMENT — v7.5, unchanged
// ─────────────────────────────────────────────────────────────
async function upsertSegment(userId, segmentName, data) {
  const records = await atGet(
    'Audience_Read_Segments',
    `AND({UserID}="${userId}",{SegmentName}="${segmentName}")`,
    '', 1
  );
  const priorState = records.length ? (records[0].fields.SentimentState || null) : null;
  const newState   = data.sentiment.state;
  const isNew      = !records.length;

  const fields = {
    UserID: userId,
    SegmentName: segmentName,
    FingerprintJSON: JSON.stringify(data.fingerprint),
    TrustVelocity: data.trustVelocity.velocity,
    TrustVelocityDirection: data.trustVelocity.direction,
    RelationshipCapital: data.relationshipCapital,
    FrequencyTolerance: data.freqTolerance.toleranceRemaining,
    OptimalNextSendDate: data.freqTolerance.optimalNextSend,
    SentimentState: newState,
    PreviousState: priorState,
    SentimentConfidence: data.sentiment.confidence,
    LastUpdated: new Date().toISOString().slice(0, 10),
    CampaignCount: data.fingerprint?.campaignCount || 0,
    DataQuality: data.dataQuality,
    Sector: data.sector || 'general',
    EstimatedExposure: data.exposure?.totalExposure || null,
    EstimatedValue: data.exposure?.estimatedValue || null,
    RecoverableValue: data.exposure?.recoverableValue || null,
    NarrativeJson: data.narrative || null,
  };

  let recordId;
  if (records.length) {
    await atPatch('Audience_Read_Segments', records[0].id, fields);
    recordId = records[0].id;
  } else {
    const created = await atCreate('Audience_Read_Segments', fields);
    recordId = created?.id;
  }
  return { priorState, newState, isNew, recordId };
}

function campaignFields(userId, segmentName, campaign, impact) {
  return { UserID: userId, SegmentName: segmentName, CampaignName: campaign.campaign_name || 'Campaign', CampaignType: campaign.campaign_type || null, SendDate: campaign.date, VolumeSent: campaign.volume_sent || null, UnsubscribeCount: campaign.unsubscribe_count || 0, OpenRate: campaign.open_rate || null, ClickRate: campaign.click_rate || null, ComplaintCount: campaign.complaint_count ?? null, ImpactScore: impact?.impactScore || null, ImpactCategory: impact?.category || null, ImpactReason: impact?.plainVerdict || null, RecoveryDaysEstimated: null, UnsubRate: impact?.unsubRate || null, ExcessUnsubs: impact?.excessUnsubs || null, Revenue: campaign.revenue || null, Channel: campaign.channel || null, ConsentBasis: campaign.consent_basis || null, DeliveryRate: campaign.delivery_rate || null, BounceRate: campaign.bounce_rate || null };
}
// v8.0: counts the reveals need. Saved when the fields exist in Airtable
// (see the review doc); if they don't, the save quietly falls back.
const EXTRA_CAMPAIGN_FIELDS = c => ({ BounceCount: c.bounce_count ?? null, DeliveredCount: c.delivered_count ?? null, OpenCount: c.open_count ?? null, ClickCount: c.click_count ?? null, Cost: c.cost ?? null, Conversions: c.conversions ?? null });
let extraCampaignFieldsOk = true;
const campaignKey = (segment, c) => `${segment || 'Default'}|${c.date}|${(c.campaign_name || 'Campaign').toLowerCase()}`;

async function saveCampaign(userId, segmentName, campaign, impact) {
  await saveCampaigns(userId, segmentName, [{ campaign, impact }]);
}

// Batches of 10 (Airtable's limit per request), skipping sends already stored
async function saveCampaigns(userId, segmentName, items, existingKeys = new Set()) {
  const fresh = items.filter(({ campaign }) => !existingKeys.has(campaignKey(segmentName, campaign)));
  for (let i = 0; i < fresh.length; i += 10) {
    const batch = fresh.slice(i, i + 10);
    const build = withExtra => batch.map(({ campaign, impact }) => ({ fields: Object.fromEntries(Object.entries({ ...campaignFields(userId, segmentName, campaign, impact), ...(withExtra ? EXTRA_CAMPAIGN_FIELDS(campaign) : {}) }).filter(([, v]) => v !== null && v !== undefined)) }));
    let r = await fetch(`${AT_BASE}/Audience_Read_Campaigns`, { method: 'POST', headers: AT_HEADERS(), body: JSON.stringify({ records: build(extraCampaignFieldsOk) }) });
    if (!r.ok && extraCampaignFieldsOk) {
      const body = await r.text();
      if (/UNKNOWN_FIELD_NAME/.test(body)) {
        extraCampaignFieldsOk = false;
        r = await fetch(`${AT_BASE}/Audience_Read_Campaigns`, { method: 'POST', headers: AT_HEADERS(), body: JSON.stringify({ records: build(false) }) });
      } else throw new Error(`Airtable POST Audience_Read_Campaigns failed: ${r.status} — ${body}`);
    }
    if (!r.ok) throw new Error(`Airtable POST Audience_Read_Campaigns failed: ${r.status} — ${await r.text()}`);
    batch.forEach(({ campaign }) => existingKeys.add(campaignKey(segmentName, campaign)));
  }
  return fresh.length;
}

// Newest 1,000 sends, oldest first. Pages through Airtable (100 per page).
async function loadCampaigns(userId) {
  const records = [];
  let offset = null;
  do {
    let url = `${AT_BASE}/Audience_Read_Campaigns?pageSize=100&filterByFormula=${encodeURIComponent(`{UserID}="${userId}"`)}&sort[0][field]=SendDate&sort[0][direction]=desc`;
    if (offset) url += `&offset=${encodeURIComponent(offset)}`;
    const r = await fetch(url, { headers: AT_HEADERS() });
    if (!r.ok) throw new Error(`Airtable GET Audience_Read_Campaigns failed: ${r.status}`);
    const j = await r.json();
    records.push(...(j.records || []));
    offset = j.offset || null;
  } while (offset && records.length < 1000);
  const seen = new Set();
  return records.reverse().map(r => ({ segment: r.fields.SegmentName, campaign_name: r.fields.CampaignName, campaign_type: r.fields.CampaignType, date: r.fields.SendDate, volume_sent: r.fields.VolumeSent || null, unsubscribe_count: r.fields.UnsubscribeCount || 0, open_rate: r.fields.OpenRate || null, click_rate: r.fields.ClickRate || null, complaint_count: r.fields.ComplaintCount ?? null, revenue: r.fields.Revenue || null, cost: r.fields.Cost || null, conversions: r.fields.Conversions || null, open_count: r.fields.OpenCount || null, click_count: r.fields.ClickCount || null, delivered_count: r.fields.DeliveredCount || null, bounce_count: r.fields.BounceCount || null, channel: r.fields.Channel || null, consent_basis: r.fields.ConsentBasis || null, delivery_rate: r.fields.DeliveryRate || null, bounce_rate: r.fields.BounceRate || null }))
    // Earlier versions saved a send again on every re-upload
    .filter(c => { const k = campaignKey(c.segment, c); if (seen.has(k)) return false; seen.add(k); return true; });
}

// Consent that lapses before Black Friday, from the latest List Intelligence check
async function loadListIntelPeak(userId) {
  try {
    const recs = await atGet('List_Intelligence_Checks', `{UserID}="${userId}"`, 'sort[0][field]=CheckDate&sort[0][direction]=desc', 5);
    let lapse = 0, found = false;
    const seenLists = new Set();
    for (const r of recs) {
      const name = r.fields.ListName || 'Main list';
      if (seenLists.has(name)) continue;
      seenLists.add(name);
      let res = null; try { res = JSON.parse(r.fields.Results || 'null'); } catch {}
      const p = res?.insights?.peak;
      if (p) { lapse += p.lapseBeforePeak || 0; found = true; }
    }
    return found ? { lapseBeforePeak: lapse } : null;
  } catch { return null; }
}

async function snapshotSegment(userId, segmentName, data) {
  await atCreate('Audience_Read_Snapshots', { UserID: userId, SegmentName: segmentName, SnapshotDate: new Date().toISOString().slice(0, 10), SnapshotTimestamp: new Date().toISOString(), State: data.sentiment?.state || 'Neutral', Capital: data.capital != null ? data.capital : (data.relationshipCapital || 0), AvgUnsubRate: data.fingerprint?.selfBaseline || null, ExcessUnsubs: data.subscriberLoss?.totalExcessUnsubs || 0, CampaignCount: data.fingerprint?.campaignCount || 0, Sector: data.sector || 'general', EstimatedExposure: data.exposure?.totalExposure || null });
}

async function getSnapshotsBySegment(userId) {
  const records = await atGet('Audience_Read_Snapshots', `{UserID}="${userId}"`, 'sort[0][field]=SnapshotTimestamp&sort[0][direction]=desc', 200);
  const bySeg = {};
  for (const r of records) {
    const seg = r.fields.SegmentName;
    if (!seg) continue;
    if (!bySeg[seg]) bySeg[seg] = [];
    bySeg[seg].push({ date: r.fields.SnapshotDate, timestamp: r.fields.SnapshotTimestamp || r.fields.SnapshotDate, state: r.fields.State || 'Neutral', capital: r.fields.Capital != null ? r.fields.Capital : 0, avgUnsubRate: r.fields.AvgUnsubRate != null ? r.fields.AvgUnsubRate : null, excessUnsubs: r.fields.ExcessUnsubs != null ? r.fields.ExcessUnsubs : 0, campaignCount: r.fields.CampaignCount || 0 });
  }
  return bySeg;
}

function daysBetween(aIso, bIso) {
  if (!aIso || !bIso) return null;
  const a = new Date(aIso), b = new Date(bIso);
  if (isNaN(a) || isNaN(b)) return null;
  return Math.abs(Math.round((a - b) / 86400000));
}

function buildChangeComparison(currentMap, priorMap) {
  const segments = [];
  let improved = 0, worsened = 0, unchanged = 0, brandNew = 0;
  for (const seg of Object.keys(currentMap)) {
    const cur = currentMap[seg];
    const prev = priorMap[seg] || null;
    if (!prev) { brandNew++; segments.push({ segment: seg, isNew: true, currentState: cur.state, previousState: null, stateChanged: false, direction: 'new', capitalDelta: null, avgUnsubRateDelta: null, excessUnsubsDelta: null, daysSincePrevious: null }); continue; }
    const curRank = STATE_RANK[cur.state] != null ? STATE_RANK[cur.state] : 5;
    const prevRank = STATE_RANK[prev.state] != null ? STATE_RANK[prev.state] : 5;
    const stateChanged = cur.state !== prev.state;
    let direction = 'same';
    if (stateChanged) direction = curRank > prevRank ? 'improved' : 'worsened';
    const capitalDelta = (cur.capital != null && prev.capital != null) ? r2(cur.capital - prev.capital) : null;
    const avgUnsubRateDelta = (cur.avgUnsubRate != null && prev.avgUnsubRate != null) ? r4(cur.avgUnsubRate - prev.avgUnsubRate) : null;
    const excessUnsubsDelta = (cur.excessUnsubs != null && prev.excessUnsubs != null) ? (cur.excessUnsubs - prev.excessUnsubs) : null;
    if (stateChanged) { if (direction === 'improved') improved++; else worsened++; }
    else if (capitalDelta != null && capitalDelta >= 5) { improved++; direction = 'improved'; }
    else if (capitalDelta != null && capitalDelta <= -5) { worsened++; direction = 'worsened'; }
    else { unchanged++; }
    segments.push({ segment: seg, isNew: false, currentState: cur.state, previousState: prev.state, stateChanged, direction, capitalDelta, avgUnsubRateDelta, excessUnsubsDelta, daysSincePrevious: daysBetween(new Date().toISOString(), prev.timestamp) });
  }
  const order = { worsened: 0, improved: 1, new: 2, same: 3 };
  segments.sort((a, b) => (order[a.direction] ?? 9) - (order[b.direction] ?? 9));
  let daysSinceLast = null;
  for (const s of segments) { if (s.daysSincePrevious != null) { daysSinceLast = daysSinceLast == null ? s.daysSincePrevious : Math.min(daysSinceLast, s.daysSincePrevious); } }
  return { summary: { improved, worsened, unchanged, brandNew, daysSinceLast, total: segments.length }, segments };
}


// ─────────────────────────────────────────────────────────────
// SMART ANALYSIS CAPABILITIES — missing metrics reduce scope;
// they do not invalidate an otherwise usable campaign export.
// ─────────────────────────────────────────────────────────────
function buildAudienceCapabilities(mapping, rows = []) {
  const fields = new Set(Object.values(mapping || {}).filter(Boolean));
  const has = (...names) => names.some(n => fields.has(n));
  const capabilities = {
    timeline: has('date'),
    campaignPerformance: has('campaign_name') || has('segment') || has('date'),
    volume: has('volume_sent') || has('delivered_count'),
    delivery: has('delivered_count') || has('bounce_count'),
    opens: has('open_count') || has('open_rate'),
    clicks: has('click_count') || has('click_rate'),
    unsubscribes: has('unsubscribe_count') || has('unsubscribe_rate'),
    bounces: has('bounce_count'),
    complaints: has('complaint_count'),
    revenue: has('revenue'),
    channel: has('channel'),
    consent: has('consent_basis'),
  };
  const available=[]; const unavailable=[];
  if (capabilities.campaignPerformance) available.push('Campaign performance');
  if (capabilities.volume) available.push('Send volume'); else unavailable.push('Send volume');
  if (capabilities.delivery) available.push('Delivery'); else unavailable.push('Delivery');
  if (capabilities.opens) available.push('Open performance'); else unavailable.push('Open analysis');
  if (capabilities.clicks) available.push('Click performance'); else unavailable.push('Click analysis');
  if (capabilities.unsubscribes) available.push('Unsubscribe analysis'); else unavailable.push('Unsubscribe analysis');
  if (capabilities.bounces) available.push('Bounce analysis'); else unavailable.push('Bounce analysis');
  if (capabilities.complaints) available.push('Complaint analysis'); else unavailable.push('Complaint analysis');
  if (capabilities.revenue) available.push('Revenue analysis'); else unavailable.push('Revenue analysis');
  if (capabilities.timeline) available.push('Trends over time'); else unavailable.push('Trends over time');
  const core = capabilities.volume || capabilities.delivery || capabilities.opens || capabilities.clicks || capabilities.unsubscribes || capabilities.bounces || capabilities.complaints || capabilities.revenue;
  return { ...capabilities, available, unavailable, canAnalyse: !!core };
}

function applyAudienceAnalysisScope(detection, mapping, rows) {
  const capabilities = buildAudienceCapabilities(mapping, rows);
  detection.summary = { ...(detection.summary || {}), ...capabilities, hasDate: capabilities.timeline, hasUnsubData: capabilities.unsubscribes, hasVolumeData: capabilities.volume, canAnalyse: capabilities.canAnalyse };
  detection.analysisCapabilities = capabilities;
  return detection;
}

// ─────────────────────────────────────────────────────────────
// MAIN HANDLER
// ─────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();
  // Identity: the verified member id replaces any userId sent by the browser
  const auth = await requireAuth(req, res, { publicActions: ['methodology'] });
  if (!auth) return;
  if (req.query?.action === 'upload' && !(await checkLimit(req, res, auth, 'list_upload'))) return;
  const userId = req.query.userId || req.body?.userId;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const action = req.query.action || req.body?.action || 'load';
  const sector = req.query.sector || req.body?.sector || 'general';
  try {

    // ─────────────────────────────────────────────────────────
    // DETECT — v7.6: AI-powered, deterministic fallback
    // ─────────────────────────────────────────────────────────
    if (action === 'detect') {
      const { headers, rows } = req.body;
      if (!headers || !rows) return res.status(400).json({ error: 'headers and rows required' });

      const sampleRows = (rows || []).slice(0, 30);

      // Step 1: Try AI-powered detection
      let aiResult = null;
      try { aiResult = await aiMapColumns(headers, sampleRows); } catch (e) {}

      let mapping = {};
      let confidence = {};
      let rateUnits = {};
      let detection = null;

      if (aiResult?.columns) {
        // AI succeeded — build mapping from AI result
        const usedTargets = new Set();
        for (const col of aiResult.columns) {
          const h = col.header;
          if (!headers.includes(h)) continue;
          const target = col.target || 'ignore';
          if (target === 'ignore' || usedTargets.has(target)) {
            mapping[h] = '';
            confidence[h] = 'none';
          } else {
            mapping[h] = target;
            confidence[h] = col.confidence || 'medium';
            usedTargets.add(target);
            if (col.unit) rateUnits[h] = col.unit;
          }
        }
        for (const h of headers) {
          if (!(h in mapping)) { mapping[h] = ''; confidence[h] = 'none'; }
        }

        // Validate AI result — fix count/rate confusion
        const validated = smartValidate(mapping, headers, sampleRows, 'audience');
        mapping = validated.mapping;

        // Build detection-like response for frontend
        const recognized = [];
        const ignored = [];
        for (const h of headers) {
          if (mapping[h] && mapping[h] !== '') {
            recognized.push({ header: h, field: mapping[h], friendlyName: mapping[h].replace(/_/g, ' '), confidence: confidence[h] });
          } else {
            ignored.push(h);
          }
        }
        detection = {
          mapping, confidence, recognized, ignored, ambiguous: [],
          corrections: validated.corrections, derivedRates: [],
          summary: {
            recognizedCount: recognized.length,
            ignoredCount: ignored.length,
            ambiguousCount: 0,
            canAnalyse: true,
            noSegmentDetected: !Object.values(mapping).includes('segment'),
          },
        };
      } else {
        // Fallback: smart deterministic detection
        detection = smartDetect(headers, sampleRows, 'audience');
        mapping = detection.mapping;
        confidence = detection.confidence;
        rateUnits = detection.rateUnits;
      }

      // Build rateColumns for backward compat with unit-toggle UI
      const rateColumns = Object.entries(mapping)
        .filter(([, t]) => t === 'unsubscribe_rate' || t === 'open_rate' || t === 'click_rate')
        .map(([h, t]) => {
          const firstVal = sampleRows.map(r => r[h]).find(v => v !== null && v !== undefined && v !== '') || null;
          const hasPctInData = sampleRows.some(r => String(r[h] || '').includes('%'));
          return { column: h, target: t, firstValue: firstVal == null ? null : String(firstVal), hasPctSymbol: hasPctInData, detectedUnit: rateUnits[h] || null };
        });

      // Capability-based readiness: missing unsubscribe/open/revenue fields reduce scope, not validity.
      detection = applyAudienceAnalysisScope(detection, mapping, sampleRows);

      return res.status(200).json({
        success: true,
        mapping,
        confidence,
        rateColumns,
        noSegmentDetected: detection.summary.noSegmentDetected,
        // Smart-import fields for frontend
        recognized: detection.recognized,
        ignored: detection.ignored,
        ambiguous: detection.ambiguous,
        corrections: detection.corrections || [],
        derivedRates: detection.derivedRates || [],
        summary: detection.summary,
      });
    }

    // ─────────────────────────────────────────────────────────
    // LOAD — unchanged except narrative generation
    // ─────────────────────────────────────────────────────────
    if (action === 'load') {
      const allCampaigns = await loadCampaigns(userId);
      const segmentData = buildSegmentData(allCampaigns);
      const results = {};
      for (const [seg, campaigns] of Object.entries(segmentData)) { results[seg] = runAlgorithms(campaigns, sector); }
      const recommendations = Object.entries(results).sort((a, b) => { const p = { 'Complaint risk': 5, 'Damaged': 4, 'Fatigue building': 3, 'Cooling': 2, 'Recovering': 1 }; return (p[b[1].sentiment.state] || 0) - (p[a[1].sentiment.state] || 0); }).slice(0, 3).map(([seg, data]) => ({ segment: seg, verdict: data.sentiment.verdict, action: data.sentiment.action, type: data.freqTolerance.recommendedType, date: data.freqTolerance.optimalNextSend, state: data.sentiment.state, capital: data.capital, unsubRate: data.fingerprint?.selfBaseline, benchRate: data.bench?.unsubNormal, excessUnsubs: data.subscriberLoss?.totalExcessUnsubs }));
      const snapsBySeg = await getSnapshotsBySegment(userId);
      const curMap = {}, prevMap = {};
      for (const seg of Object.keys(snapsBySeg)) { const list = snapsBySeg[seg]; if (list[0]) curMap[seg] = { state: list[0].state, capital: list[0].capital, avgUnsubRate: list[0].avgUnsubRate, excessUnsubs: list[0].excessUnsubs }; if (list[1]) prevMap[seg] = list[1]; }
      const changes = Object.keys(curMap).length ? buildChangeComparison(curMap, prevMap) : null;
      const insights = buildCampaignInsights(allCampaigns, { cpl: Number(req.query.cpl) || null, listIntel: await loadListIntelPeak(userId) });
      return res.status(200).json({ success: true, segments: results, recommendations, sector, changes, insights });
    }

    // ─────────────────────────────────────────────────────────
    // UPLOAD — v7.6: count fields + narrative generation
    // ─────────────────────────────────────────────────────────
    if (action === 'upload') {
      const validation = validateAudienceUpload(req.body);
      if (!validation.valid) return res.status(validation.status).json({ error: validation.error });
      const { rows, mapping: fieldMapping } = validation;
      const cpl = req.body.cpl;
      const rateUnits = req.body.rateUnits;
      const cplVal = (cpl != null && Number.isFinite(Number(cpl)) && Number(cpl) > 0) ? Number(cpl) : null;
      const units = rateUnits || {};
      const rawRows = rows.map(row => {
        const c = { segment: null, date: null, unsubscribe_count: null, volume_sent: null, open_rate: null, click_rate: null, complaint_count: null, campaign_name: null, campaign_type: null, revenue: null, cost: null, conversions: null, open_count: null, click_count: null, delivered_count: null, bounce_count: null, channel: null, consent_basis: null, delivery_rate: null, bounce_rate: null };
        for (const [header, targetField] of Object.entries(fieldMapping || {})) {
          const val = row[header];
          if (targetField === 'date') c.date = normaliseDate(val);
          else if (targetField === 'segment') c.segment = String(val || '').trim() || null;
          else if (targetField === 'unsubscribe_count') c.unsubscribe_count = val !== '' && val != null ? (parseInt(val) || 0) : null;
          else if (targetField === 'unsubscribe_rate') { c._unsubRate = normaliseRate(val, units[header]); }
          else if (targetField === 'volume_sent') c.volume_sent = val !== '' && val != null ? (parseInt(String(val).replace(/,/g, '')) || null) : null;
          else if (targetField === 'open_rate') c.open_rate = normaliseRate(val, units[header]);
          else if (targetField === 'click_rate') c.click_rate = normaliseRate(val, units[header]);
          else if (targetField === 'complaint_count') c.complaint_count = val !== '' && val != null ? (parseInt(val) || null) : null;
          else if (targetField === 'campaign_name') c.campaign_name = String(val || '').trim() || null;
          else if (targetField === 'campaign_type') c.campaign_type = String(val || '').trim().replace(/^"+|"+$/g, '') || null;
          // v7.6: count columns — AI mapper can now detect these
          else if (targetField === 'open_count') {
            c._openCount = val !== '' && val != null
              ? (parseInt(String(val).replace(/,/g, '')) || null) : null;
          }
          else if (targetField === 'click_count') {
            c._clickCount = val !== '' && val != null
              ? (parseInt(String(val).replace(/,/g, '')) || null) : null;
          }
          else if (targetField === 'delivered_count') {
            c._deliveredCount = val !== '' && val != null
              ? (parseInt(String(val).replace(/,/g, '')) || null) : null;
          }
          else if (targetField === 'bounce_count') {
            c._bounceCount = val !== '' && val != null
              ? (parseInt(String(val).replace(/,/g, '')) || null) : null;
          }
          else if (targetField === 'revenue') {
            c.revenue = val !== '' && val != null
              ? (parseFloat(String(val).replace(/[£$€,]/g, '')) || null) : null;
          }
          else if (targetField === 'cost') {
            c.cost = val !== '' && val != null
              ? (parseFloat(String(val).replace(/[£$€,]/g, '')) || null) : null;
          }
          else if (targetField === 'conversions') {
            c.conversions = val !== '' && val != null ? (parseInt(String(val).replace(/,/g, ''), 10) || null) : null;
          }
          else if (targetField === 'channel') {
            c.channel = String(val || '').trim().toLowerCase() || null;
          }
          else if (targetField === 'consent_basis') {
            c.consent_basis = normaliseConsentBasis(String(val || '').trim()) || null;
          }
        }
        if (c._unsubRate !== undefined && c.unsubscribe_count === null && c.volume_sent) { c.unsubscribe_count = Math.round(c._unsubRate * c.volume_sent); }
        delete c._unsubRate;
        // v7.6: convert counts → rates when volume is available
        if (c._openCount != null && c.open_rate === null && c.volume_sent) {
          c.open_rate = c._openCount / c.volume_sent;
        }
        if (c._clickCount != null && c.click_rate === null && c.volume_sent) {
          c.click_rate = c._clickCount / c.volume_sent;
        }
        // v7.7: delivered/bounce count → rate
        if (c._deliveredCount != null && c.volume_sent) {
          c.delivery_rate = c._deliveredCount / c.volume_sent;
        }
        if (c._bounceCount != null && c.volume_sent) {
          c.bounce_rate = c._bounceCount / c.volume_sent;
        }
        c.open_count = c._openCount;
        c.click_count = c._clickCount;
        c.delivered_count = c._deliveredCount;
        c.bounce_count = c._bounceCount;
        delete c._openCount;
        delete c._clickCount;
        delete c._deliveredCount;
        delete c._bounceCount;
        return c;
      }).filter(c => c.date);
      const mergeMap = {};
      for (const row of rawRows) {
        const key = (row.date || '') + '|' + (row.segment || 'Default');
        if (!mergeMap[key]) { mergeMap[key] = { segment: row.segment || 'Default', date: row.date, unsubscribe_count: null, volume_sent: null, open_rate: null, click_rate: null, complaint_count: null, campaign_name: null, campaign_type: null, revenue: null, cost: null, conversions: null, open_count: null, click_count: null, delivered_count: null, bounce_count: null, delivery_rate: null, bounce_rate: null, channel: null, consent_basis: null }; }
        const m = mergeMap[key];
        if (row.segment) m.segment = row.segment;
        if (row.unsubscribe_count !== null && row.unsubscribe_count !== undefined) m.unsubscribe_count = row.unsubscribe_count;
        if (row.volume_sent !== null) m.volume_sent = row.volume_sent;
        if (row.open_rate !== null) m.open_rate = row.open_rate;
        if (row.click_rate !== null) m.click_rate = row.click_rate;
        if (row.complaint_count !== null) m.complaint_count = row.complaint_count;
        if (row.campaign_name) m.campaign_name = row.campaign_name;
        if (row.campaign_type) m.campaign_type = row.campaign_type;
        if (row.revenue !== null) m.revenue = row.revenue;
        if (row.cost !== null) m.cost = row.cost;
        if (row.conversions !== null) m.conversions = row.conversions;
        if (row.open_count !== null) m.open_count = row.open_count;
        if (row.click_count !== null) m.click_count = row.click_count;
        if (row.delivered_count !== null) m.delivered_count = row.delivered_count;
        if (row.bounce_count !== null) m.bounce_count = row.bounce_count;
        if (row.delivery_rate !== null) m.delivery_rate = row.delivery_rate;
        if (row.bounce_rate !== null) m.bounce_rate = row.bounce_rate;
        if (row.channel) m.channel = row.channel;
        if (row.consent_basis) m.consent_basis = row.consent_basis;
      }
      const campaigns = Object.values(mergeMap);
      if (!campaigns.length) return res.status(400).json({ error: 'No valid rows found. Check that a date column is present and correctly mapped.' });

      const segmentGroups = buildSegmentData(campaigns);
      const implausible = [];
      for (const [segName, segCamps] of Object.entries(segmentGroups)) {
        if (!segCamps.length) continue;
        const rates = segCamps.filter(c => c.unsubscribe_count != null).map(c => c.unsubscribe_count / Math.max(c.volume_sent || 1000, 1));
        const avg = rates.length ? mean_arr(rates) : null;
        if (avg != null && avg > IMPLAUSIBLE_BASELINE_THRESHOLD) implausible.push({ segment: segName, avgRate: r4(avg) });
      }
      if (implausible.length) {
        return res.status(400).json({
          error: 'Rate column looks wrong',
          code: 'IMPLAUSIBLE_BASELINE',
          message: `We interpreted the unsubscribe rate column and got an average of ${(implausible[0].avgRate * 100).toFixed(1)}% for "${implausible[0].segment}" — that's far higher than any real list. This almost always means the rate column was read in the wrong unit (e.g. we read 0.22 as 22% when it actually meant 0.22%). Go back and toggle the unit interpretation for your rate column.`,
          implausibleSegments: implausible,
        });
      }

      // v7.7 — consent basis compliance check
      const consentIssues = [];
      for (const [segName, segCamps] of Object.entries(segmentGroups)) {
        const bases = {}; segCamps.forEach(c => { if (c.consent_basis) bases[c.consent_basis] = (bases[c.consent_basis] || 0) + 1; });
        if (bases.purchased) consentIssues.push({ segment: segName, basis: 'purchased', severity: 'critical', message: `${segName}: ${bases.purchased} campaign(s) sent to a purchased list. PECR Reg 22 requires specific consent. ZMLUK fined £105,000 Dec 2025.` });
        if (bases.partner) consentIssues.push({ segment: segName, basis: 'partner', severity: 'critical', message: `${segName}: ${bases.partner} campaign(s) via partner consent. Two Saga companies were fined £225,000 between them in 2021 for this.` });
        if (bases.unknown || bases.mixed) consentIssues.push({ segment: segName, basis: bases.unknown ? 'unknown' : 'mixed', severity: 'high', message: `${segName}: Consent basis ${bases.unknown ? 'unknown' : 'mixed'} for ${(bases.unknown || 0) + (bases.mixed || 0)} campaign(s). Verify consent records.` });
      }
      for (const ci of consentIssues) { try { await fetch(`${APP_URL}/api/generate-fix`, { method: 'POST', headers: internalHeaders(), body: JSON.stringify({ userId, fixType: ci.basis === 'purchased' ? 'third_party_list' : ci.basis === 'partner' ? 'invalid_consent_mechanism' : 'consent_missing', description: `Audience Read — ${ci.message}`, tool: 'Audience Read', severity: ci.severity, sourceRecordId: `ar-consent:${ci.segment}` }) }); } catch (e) { /* non-fatal */ } }

      const priorSnapsBySeg = await getSnapshotsBySegment(userId);
      const priorMap = {};
      for (const seg of Object.keys(priorSnapsBySeg)) { priorMap[seg] = priorSnapsBySeg[seg][0]; }
      const savedSegments = {};
      const currentMap = {};

      // v7.6: collect narrative promises — run in parallel, don't block upload
      const narrativePromises = {};
      // v8.0: skip sends already stored from an earlier upload of the same export
      const existingCampaigns = await loadCampaigns(userId).catch(() => []);
      const existingKeys = new Set(existingCampaigns.map(c => campaignKey(c.segment, c)));

      for (const [segmentName, segCampaigns] of Object.entries(segmentGroups)) {
        const data = runAlgorithms(segCampaigns, sector);
        const latestVolume = segCampaigns[segCampaigns.length - 1]?.volume_sent || 1000;
        data._latestVolumeSent = latestVolume;
        const segExposure = calculateAudienceExposure(data);
        await saveCampaigns(userId, segmentName, segCampaigns.map(c => ({ campaign: c, impact: algorithm3_campaignImpact(c, segCampaigns, data.fingerprint, getBenchmark(sector)) })), existingKeys);

        const upsert = await upsertSegment(userId, segmentName, {
          fingerprint:         data.fingerprint,
          trustVelocity:       data.trustVelocity,
          freqTolerance:       data.freqTolerance,
          sentiment:           data.sentiment,
          relationshipCapital: data.capital,
          dataQuality:         data.dataQuality,
          sector,
        });
        await snapshotSegment(userId, segmentName, { ...data, sector });
        currentMap[segmentName] = {
          state:         data.sentiment.state,
          capital:       data.capital,
          avgUnsubRate:  data.fingerprint?.selfBaseline || null,
          excessUnsubs:  data.subscriberLoss?.totalExcessUnsubs || 0,
        };
        await generateFixes(userId, segmentName, data.sentiment, upsert.recordId);
        await maybeFireTransitionAlert(userId, segmentName, upsert.priorState, upsert.newState, data.sentiment);

        // v7.6: fire narrative generation in parallel (non-blocking)
        narrativePromises[segmentName] = generateNarrative(segmentName, data, upsert.priorState);

        // v7.7 — extended data
        const segRevenue = segCampaigns.reduce((s, c) => s + (c.revenue || 0), 0);
        const segBases = {}; segCampaigns.forEach(c => { if (c.consent_basis) segBases[c.consent_basis] = (segBases[c.consent_basis] || 0) + 1; });
        const segBounceRates = segCampaigns.map(c => c.bounce_rate).filter(r => r != null);
        const avgBounceRate = segBounceRates.length ? mean_arr(segBounceRates) : null;
        const segDeliveryRates = segCampaigns.map(c => c.delivery_rate).filter(r => r != null);
        const avgDeliveryRate = segDeliveryRates.length ? mean_arr(segDeliveryRates) : null;
        const channels = [...new Set(segCampaigns.map(c => c.channel).filter(Boolean))];

        savedSegments[segmentName] = {
          ...data,
          exposure:      segExposure,
          impacts:       data.impacts.slice(-5),
          previousState: upsert.priorState,
          stateChanged:  !!(upsert.priorState && upsert.priorState !== upsert.newState),
          isNewSegment:  upsert.isNew,
          extendedData: {
            totalRevenue: segRevenue > 0 ? Math.round(segRevenue * 100) / 100 : null,
            consentBases: Object.keys(segBases).length ? segBases : null,
            avgBounceRate: avgBounceRate != null ? r4(avgBounceRate) : null,
            avgDeliveryRate: avgDeliveryRate != null ? r4(avgDeliveryRate) : null,
            channels: channels.length ? channels : null,
            consentIssues: consentIssues.filter(ci => ci.segment === segmentName),
          },
        };
      }

      // v7.6: await narratives and attach to saved segments
      for (const [segmentName, promise] of Object.entries(narrativePromises)) {
        try {
          const narrative = await promise;
          if (narrative) savedSegments[segmentName].narrative = narrative;
        } catch (e) {
          // Non-fatal — upload succeeds without narrative
          console.error(`Narrative for ${segmentName} failed:`, e.message);
        }
      }

      if (cplVal) {
        let totalExcess = 0;
        for (const seg of Object.keys(currentMap)) { totalExcess += currentMap[seg].excessUnsubs || 0; }
        if (totalExcess > 0) {
          const lossValue = Math.round(totalExcess * cplVal);
          if (lossValue >= 50) {
            try {
              await fetch(`${APP_URL}/api/generate-fix`, { method: 'POST', headers: internalHeaders(), body: JSON.stringify({ userId, fixType: 'commercial_loss', description: `Audience Read: ${totalExcess.toLocaleString()} unsubscribes above the UK benchmark across your lists. At your stated \u00a3${cplVal.toFixed(2)} cost-per-subscriber, that is approximately \u00a3${lossValue.toLocaleString('en-GB')} in acquisition cost lost to avoidable fatigue. Estimated business cost — not a regulatory fine.`, tool: 'Audience Read', severity: 'medium', contactVolume: totalExcess, sourceRecordId: 'ar-commercial', exposureLow: lossValue, exposureHigh: lossValue }) });
            } catch(e) { console.error('Commercial fix non-fatal:', e); }
          }
        }
      }
      const changes = buildChangeComparison(currentMap, priorMap);
      // v8.0: the reveals, from this upload's sends
      const insights = buildCampaignInsights(campaigns, { cpl: cplVal, listIntel: await loadListIntelPeak(userId) });
      return res.status(200).json({ success: true, segments: savedSegments, campaignsSaved: campaigns.length, sector, changes, insights });
    }

    // ─────────────────────────────────────────────────────────
    // LOG — v7.6: adds narrative
    // ─────────────────────────────────────────────────────────
    if (action === 'log') {
      const { campaign } = req.body;
      if (!campaign?.date || !campaign?.segment) return res.status(400).json({ error: 'campaign with date and segment required' });
      const allCampaigns = await loadCampaigns(userId);
      const segCampaigns = [...allCampaigns.filter(c => c.segment === campaign.segment), campaign].sort((a, b) => new Date(a.date) - new Date(b.date));
      const data = runAlgorithms(segCampaigns, sector);
      const bench = getBenchmark(sector);
      const impact = algorithm3_campaignImpact(campaign, segCampaigns, data.fingerprint, bench);
      await saveCampaign(userId, campaign.segment, campaign, impact);

      const upsert = await upsertSegment(userId, campaign.segment, {
        fingerprint:         data.fingerprint,
        trustVelocity:       data.trustVelocity,
        freqTolerance:       data.freqTolerance,
        sentiment:           data.sentiment,
        relationshipCapital: data.capital,
        dataQuality:         data.dataQuality,
        sector,
      });
      await snapshotSegment(userId, campaign.segment, { ...data, sector });
      await generateFixes(userId, campaign.segment, data.sentiment, upsert.recordId);
      await maybeFireTransitionAlert(userId, campaign.segment, upsert.priorState, upsert.newState, data.sentiment);

      // v7.6: narrative for single-campaign log
      let narrative = null;
      try {
        narrative = await generateNarrative(campaign.segment, data, upsert.priorState);
      } catch (e) {
        console.error('Log narrative failed (non-fatal):', e.message);
      }

      return res.status(200).json({
        success: true,
        impact,
        sentiment: data.sentiment,
        trustVelocity: data.trustVelocity,
        capital: data.capital,
        freqTolerance: data.freqTolerance,
        sendWindow: data.sendWindow,
        previousState: upsert.priorState,
        stateChanged:  !!(upsert.priorState && upsert.priorState !== upsert.newState),
        narrative,   // v7.6
      });
    }

    // ─────────────────────────────────────────────────────────
    // PRESEND — v7.6: adds narrative
    // ─────────────────────────────────────────────────────────
    if (action === 'presend') {
      const { segment, campaignType, sendDate } = req.body;
      if (!segment || !campaignType) return res.status(400).json({ error: 'segment and campaignType required' });
      const allCampaigns = await loadCampaigns(userId);
      const segCampaigns = allCampaigns.filter(c => c.segment === segment);
      const bench = getBenchmark(sector);
      const fingerprint = algorithm1_fingerprint(segCampaigns, bench);
      const trustVelocity = algorithm2_trustVelocity(segCampaigns, fingerprint);
      const freqTolerance = algorithm4_frequencyTolerance(segCampaigns, fingerprint);
      const prediction = algorithm6_predictiveSend(segment, campaignType, sendDate, fingerprint, trustVelocity, freqTolerance, bench);

      // v7.6: narrative explanation of the Monte Carlo results
      let narrative = null;
      try {
        narrative = await generatePresendNarrative(segment, campaignType, prediction, bench);
      } catch (e) {
        console.error('Pre-send narrative failed (non-fatal):', e.message);
      }

      return res.status(200).json({ success: true, prediction, narrative });
    }

    // ── AI Strategy Brief ──
    if (action === 'strategy') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      const { segments, sector: strategySector } = req.body;
      if (!segments || !Object.keys(segments).length) return res.status(400).json({ error: 'No segment data' });
      const segSummaries = Object.entries(segments).map(([name, seg]) => {
        const parts = [`List: ${name}`, `State: ${seg.sentiment?.state || 'Unknown'}`];
        if (seg.sentiment?.verdict) parts.push(`Verdict: ${seg.sentiment.verdict}`);
        if (seg.capital != null) parts.push(`Goodwill: ${seg.capital}/100`);
        if (seg.engagement) {
          const e=seg.engagement;
          if(e.openRate!=null) parts.push(`Open rate: ${(e.openRate*100).toFixed(1)}% (${e.openBand||'?'} vs benchmark)`);
          if(e.clickRate!=null) parts.push(`Click rate: ${(e.clickRate*100).toFixed(1)}% (${e.clickBand||'?'} vs benchmark)`);
          if(e.ctoRate!=null) parts.push(`Click-to-open: ${(e.ctoRate*100).toFixed(1)}%`);
          if(e.deliveryRate!=null) parts.push(`Delivery: ${(e.deliveryRate*100).toFixed(1)}%`);
          if(e.openTrend) parts.push(`Open trend: ${e.openTrend}`);
          if(e.clickTrend) parts.push(`Click trend: ${e.clickTrend}`);
          if(e.commercial){const c=e.commercial;if(c.revenuePerRecipient)parts.push(`Revenue/recipient: £${c.revenuePerRecipient.toFixed(2)}`);if(c.roi)parts.push(`ROI: ${c.roi.toFixed(1)}x`);if(c.conversionRate)parts.push(`Conversion rate: ${(c.conversionRate*100).toFixed(2)}%`);}
        }
        if(seg.freqTolerance?.toleranceRemaining!=null) parts.push(`Send tolerance remaining: ${seg.freqTolerance.toleranceRemaining}`);
        return parts.join('\n');
      });
      const prompt=`You are a UK email marketing strategist. Based on this campaign performance data, write a strategy brief in three short paragraphs:\n\n1. WHAT'S WORKING — highlight the strongest metrics and why they matter commercially.\n2. WHAT NEEDS ATTENTION — flag any declining trends, below-benchmark metrics, or risks. If everything looks good, say so honestly.\n3. NEXT 30 DAYS — give 2-3 specific, actionable recommendations. Be concrete ("send a re-engagement sequence to your declining segment" not "consider improving engagement").\n\nSector: ${strategySector||'general'}\n\n${segSummaries.join('\n\n---\n\n')}\n\nWrite for a marketing manager, not a compliance officer. Use £ figures where available. Be direct — no hedging language, no "consider", no "you might want to". Three paragraphs, 150 words maximum total. No headers or bullet points.`;
      try {
        const aiRes=await claudeFetch('https://api.anthropic.com/v1/messages',{method:'POST',headers:{'x-api-key':process.env.ANTHROPIC_API_KEY,'anthropic-version':'2023-06-01','Content-Type':'application/json'},body:JSON.stringify({max_tokens:400,messages:[{role:'user',content:prompt}]})});
        if(!aiRes.ok) return res.status(500).json({success:false,error:'Strategy generation failed'});
        const msg=await aiRes.json();
        return res.json({success:true,brief:msg.content?.[0]?.text||''});
      } catch(e){ return res.status(500).json({success:false,error:'Strategy generation failed'}); }
    }

    // Contacts who never engage, from each list's latest List health check,
    // and what keeping them costs on the email platform each month
    if (action === 'list-savings') {
      const safeId = String(userId).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      const checks = await atGet('List_Intelligence_Checks', `{UserID}='${safeId}'`, 'sort[0][field]=CheckDate&sort[0][direction]=desc', 100).catch(() => []);
      const latest = new Map();
      for (const c of checks) { const name = c.fields.ListName || 'Main list'; if (!latest.has(name)) latest.set(name, c); }
      const lists = [];
      for (const [name, c] of latest) {
        let sv = null;
        try { sv = JSON.parse(c.fields.Results || '{}')?.insights?.realList?.savings || null; } catch {}
        if (sv) lists.push({ listName: name, checkDate: c.fields.CheckDate || null, total: c.fields.TotalContacts || null, contacts: sv.contacts });
      }
      const total = lists.reduce((n, l) => n + (l.contacts || 0), 0);
      return res.json({ success: true, checked: latest.size > 0, lists, ...contactSavings(total) });
    }

    if (action === 'methodology') {
      const table = Object.entries(BENCHMARKS).map(([key, b]) => ({
        sector: key, label: b.label,
        unsubGood: b.unsubGood, unsubNormal: b.unsubNormal, unsubConcern: b.unsubConcern, unsubDamaged: b.unsubDamaged,
        source: b.source,
      }));
      return res.status(200).json({ success: true, benchmarks: table });
    }

    if (action === 'audience-exposure') {
      if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });

      const segments = await atGet(
        'Audience_Read_Segments',
        `{UserID}="${userId}"`,
        'sort[0][field]=LastUpdated&sort[0][direction]=desc',
        100
      );

      const exposureBySegment = [];
      let totalExposure = 0, totalValue = 0, totalRecoverable = 0;

      for (const seg of segments) {
        const f = seg.fields;
        const segExposure = {
          totalExposure: f.EstimatedExposure || 0,
          estimatedValue: f.EstimatedValue || 0,
          recoverableValue: f.RecoverableValue || 0,
        };

        exposureBySegment.push({
          segmentName: f.SegmentName,
          state: f.SentimentState || 'Neutral',
          previousState: f.PreviousState || null,
          totalExposure: segExposure.totalExposure,
          estimatedValue: segExposure.estimatedValue,
          recoverableValue: segExposure.recoverableValue,
          lastUpdated: f.LastUpdated,
          campaignCount: f.CampaignCount || 0,
        });

        totalExposure += segExposure.totalExposure;
        totalValue += segExposure.estimatedValue;
        totalRecoverable += segExposure.recoverableValue;
      }

      return res.json({
        success: true,
        totalExposure: parseFloat(totalExposure.toFixed(2)),
        estimatedValue: parseFloat(totalValue.toFixed(2)),
        recoverableValue: parseFloat(totalRecoverable.toFixed(2)),
        segments: exposureBySegment,
      });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err) {
    console.error('audience-read error:', err);
    return res.status(500).json({ error: err.message });
  }
}

// ─────────────────────────────────────────────────────────────
// UTILITY FUNCTIONS — unchanged
// ─────────────────────────────────────────────────────────────
function r2(n) { return Math.round(n * 100) / 100; }
function r4(n) { return Math.round(n * 10000) / 10000; }
function mean_arr(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0; }
function secondDerivative(arr) {
  if (arr.length < 3) return 0;
  const d1 = arr.slice(1).map((v, i) => v - arr[i]);
  const d2 = d1.slice(1).map((v, i) => v - d1[i]);
  return mean_arr(d2);
}
function gaussianRandom(mean, std) {
  const u1 = Math.random(), u2 = Math.random();
  return mean + std * Math.sqrt(-2 * Math.log(u1 + 1e-10)) * Math.cos(2 * Math.PI * u2);
}
function sigmoidBound(x, cap) { return cap * (2 / (1 + Math.exp(-x / (cap * 0.3))) - 1); }
function dataCompletenessScore(campaigns) {
  const hasOpen = campaigns.some(c => c.open_rate !== null);
  const hasClick = campaigns.some(c => c.click_rate !== null);
  const hasCom = campaigns.some(c => c.complaint_count !== null);
  const hasVol = campaigns.some(c => c.volume_sent !== null);
  if (hasVol && hasOpen && hasClick && hasCom) return 'Full';
  if (hasVol && hasOpen) return 'Partial';
  return 'Minimal';
}
