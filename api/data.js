// ─────────────────────────────────────────────────────────────
// SENDWIZE — data.js v7.9
// v7.9: Regulator simulator filled from the member's own records
//   (_readiness.js): every letter question is answered Ready / Partly /
//   Missing, plus a readiness score and a response pack.
// Commercial Relationships & Risk Register
//
// v7.8 changes (processor rules, see _processor-rules.js):
//   + Transfers scored on the UK position: the EEA and other UK-adequate
//     countries pass; EU SCCs or EU-US DPF without the UK Addendum, IDTA
//     or UK Extension are flagged. Replaces isUKOnly().
//   + ICO registration is information only, no longer 15 score points
//     (the ICO fee is paid by controllers, not processors). AI web-search
//     findings are labelled ai_assessment, never verified.
//   + Analytics consent check reflects the DUAA 2025 statistics exemption.
//
// v7.7 changes:
//   + send-alert and backfill-processor-fixes are internal-only. A
//     signed-in member could previously trigger Sendwize-branded alert
//     emails with their own text in them.
//   + score-history POST no longer trusts a score sent by the browser.
//     The score is recalculated from fixes.js, and there is at most one
//     snapshot per user per day (later loads update today's row), so
//     the sparkline is one point per day and score-drop alerts compare
//     against the previous day.
//   + Weekly briefing no longer crashes (intelLines was never declared).
//
// v7.6 changes (security):
//   + Every request is authenticated via _auth.js (Memberstack token,
//     internal secret or cron secret). The verified member id replaces
//     any userId sent by the browser.
//   + Ownership check before any record is read, updated or deleted by
//     id (report, and register / partner / affiliate / competitor
//     update + delete). Previously any record id could be read or
//     deleted by anyone.
//   + Record ids validated (also closes formula injection in report).
//   + Calls to other Sendwize endpoints carry the internal secret.
//   + CORS allows the Authorization header.
//   + Repaired a paste error that split buildScoreBreakdown() in two
//     (the file as supplied did not parse).
//
// v7.5 changes (from v7.3.1):
//   + Vendor intelligence: prefillFromKnownVendor auto-fills from
//     Marketing_Vendors on create. assessUnknownVendor runs Claude
//     + web search for vendors not in curated list.
//   + Deterministic scoring: calculateVendorScore + buildScoreBreakdown
//     produce explainable 100-point score from 6 weighted components.
//   + Enforcement relevance filter: getRelevantEnforcement replaces
//     crude word-match with Claude entity/relevance verification.
//   + Partner enforcement: handlePartnerRegister uses relevance filter.
//   + Competitor claim cross-ref: matches competitor ruling types
//     against user's active Campaign Defence claim types.
//   + Monitoring: buildAlerts processor section adds score-based alerts.
//   + New Airtable fields: IntelligenceJson, ScoreBreakdownJson,
//     EnforcementRelevanceJson on Vendor_Register and Partner_Register.
//
// v7.3.1 preserved: handleRelationshipWatch response-building restored.
// v7.3 preserved: partner/affiliate ASA/CAP/CMA dimensions.
// ─────────────────────────────────────────────────────────────

import { claudeFetch } from './_claude.js';
import { setCors } from './_cors.js';
import { createHash } from 'node:crypto';
import { gatherRecords, buildChecklist, readinessScore, readinessLabel, backgroundChecks, representations, STATUS_WEIGHT, findTrigger, fineModel, fineFrom } from './_readiness.js';
import { atFetch } from './_airtable.js';
import { requireAuth, requireFeature, internalHeaders, isRecordId, CORS_HEADERS } from './_auth.js';
import { checkLimit } from './_limits.js';
import { transferPosition, ICO_REGISTER_NOTE, sweepTrackers, trackerMatchesVendor, applySweepEvidence } from './_processor-rules.js';
import { isHidden } from './_third-parties.js';
import { analyseConsentWording } from './_partner-watch.js';

const APP_URL     = 'https://sendwize-backend.vercel.app';
const RESEND_FROM = 'alerts@sendwize.co.uk';
// Where alert emails send people. Set DASHBOARD_URL in Vercel to the live dashboard.
const DASHBOARD_URL = process.env.DASHBOARD_URL || 'https://new-mvp-v2.webflow.io/flow-templates/dashboard-templates/dashboard-template/dashboard-1-copy';

// ── Airtable helpers ──────────────────────────────────────────
function atHeaders(token) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}
async function atGet(base, table, formula, sort, max = 50) {
  let url = `${base}/${encodeURIComponent(table)}?maxRecords=${max}`;
  if (formula) url += `&filterByFormula=${encodeURIComponent(formula)}`;
  if (sort)    url += `&${sort}`;
  const r = await atFetch(url, { headers: atHeaders(process.env.AIRTABLE_TOKEN) });
  if (!r.ok) throw new Error(`Airtable GET ${table}: ${r.status}`);
  return (await r.json()).records || [];
}
async function atCreate(base, table, fields) {
  const clean = Object.fromEntries(Object.entries(fields).filter(([,v]) => v !== null && v !== undefined && v !== ''));
  const r = await atFetch(`${base}/${encodeURIComponent(table)}`, {
    method: 'POST',
    headers: atHeaders(process.env.AIRTABLE_TOKEN),
    body: JSON.stringify({ records: [{ fields: clean }] }),
  });
  if (!r.ok) { const b = await r.json().catch(() => ({})); throw new Error(b.error?.message || `Airtable POST ${table}: ${r.status}`); }
  return (await r.json()).records?.[0];
}
async function atPatch(base, table, recordId, fields) {
  const clean = Object.fromEntries(Object.entries(fields).filter(([,v]) => v !== null && v !== undefined && v !== ''));
  const r = await atFetch(`${base}/${encodeURIComponent(table)}/${recordId}`, {
    method: 'PATCH',
    headers: atHeaders(process.env.AIRTABLE_TOKEN),
    body: JSON.stringify({ fields: clean }),
  });
  if (!r.ok) { const b = await r.json().catch(() => ({})); throw new Error(b.error?.message || `Airtable PATCH ${table}: ${r.status}`); }
  return await r.json();
}
async function atDelete(base, table, recordId) {
  const r = await atFetch(`${base}/${encodeURIComponent(table)}/${recordId}`, {
    method: 'DELETE',
    headers: atHeaders(process.env.AIRTABLE_TOKEN),
  });
  if (!r.ok) { const b = await r.json().catch(() => ({})); throw new Error(b.error?.message || `Airtable DELETE ${table}: ${r.status}`); }
  return await r.json();
}

function airtableBase() {
  return `https://api.airtable.com/v0/${process.env.BASE_ID}`;
}

// ── Timeout wrapper for Claude API calls ──────────────────────
function withTimeout(promise, ms = 15000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout after ' + ms + 'ms')), ms)),
  ]);
}

// ── DPA status check helper ───────────────────────────────────
const DPA_CONFIRMED = ['Confirmed', 'Confirmed and signed', 'In place'];
function isDPAConfirmed(status) {
  return DPA_CONFIRMED.includes(status || '');
}

// Apply a default only when creating. On update, a missing value means "leave untouched".
function withDefaults(isCreate) {
  return (value, fallback) =>
    (value !== undefined && value !== null && value !== '') ? value : (isCreate ? fallback : undefined);
}

// Third parties Site Sweep or List health found that the member said they
// don't use stay in the register (so they are not added again) but are
// left out of the score and the watch list (third-parties.js hide).
const notHidden = recs => recs.filter(r => !isHidden(r.fields));

// ── Third-party risk score (v7.3 — ad compliance dimensions) ──
async function calculateThirdPartyScore(userId, base) {
  const [processors, partners, affiliates, profile] = await Promise.all([
    atGet(base, 'Vendor_Register',   `{UserID}='${userId}'`, '', 50).then(notHidden).catch(() => []),
    atGet(base, 'Partner_Register',  `{UserID}='${userId}'`, '', 50).then(notHidden).catch(() => []),
    atGet(base, 'Affiliate_Register',`{UserID}='${userId}'`, '', 50).then(notHidden).catch(() => []),
    atGet(base, 'User_Profile',      `{UserID}='${userId}'`, '', 1).catch(() => []),
  ]);

  function processorCategoryScore(records) {
    if (!records.length) return null;
    const noDPA  = records.filter(r => !isDPAConfirmed(r.fields.DPAStatus || r.fields.AgreementStatus)).length;
    const hiRisk = records.filter(r => r.fields.ICORiskLevel === 'High').length;
    const stale  = records.filter(r => {
      const d = r.fields.LastChecked || r.fields.LastAutoChecked;
      return d && Math.floor((Date.now() - new Date(d)) / 86400000) > 90;
    }).length;
    const dpaGap   = (noDPA / records.length)  * 50;
    const riskGap  = (hiRisk / records.length) * 30;
    const staleGap = (stale / records.length)  * 20;
    return Math.max(0, Math.round(100 - dpaGap - riskGap - staleGap));
  }

  function partnerCategoryScore(records) {
    if (!records.length) return null;
    const noA26   = records.filter(r => !isDPAConfirmed(r.fields.Article26Status)).length;
    const noChain = records.filter(r => !r.fields.ConsentChainVerified).length;
    const flagged = records.filter(r => r.fields.BrandSafetyFlag).length;
    const noAdReview = records.filter(r => {
      const activity = r.fields.RelationshipActivity || '';
      const needsReview = ['joint_ads', 'co_branded_content', 'influencer'].includes(activity);
      return needsReview && !r.fields.AdComplianceReviewed;
    }).length;
    const a26Gap    = (noA26 / records.length)       * 40;
    const chainGap  = (noChain / records.length)     * 20;
    const brandGap  = (flagged / records.length)     * 15;
    const adGap     = (noAdReview / records.length)  * 25;
    return Math.max(0, Math.round(100 - a26Gap - chainGap - brandGap - adGap));
  }

  function affiliateCategoryScore(records) {
    if (!records.length) return null;
    const noDPA        = records.filter(r => !isDPAConfirmed(r.fields.DPAStatus)).length;
    const noConsent    = records.filter(r => !r.fields.ConsentChainVerified).length;
    const noSenderID   = records.filter(r => r.fields.SenderIdentityCompliant === 'Unverified').length;
    const noMaterials  = records.filter(r => !r.fields.MarketingMaterialsReviewed).length;
    const consentGap   = (noConsent / records.length)    * 35;
    const materialsGap = (noMaterials / records.length)  * 25;
    const senderGap    = (noSenderID / records.length)   * 20;
    const dpaGap       = (noDPA / records.length)        * 20;
    return Math.max(0, Math.round(100 - consentGap - materialsGap - senderGap - dpaGap));
  }

  const proc = processorCategoryScore(processors);
  const part = partnerCategoryScore(partners);
  const aff  = affiliateCategoryScore(affiliates);

  const applicable = [proc, part, aff].filter(s => s !== null);
  const total = applicable.length
    ? Math.round(applicable.reduce((a,b) => a+b, 0) / applicable.length)
    : null;

  const lastReview = profile[0]?.fields?.LastIntelligenceFeedReview || null;
  const daysSinceReview = lastReview
    ? Math.floor((Date.now() - new Date(lastReview)) / 86400000)
    : null;

  return {
    total,
    applicableCount: applicable.length,
    breakdown: {
      processors: { score: proc, count: processors.length, applicable: proc !== null },
      partners:   { score: part, count: partners.length,   applicable: part !== null },
      affiliates: { score: aff,  count: affiliates.length, applicable: aff !== null },
    },
    intelligence: {
      lastReviewDate: lastReview,
      daysSinceReview,
      reviewedThisWeek: daysSinceReview !== null && daysSinceReview <= 7,
    },
  };
}

// ── Cross-reference violations for a named entity ─────────────
async function getViolationsForName(base, name) {
  if (!name) return [];
  const words = name.toLowerCase().split(/\s+/).filter(w => w.length > 3);
  if (!words.length) return [];
  const formula = `OR(${words.map(w => `FIND('${w}',LOWER({CompanyName}))`).join(',')})`;
  return atGet(base, 'Violation_Database', formula, 'sort[0][field]=DateOfAction&sort[0][direction]=desc', 10).catch(() => []);
}

// ── Vendor intelligence: pre-fill from Marketing_Vendors ─────
async function prefillFromKnownVendor(base, vendorName, fields) {
  if (!vendorName) return fields;
  const known = await atGet(base, 'Marketing_Vendors',
    `FIND('${vendorName.toLowerCase().replace(/'/g,"\\'")}',LOWER({VendorName}))`, '', 1
  ).catch(() => []);
  if (!known.length) return fields;
  const k = known[0].fields;
  if (!fields.DPAStatus && k.DPAStatus) fields.DPAStatus = k.DPAStatus;
  if (!fields.PrivacyPolicyUrl && k.PrivacyPolicyUrl) fields.PrivacyPolicyUrl = k.PrivacyPolicyUrl;
  if (!fields.TransferDestination && k.TransferDestination) fields.TransferDestination = k.TransferDestination;
  if (!fields.ICORiskLevel) fields.ICORiskLevel = k.ICORiskLevel || 'Low';
  const intel = {
    source: 'sendwize_curated',
    vendorLegalName: k.VendorLegalName || vendorName,
    icoRegistered: k.ICORegistered || 'Unknown',
    icoRegistrationNumber: k.ICORegistrationNumber || null,
    dpaStatus: k.DPAStatus || 'Unknown',
    dpaUrl: k.PrivacyPolicyUrl || null,
    transferMechanism: k.TransferMechanism || k.TransferMechanismConfirmed || null,
    transferDestination: k.TransferDestination || null,
    breachHistory: k.BreachHistory || 'None publicly disclosed.',
    certifications: k.Certifications || null,
    subProcessorDisclosure: k.SubProcessorDisclosure || 'Unknown',
    lastChecked: k.LastVerified || new Date().toISOString().split('T')[0],
    confidence: 'high',
    findings: [],
  };
  if (k.ICORegistered === 'Yes' || (k.ICORegistered || '').startsWith('Yes')) {
    intel.findings.push({ finding: 'Registered with the ICO', evidence: 'ICO Data Protection Register — registration ' + (k.ICORegistrationNumber || 'confirmed') + '. ' + ICO_REGISTER_NOTE, type: 'verified', status: 'info' });
  }
  if (k.DPAStatus === 'Confirmed') {
    intel.findings.push({ finding: 'Data Processing Agreement available', evidence: k.PrivacyPolicyUrl || 'Vendor documentation', type: 'vendor_documented', status: 'passed' });
  }
  if (k.BreachHistory && k.BreachHistory !== 'None publicly disclosed.') {
    intel.findings.push({ finding: 'Breach history on record', evidence: k.BreachHistory, type: 'public_source', status: 'needs_attention' });
  } else {
    intel.findings.push({ finding: 'No relevant breach history identified', evidence: 'Public disclosure review — no incidents found in sources reviewed', type: 'public_source', status: 'passed' });
  }
  if (k.TransferMechanism || k.TransferMechanismConfirmed || k.TransferDestination) {
    const dest = k.TransferDestination || fields.TransferDestination || '';
    const t = transferPosition({ destination: dest, mechanism: k.TransferMechanism || k.TransferMechanismConfirmed, intlTransferOccurs: k.IntlTransferOccurs });
    intel.findings.push({ finding: 'UK transfer position: ' + t.label, evidence: (t.detail ? t.detail + ' ' : '') + (dest ? 'Data held in ' + dest + '.' : ''), type: 'vendor_documented', status: t.ok ? 'passed' : 'needs_attention' });
  }
  if (k.Certifications) {
    intel.findings.push({ finding: 'Security certifications held', evidence: k.Certifications, type: 'vendor_documented', status: 'passed' });
  }
  fields.IntelligenceJson = JSON.stringify(intel);
  fields.ComplianceScore = calculateVendorScore(intel, fields);
  fields.ScoreBreakdownJson = JSON.stringify(buildScoreBreakdown(intel, fields));
  return fields;
}

// ── Vendor intelligence: assess unknown vendor via Claude ─────
async function assessUnknownVendor(vendorName, fields) {
  if (!process.env.ANTHROPIC_API_KEY) return fields;
  try {
    const r = await withTimeout(claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        max_tokens: 1200,
        tools: [{ type: 'web_search_20250305', name: 'web_search' }],
        messages: [{ role: 'user', content: `Research the company "${vendorName}" as a marketing/data technology vendor used by UK businesses. Find:\n1. Their correct legal entity name\n2. ICO Data Protection Register entry (registration number if found)\n3. Whether they publish a Data Processing Agreement / DPA (find the URL)\n4. Where they store/process data (countries)\n5. The UK transfer tool they use for UK customer data (ICO IDTA, UK Addendum to the EU SCCs, UK Extension to the Data Privacy Framework, BCRs). Say exactly what they name; EU SCCs or EU-US DPF without a UK tool is not enough\n6. Any known data breaches or security incidents\n7. Security certifications (SOC 2, ISO 27001, etc)\n8. Any ICO, ASA, or CMA enforcement actions against them\n\nReturn ONLY a JSON object with these exact keys:\n{"vendorLegalName":"","icoRegistered":"Yes|No|Unknown","icoRegistrationNumber":"","dpaUrl":"","transferDestination":"","transferMechanism":"","breachHistory":"None publicly disclosed.|description if found","certifications":"","enforcementHistory":"None identified in sources reviewed.|description if found","confidence":"high|medium|low"}\nNo other text.` }],
      }),
    }), 20000);
    if (!r.ok) return fields;
    const data = await r.json();
    const text = data.content?.find(b => b.type === 'text')?.text || '';
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return fields;
    const result = JSON.parse(match[0]);
    const intel = {
      source: 'automated_assessment',
      vendorLegalName: result.vendorLegalName || vendorName,
      icoRegistered: result.icoRegistered || 'Unknown',
      icoRegistrationNumber: result.icoRegistrationNumber || null,
      dpaStatus: result.dpaUrl ? 'Available' : 'Unknown',
      dpaUrl: result.dpaUrl || null,
      transferMechanism: result.transferMechanism || null,
      transferDestination: result.transferDestination || null,
      breachHistory: result.breachHistory || 'No information found.',
      certifications: result.certifications || null,
      enforcementHistory: result.enforcementHistory || 'None identified in sources reviewed.',
      lastChecked: new Date().toISOString().split('T')[0],
      confidence: result.confidence || 'medium',
      findings: [],
    };
    // ICO registration is information only (processors do not pay the ICO fee),
    // and this came from AI web search, so it is labelled as an AI assessment.
    if (result.icoRegistered === 'Yes') {
      intel.findings.push({ finding: 'Appears on the ICO register', evidence: 'ICO Data Protection Register' + (result.icoRegistrationNumber ? ' — ' + result.icoRegistrationNumber : '') + '. ' + ICO_REGISTER_NOTE, type: 'ai_assessment', status: 'info' });
    } else {
      intel.findings.push({ finding: result.icoRegistered === 'No' ? 'Not found on the ICO register' : 'ICO registration not confirmed', evidence: ICO_REGISTER_NOTE + ' It only matters if this vendor also uses your data for its own purposes.', type: 'ai_assessment', status: 'info' });
    }
    if (result.dpaUrl) {
      intel.findings.push({ finding: 'DPA documentation found', evidence: result.dpaUrl, type: 'vendor_documented', status: 'passed' });
      if (!fields.PrivacyPolicyUrl) fields.PrivacyPolicyUrl = result.dpaUrl;
    } else {
      intel.findings.push({ finding: 'No public DPA found', evidence: 'Web search did not find a published Data Processing Agreement. Request directly from vendor.', type: 'not_available', status: 'needs_attention' });
    }
    if (result.breachHistory && result.breachHistory !== 'None publicly disclosed.') {
      intel.findings.push({ finding: 'Breach or security incident on record', evidence: result.breachHistory, type: 'public_source', status: 'needs_attention' });
    } else {
      intel.findings.push({ finding: 'No relevant breach history identified', evidence: 'No publicly disclosed incidents found in sources reviewed', type: 'public_source', status: 'passed' });
    }
    if (result.transferDestination) {
      const t = transferPosition({ destination: result.transferDestination, mechanism: result.transferMechanism });
      intel.findings.push({ finding: 'UK transfer position: ' + t.label, evidence: result.transferDestination + (result.transferMechanism ? ' — ' + result.transferMechanism : '') + (t.detail ? '. ' + t.detail : ''), type: 'ai_assessment', status: t.ok ? 'passed' : 'needs_attention' });
      if (!fields.TransferDestination) fields.TransferDestination = result.transferDestination;
    }
    if (result.certifications) {
      intel.findings.push({ finding: 'Security certifications identified', evidence: result.certifications, type: 'vendor_documented', status: 'passed' });
    }
    if (result.enforcementHistory && result.enforcementHistory !== 'None identified in sources reviewed.') {
      intel.findings.push({ finding: 'Relevant enforcement history', evidence: result.enforcementHistory, type: 'public_source', status: 'needs_attention' });
      fields.ICORiskLevel = 'Medium';
    }
    fields.IntelligenceJson = JSON.stringify(intel);
    fields.ComplianceScore = calculateVendorScore(intel, fields);
    fields.ScoreBreakdownJson = JSON.stringify(buildScoreBreakdown(intel, fields));
    fields.LastAutoChecked = new Date().toISOString().split('T')[0];
    return fields;
  } catch (e) {
    console.error('Vendor assessment non-fatal:', e);
    return fields;
  }
}

// ── Deterministic vendor score ────────────────────────────────
function calculateVendorScore(intel, fields = {}) {
  return Object.values(buildScoreBreakdown(intel, fields)).reduce((s, c) => s + c.score, 0);
}

// ── Marketing checks: how the USER uses each platform ─────────
// Self-assessed by the user. Each check names the rule it maps to.
const MARKETING_CATEGORY_LABELS = {
  esp: 'Email platform', sms: 'SMS platform', crm: 'CRM', analytics: 'Analytics & tracking',
  advertising: 'Advertising platform', payments: 'Payments', support: 'Customer support',
  forms: 'Forms & surveys', agency: 'Agency', other: 'Other',
};

const MARKETING_CHECKS = {
  esp: [
    { id: 'esp_consent_source', label: 'Only consented contacts imported', question: 'Do you only upload contacts with a recorded consent or valid soft opt-in to this platform?', rule: 'PECR Reg 22(2)–(3)', regulator: 'ICO', severity: 'critical', fixType: 'consent_record_missing' },
    { id: 'esp_suppression', label: 'Suppression synced from all sources', question: 'Are unsubscribes and objections from every other tool and channel synced to this platform before each send?', rule: 'PECR Reg 22 · UK GDPR Art 21(3)', regulator: 'ICO', severity: 'critical', fixType: 'suppression_not_synced' },
    { id: 'esp_unsubscribe', label: 'Opt-out in every message', question: 'Does every marketing email include a simple, free way to opt out that is honoured promptly?', rule: 'PECR Reg 22(3)(c), Reg 23', regulator: 'ICO', severity: 'high', fixType: 'missing_unsubscribe' },
    { id: 'esp_sender', label: 'Sender identity clear', question: 'Do the From name and address clearly identify your organisation, with a valid reply address?', rule: 'PECR Reg 23', regulator: 'ICO', severity: 'high', fixType: 'sender_identity_unclear' },
  ],
  sms: [
    { id: 'sms_consent_source', label: 'Only consented numbers imported', question: 'Do you only send SMS to numbers with recorded consent or valid soft opt-in?', rule: 'PECR Reg 22(2)–(3)', regulator: 'ICO', severity: 'critical', fixType: 'consent_record_missing' },
    { id: 'sms_stop', label: 'STOP works and syncs', question: 'Does every SMS include a free opt-out (e.g. reply STOP), with opt-outs synced to all channels?', rule: 'PECR Reg 22(3)(c), Reg 23', regulator: 'ICO', severity: 'high', fixType: 'missing_unsubscribe' },
    { id: 'sms_sender', label: 'Sender ID identifies you', question: 'Does the sender ID make clear the message is from your organisation?', rule: 'PECR Reg 23', regulator: 'ICO', severity: 'high', fixType: 'sender_identity_unclear' },
  ],
  crm: [
    { id: 'crm_provenance', label: 'Consent provenance stored', question: 'For each contact, does the CRM store when and how consent was given and the wording shown?', rule: 'UK GDPR Art 7(1)', regulator: 'ICO', severity: 'critical', fixType: 'consent_provenance_missing' },
    { id: 'crm_objection', label: 'Opt-outs reach sending tools', question: 'When someone opts out or objects in the CRM, does that reach every platform you send from?', rule: 'UK GDPR Art 21(3)', regulator: 'ICO', severity: 'critical', fixType: 'objection_not_synced' },
    { id: 'crm_retention', label: 'Old consent reviewed', question: 'Do you review or remove contacts whose consent is old or who have not engaged for a long time?', rule: 'UK GDPR Art 5(1)(e)', regulator: 'ICO', severity: 'medium', fixType: 'stale_consent_data' },
  ],
  analytics: [
    { id: 'an_prior_consent', label: 'Tags load only after consent (or exempt)', question: 'Do this tool\'s cookies or tags load only after the visitor opts in? Analytics used only to measure and improve your own site can be exempt from consent if visitors are told about it and given a simple, free way to object. Anything used for advertising or profiling still needs opt-in.', rule: 'PECR Reg 6 and Sch A1 (as amended by DUAA 2025 s.112)', regulator: 'ICO', severity: 'critical', fixType: 'tracking_without_consent' },
    { id: 'an_reject', label: 'Reject as easy as accept', question: 'Can visitors refuse non-essential cookies as easily as accepting them, on the first screen?', rule: 'PECR Reg 6 · ICO cookie guidance', regulator: 'ICO', severity: 'high', fixType: 'reject_not_equal' },
    { id: 'an_disclosed', label: 'Named in cookie notice', question: 'Is this tool named in your cookie or privacy notice, with its purpose?', rule: 'PECR Reg 6(2) · UK GDPR Art 13', regulator: 'ICO', severity: 'medium', fixType: 'cookie_not_disclosed' },
  ],
  advertising: [
    { id: 'ad_audience', label: 'List uploads have a lawful basis', question: 'If you upload customer lists (custom or matched audiences), is that covered by your lawful basis and disclosed in your privacy notice?', rule: 'UK GDPR Art 6, Art 13', regulator: 'ICO', severity: 'critical', fixType: 'custom_audience_no_basis' },
    { id: 'ad_pixel', label: 'Pixel loads only after consent', question: 'Does this platform\'s pixel or tag load only after cookie consent?', rule: 'PECR Reg 6', regulator: 'ICO', severity: 'critical', fixType: 'pixel_without_consent' },
    { id: 'ad_claims', label: 'Ads reviewed before launch', question: 'Is ad copy checked against the CAP Code and pricing rules before it goes live on this platform?', rule: 'CAP Code · DMCCA 2024', regulator: 'ASA', severity: 'high', fixType: 'ad_copy_unreviewed' },
  ],
  payments: [
    { id: 'pay_reuse', label: 'Payment data kept out of marketing', question: 'Is customer data from this provider kept out of marketing lists unless you have a separate basis (e.g. soft opt-in at checkout)?', rule: 'UK GDPR Art 5(1)(b) · PECR Reg 22(3)', regulator: 'ICO', severity: 'medium', fixType: 'purpose_creep' },
    { id: 'pay_checkout_optout', label: 'Opt-out offered at checkout', question: 'If you rely on soft opt-in from purchases, is a clear opt-out offered at the point of sale?', rule: 'PECR Reg 22(3)(c)', regulator: 'ICO', severity: 'high', fixType: 'soft_optin_no_optout' },
  ],
  support: [
    { id: 'sup_separate', label: 'Marketing opt-in kept separate', question: 'Is any marketing sign-up in chat or help flows a separate, unticked choice?', rule: 'UK GDPR Art 7(2) · PECR Reg 22', regulator: 'ICO', severity: 'medium', fixType: 'bundled_consent' },
    { id: 'sup_suppression', label: 'No marketing to opted-out customers', question: 'Are customers who opted out kept out of promotional messages sent through this tool?', rule: 'PECR Reg 22', regulator: 'ICO', severity: 'high', fixType: 'suppression_not_synced' },
  ],
  forms: [
    { id: 'form_specific', label: 'Consent wording is specific', question: 'Does the form name your organisation and the channels (email, SMS) people are signing up to?', rule: 'PECR Reg 22 · UK GDPR Art 4(11)', regulator: 'ICO', severity: 'critical', fixType: 'form_consent_not_specific' },
    { id: 'form_unticked', label: 'No pre-ticked or bundled boxes', question: 'Are marketing boxes unticked by default and separate from terms and conditions?', rule: 'UK GDPR Art 7(2)', regulator: 'ICO', severity: 'critical', fixType: 'bundled_consent' },
    { id: 'form_record', label: 'Each submission recorded', question: 'Is each consent saved with a timestamp and the version of the form shown?', rule: 'UK GDPR Art 7(1)', regulator: 'ICO', severity: 'high', fixType: 'consent_provenance_missing' },
  ],
  agency: [
    { id: 'ag_approval', label: 'You approve creative before launch', question: 'Does the agency get your sign-off on copy and claims before campaigns go live?', rule: 'CAP Code · DMCCA 2024', regulator: 'ASA', severity: 'high', fixType: 'ad_copy_unreviewed' },
    { id: 'ag_lists', label: 'Agency sends only to suppressed lists', question: 'Does the agency send only to lists you supply, with your suppression applied?', rule: 'PECR Reg 22', regulator: 'ICO', severity: 'critical', fixType: 'suppression_not_synced' },
    { id: 'ag_tracking', label: 'Agency tags respect consent', question: 'Do pixels or tags the agency adds go through your consent tool?', rule: 'PECR Reg 6', regulator: 'ICO', severity: 'high', fixType: 'tracking_without_consent' },
  ],
  other: [
    { id: 'oth_sends', label: 'Marketing sent only with consent', question: 'If this platform sends marketing, does it go only to consented contacts, with an opt-out?', rule: 'PECR Reg 22', regulator: 'ICO', severity: 'high', fixType: 'consent_record_missing' },
    { id: 'oth_tracks', label: 'Tracking only after consent', question: 'If it sets cookies or tags, do they load only after consent?', rule: 'PECR Reg 6', regulator: 'ICO', severity: 'high', fixType: 'tracking_without_consent' },
  ],
};

const SEVERITY_WEIGHT = { critical: 3, high: 2, medium: 1 };

function normaliseCategory(type, name) {
  const t = `${type || ''} ${name || ''}`.toLowerCase();
  if (/\b(sms|text messag|twilio|textlocal|esendex)/.test(t)) return 'sms';
  if (/(email|\besp\b|newsletter|mailchimp|klaviyo|brevo|dotdigital|activecampaign|omnisend|campaign monitor|constant contact|marketing cloud)/.test(t)) return 'esp';
  if (/(\bcrm\b|salesforce|pipedrive|zoho|hubspot)/.test(t)) return 'crm';
  if (/(analytic|hotjar|mixpanel|amplitude|tag manager|heatmap)/.test(t)) return 'analytics';
  if (/(advertis|\bads\b|google ads|meta ads|tiktok|linkedin)/.test(t)) return 'advertising';
  if (/(payment|stripe|paypal|adyen|worldpay|checkout)/.test(t)) return 'payments';
  if (/(support|helpdesk|intercom|zendesk|freshdesk|live chat)/.test(t)) return 'support';
  if (/(form|survey|typeform|jotform)/.test(t)) return 'forms';
  if (/(agenc|ogilvy|vccp|merkle|jellyfish|mediacom|mindshare)/.test(t)) return 'agency';
  return 'other';
}

function calculateMarketingScore(category, checks = {}) {
  const defs = MARKETING_CHECKS[category] || MARKETING_CHECKS.other;
  let total = 0, earned = 0;
  for (const d of defs) {
    const s = checks[d.id]?.status;
    if (s === 'not_applicable') continue;
    const w = SEVERITY_WEIGHT[d.severity] || 1;
    total += w;
    if (s === 'passed') earned += w;
    else if (s === 'needs_attention') earned += w * 0.5;
  }
  return total ? Math.round((earned / total) * 100) : 100;
}

function marketingGaps(mc) {
  if (!mc) return { gaps: [], unanswered: 0 };
  const defs = MARKETING_CHECKS[mc.category] || [];
  const gaps = defs.filter(d => ['not_evidenced', 'needs_attention'].includes(mc.checks?.[d.id]?.status));
  const unanswered = defs.filter(d => !mc.checks?.[d.id]?.status).length;
  return { gaps, unanswered };
}

// (v7.6: repaired — this function's opening line had been split from its body by a paste)
function buildScoreBreakdown(intel, fields = {}) {
  const dpaStatus = fields.DPAStatus || fields.AgreementStatus || intel.dpaStatus || 'Unknown';
  const dpaConfirmed = DPA_CONFIRMED.includes(dpaStatus) || intel.dpaStatus === 'Confirmed';
  const enforcement = hasRelevantEnforcement(intel);
  const transfer = transferPosition({ destination: intel.transferDestination || fields.TransferDestination, mechanism: intel.transferMechanism });
  const days = intel.lastChecked ? Math.floor((Date.now() - new Date(intel.lastChecked)) / 86400000) : 999;
  return {
    // v7.8: ICO registration no longer scored (the fee is paid by controllers,
    // not processors); its 15 points moved to the agreement and transfers.
    dpa:            { max: 35, score: dpaConfirmed ? 35 : intel.dpaUrl ? 23 : 0, label: dpaConfirmed ? 'Confirmed' : intel.dpaUrl ? 'Available but not confirmed' : 'Not found' },
    enforcement:    { max: 20, score: enforcement ? 5 : 20, label: enforcement ? 'Relevant history found' : 'No relevant actions identified' },
    transfers:      { max: 25, score: transfer.ok ? 25 : transfer.status === 'needs_uk_tool' ? 12 : transfer.status === 'unknown' ? 8 : 0, label: transfer.label },
    freshness:      { max: 10, score: days <= 90 ? 10 : days <= 180 ? 6 : 2, label: days <= 90 ? 'Current' : days <= 180 ? 'Review recommended' : 'Stale' },
    certifications: { max: 10, score: intel.certifications ? 10 : 0, label: intel.certifications || 'None identified' },
  };
}

function safeJSON(s, fallback) { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } }

function hasRelevantEnforcement(intel) {
  if ((intel.enforcementRelevant || []).length) return true;
  const h = intel.enforcementHistory;
  return !!h && h !== 'None identified in sources reviewed.' && h !== 'None publicly disclosed.';
}


// ── Enforcement relevance filter ──────────────────────────────
async function getRelevantEnforcement(base, name, entityType, relationshipContext) {
  if (!name) return { relevant: [], rejected: [], summary: 'No name provided.' };
  const candidates = await getViolationsForName(base, name);

  // If no candidates in Violation_Database AND we have Claude, do a web search
  if (!candidates.length && process.env.ANTHROPIC_API_KEY) {
    try {
      const r = await withTimeout(claudeFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          max_tokens: 800,
          tools: [{ type: 'web_search_20250305', name: 'web_search' }],
          messages: [{ role: 'user', content: `Search for any ICO, ASA, or CMA enforcement actions, fines, or regulatory rulings against "${name}" in the UK. Check ico.org.uk/action-weve-taken/enforcement/ and asa.org.uk/codes-and-rulings/rulings.html specifically.\n\nIf you find any relevant enforcement actions, return a JSON array:\n[{"regulator":"ICO|ASA|CMA","date":"YYYY-MM-DD","violation":"brief description","fine":number_or_null,"source":"URL where found","sameEntity":true,"relevanceNote":"why this is relevant","claimTypes":["pricing_claim|urgency_claim|scarcity_claim|free_claim|health_claim|comparative_claim|guarantee_claim|environmental_claim|consent|other"]}]\n\nIf you find NO relevant enforcement actions, return exactly:\n[]\n\nNo other text.` }],
        }),
      }), 20000);
      if (r.ok) {
        const data = await r.json();
        const text = data.content?.find(b => b.type === 'text')?.text || '';
        const match = text.match(/\[[\s\S]*\]/);
        if (match) {
          const webResults = JSON.parse(match[0]);
          if (webResults.length) {
            const relevant = webResults.map(w => ({
              CompanyName: name,
              Regulator: w.regulator || '',
              DateOfAction: w.date || '',
              Violation: w.violation || '',
              FineAmount: w.fine || null,
              source: w.source || 'Web search',
              relevanceNote: w.relevanceNote || 'Found via web search',
              sameEntity: w.sameEntity !== false,
              claimTypes: Array.isArray(w.claimTypes) ? w.claimTypes : [],
              webSearchResult: true,
            }));
            return { relevant, rejected: [], summary: relevant.length + ' enforcement action' + (relevant.length !== 1 ? 's' : '') + ' identified via web search.', source: 'web_search' };
          }
        }
      }
    } catch (e) { console.error('Enforcement web search non-fatal:', e); }
    return { relevant: [], rejected: [], summary: 'No relevant enforcement actions identified in the sources reviewed.', source: 'web_search' };
  }

  if (!candidates.length) return { relevant: [], rejected: [], summary: 'No relevant enforcement actions identified in the sources reviewed.' };

  if (!process.env.ANTHROPIC_API_KEY) {
    return { relevant: candidates.map(v => ({ ...v.fields, recordId: v.id, relevanceNote: 'Relevance check unavailable' })), rejected: [], summary: candidates.length + ' candidate match(es) — relevance not verified.' };
  }
  try {
    const candidateSummaries = candidates.slice(0, 10).map(v => ({
      company: v.fields.CompanyName || '', regulator: v.fields.Regulator || '',
      date: v.fields.DateOfAction || '', violation: (v.fields.Violation || '').slice(0, 250),
      fine: v.fields.FineAmount || null,
    }));
    const r = await withTimeout(claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        max_tokens: 800,
        messages: [{ role: 'user', content: `I searched for enforcement actions related to "${name}" (a ${entityType || 'marketing vendor'} used as a ${relationshipContext || 'data processor'}).\n\nThese candidate results came back:\n${JSON.stringify(candidateSummaries)}\n\nFor EACH candidate, determine:\n1. Is this definitely the same organisation (or parent/subsidiary)?\n2. Is the enforcement action relevant to their role as a ${relationshipContext || 'data processor/marketing platform'}?\n3. Is it relevant to a UK marketer using this vendor?\n\nReturn ONLY a JSON array where each element has:\n{"index":0,"relevant":true|false,"sameEntity":true|false,"relevanceNote":"one sentence explaining why included or excluded"}\nNo other text.` }],
      }),
    }), 15000);
    if (!r.ok) throw new Error('API ' + r.status);
    const data = await r.json();
    const text = data.content?.find(b => b.type === 'text')?.text || '';
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) throw new Error('No JSON array');
    const assessments = JSON.parse(match[0]);
    const relevant = [], rejected = [];
    assessments.forEach(a => {
      const candidate = candidates[a.index];
      if (!candidate) return;
      const record = { ...candidate.fields, recordId: candidate.id, relevanceNote: a.relevanceNote || '', sameEntity: a.sameEntity, claimTypes: Array.isArray(a.claimTypes) ? a.claimTypes : [] };
      if (a.relevant && a.sameEntity) relevant.push(record);
      else rejected.push(record);
    });
    const summary = relevant.length
      ? relevant.length + ' relevant enforcement action' + (relevant.length !== 1 ? 's' : '') + ' identified.'
      : 'No relevant enforcement actions identified in the sources reviewed.';
    return { relevant, rejected, summary };
  } catch (e) {
    console.error('Enforcement relevance filter non-fatal:', e);
    return { relevant: candidates.map(v => ({ ...v.fields, recordId: v.id, relevanceNote: 'Relevance check unavailable' })), rejected: [], summary: candidates.length + ' candidate match(es) — relevance not verified.' };
  }
}


// ── Fix generation helper (fire-and-forget) ──────────────────
function generateFix(payload) {
  return fetch(`${APP_URL}/api/generate-fix`, {
    method: 'POST',
    headers: internalHeaders(),
    body: JSON.stringify(payload),
  }).catch(e => console.error('generate-fix non-fatal:', e));
}

async function fixExistsFor(base, userId, sourceRecordId, fixType) {
  if (!sourceRecordId) return false;
  const formula = `AND({UserID}='${userId}',{SourceRecordId}='${sourceRecordId}',{FixType}='${fixType}',{Status}!='completed',{Status}!='dismissed')`;
  const existing = await atGet(base, 'Compliance_Fixes', formula, '', 1).catch(() => []);
  return existing.length > 0;
}

// ── REPORT handler ────────────────────────────────────────────
const REPORT_TABLES = {
  ai: 'AI_Compliance_Checks', email: 'Email_Scans', audit: 'Database_Audits',
  vendor: 'Vendor_Register', suppression: 'Suppression_Checks',
  dossier: 'Campaign_Dossiers', pecr: 'Suppression_Checks',
  audience: 'Audience_Read_Campaigns', partner: 'Partner_Register',
  affiliate: 'Affiliate_Register', competitor: 'Competitor_Watch',
  simulation: 'Simulations',
};
async function handleReport(req, res) {
  const { recordId, type } = req.query;
  if (!recordId || !type) return res.status(400).json({ error: 'Missing recordId or type' });
  if (!isRecordId(recordId)) return res.status(400).json({ error: 'Invalid recordId' });
  const tableName = REPORT_TABLES[type];
  if (!tableName) return res.status(400).json({ error: 'Invalid report type' });
  const base = airtableBase();
  try {
    const records = await atGet(base, tableName, `RECORD_ID()='${recordId}'`, '', 1);
    return res.json(records[0] || null);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

// ── VENDORS handler ───────────────────────────────────────────
async function handleVendors(req, res) {
  try {
    const records = await atGet(airtableBase(), 'Marketing_Vendors', '', 'sort[0][field]=VendorName', 200);
    const vendors = records.map(r => ({
      name:                  r.fields.VendorName || '',
      vendorType:            r.fields.VendorType || '',
      icoRegistrationStatus: r.fields.ICORegistered || 'Unknown',
      dpaStatus:             r.fields.DPAStatus || 'Unknown',
      dpaLink:               r.fields.PrivacyPolicyUrl || '',
      internationalTransfer: r.fields.TransferMechanismConfirmed || 'Unknown',
      knownBreachHistory:    r.fields.BreachHistory || '',
      lastVerified:          r.fields.LastVerified || '',
    }));
    return res.json({ vendors });
  } catch (e) {
    return res.json({ vendors: [] });
  }
}

// ── VIOLATIONS handler ────────────────────────────────────────
async function handleViolations(req, res) {
  const { violationType, keyword, sector } = req.query;
  const filters = [];
  if (violationType) filters.push(`{ViolationType}='${violationType}'`);
  if (sector)        filters.push(`{Sector}='${sector}'`);
  if (keyword) {
    const kw = keyword.toLowerCase();
    filters.push(`OR(FIND('${kw}',LOWER({Violation})),FIND('${kw}',LOWER({CompanyName})))`);
  }
  const formula = filters.length ? `AND(${filters.join(',')})` : '';
  try {
    const records  = await atGet(airtableBase(), 'Violation_Database', formula, 'sort[0][field]=DateOfAction&sort[0][direction]=desc', 20);
    const totalFines = records.reduce((s, v) => s + (v.fields.FineAmount || 0), 0);
    return res.json({ violations: records, stats: { total: records.length, totalFines, avgFine: records.length ? Math.round(totalFines / records.length) : 0 } });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

// ── LOAD handler ──────────────────────────────────────────────
async function handleLoad(req, res) {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const fixesRes = await fetch(`${APP_URL}/api/fixes?action=get&userId=${userId}`, { headers: internalHeaders() });
  if (!fixesRes.ok) return res.status(fixesRes.status).json({ error: 'Failed to load compliance data' });
  return res.status(200).json(await fixesRes.json());
}

// ── HISTORY handler ───────────────────────────────────────────
async function handleHistory(req, res) {
  const { type, userId } = req.query;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const tableMap = {
    audit:       { table: 'Database_Audits',        sort: 'AuditDate'   },
    vendor:      { table: 'Vendor_Register',         sort: 'LastChecked' },
    ai:          { table: 'AI_Compliance_Checks',    sort: 'CheckDate'   },
    suppression: { table: 'Suppression_Checks',      sort: 'CheckDate'   },
    audience:    { table: 'Audience_Read_Campaigns', sort: 'SendDate'    },
    partner:     { table: 'Partner_Register',         sort: 'LastChecked' },
    affiliate:   { table: 'Affiliate_Register',       sort: 'LastChecked' },
    competitor:  { table: 'Competitor_Watch',          sort: 'LastAutoChecked' },
    simulation:  { table: 'Simulations',               sort: 'CreatedAt' },
  };
  if (!type || !tableMap[type]) return res.status(400).json({ error: `type must be one of: ${Object.keys(tableMap).join(' | ')}` });
  const { table, sort } = tableMap[type];
  try {
    const records = await atGet(airtableBase(), table, `{UserID}='${userId}'`, `sort[0][field]=${sort}&sort[0][direction]=desc`, 50);
    return res.json({ records });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

// ── REGISTER handler (Vendor_Register — processors) — v7.5 ──
async function handleRegister(req, res) {
  const base = airtableBase();
  const userId = req.body?.userId || req.query?.userId;

  if (req.method === 'DELETE') {
    const { recordId } = req.query;
    if (!recordId) return res.status(400).json({ error: 'recordId required' });
    try {
      await atDelete(base, 'Vendor_Register', recordId);
      return res.json({ deleted: true });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (req.method === 'POST') {
    const { recordId, vendor } = req.body;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    if (!vendor) return res.status(400).json({ error: 'vendor data required' });
    let fields = {
      UserID: userId, VendorName: vendor.VendorName, VendorType: vendor.VendorType,
      Category: vendor.Category, VendorUseCase: vendor.VendorUseCase,
      DPAStatus: vendor.DPAStatus, AgreementStatus: vendor.AgreementStatus,
      AgreementType: vendor.AgreementType, AgreementDate: vendor.AgreementDate,
      PrivacyPolicyUrl: vendor.PrivacyPolicyUrl || vendor.DPALink,
      DataProcessed: Array.isArray(vendor.DataProcessed) ? JSON.stringify(vendor.DataProcessed) : vendor.DataProcessed,
      TransferDestination: vendor.TransferDestination,
      ContactVolume: vendor.ContactVolume || null,
      ComplianceScore: vendor.ComplianceScore ?? null,
      ICORiskLevel: vendor.ICORiskLevel, ASARiskLevel: vendor.ASARiskLevel, CMARiskLevel: vendor.CMARiskLevel,
      DPAClauseResults: vendor.DPAClauseResults,
      PrivacyReviewResults: vendor.PrivacyReviewResults,
      Notes: vendor.Notes,
      LastChecked: recordId ? undefined : new Date().toISOString().split('T')[0],
      LastAutoChecked: vendor.LastAutoChecked,
    };

    // v7.5: On create — pre-fill from Marketing_Vendors or assess unknown vendor
    if (!recordId && vendor.VendorName) {
      try {
        fields = await prefillFromKnownVendor(base, vendor.VendorName, fields);
        if (!fields.IntelligenceJson) {
          fields = await assessUnknownVendor(vendor.VendorName, fields);
        }
      } catch (e) { console.error('Vendor intelligence non-fatal:', e); }
      try {
        const enforcement = await getRelevantEnforcement(base, vendor.VendorName, vendor.VendorType || 'marketing platform', 'data processor');
        if (enforcement.relevant.length) {
          fields.ICORiskLevel = enforcement.relevant.length >= 2 ? 'High' : 'Medium';
          try {
            const intel = JSON.parse(fields.IntelligenceJson || '{}');
            intel.enforcementRelevant = enforcement.relevant;
            intel.enforcementSummary = enforcement.summary;
            fields.IntelligenceJson = JSON.stringify(intel);
            fields.ComplianceScore = calculateVendorScore(intel, fields);
            fields.ScoreBreakdownJson = JSON.stringify(buildScoreBreakdown(intel, fields));
          } catch (e) {}
        }
        fields.EnforcementRelevanceJson = JSON.stringify({ relevant: enforcement.relevant, rejected: enforcement.rejected, summary: enforcement.summary });
      } catch (e) { console.error('Enforcement check non-fatal:', e); }
    }

    // v7.8: a new vendor picks up the latest Site Sweep evidence for its trackers
    if (!recordId && vendor.VendorName) {
      try {
        const sweep = await latestSweep(base, userId);
        const tracker = sweep?.trackers.find(t => trackerMatchesVendor(t, vendor.VendorName));
        if (tracker) {
          const category = fields.Category && MARKETING_CHECKS[fields.Category] ? fields.Category : normaliseCategory(fields.VendorType, fields.VendorName);
          const mc = { category, checks: {} };
          const checks = applySweepEvidence(mc, tracker, sweep);
          if (checks) {
            mc.checks = checks;
            fields.MarketingChecksJson = JSON.stringify(mc);
            fields.MarketingScore = calculateMarketingScore(category, checks);
            fields.Category = category;
          }
        }
      } catch (e) { console.error('Site Sweep evidence non-fatal:', e); }
    }

    try {
      const record = recordId
        ? await atPatch(base, 'Vendor_Register', recordId, fields)
        : await atCreate(base, 'Vendor_Register', fields);

      const dpaStatus = vendor.DPAStatus || vendor.AgreementStatus || fields.DPAStatus || fields.AgreementStatus;
      let fixGenerated = false;
      const dpaTouched = !recordId || vendor.DPAStatus !== undefined || vendor.AgreementStatus !== undefined;
      if (dpaTouched && !isDPAConfirmed(dpaStatus)) {
        const sourceId = record?.id || recordId;
        const already  = await fixExistsFor(base, userId, sourceId, 'dpa_breach');
        if (!already) {
          generateFix({
            userId, fixType: 'dpa_breach', tool: 'Relationships Register',
            description: `Processor '${vendor.VendorName}' registered without a confirmed Article 28 Data Processing Agreement (current status: ${dpaStatus || 'Unknown'}). UK GDPR Article 28 requires a written DPA before personal data is shared with a processor.`,
            severity: 'high', sourceRecordId: sourceId,
          });
          fixGenerated = true;
        }
      }

      return res.json({ record, fixGenerated, dpaConfirmed: isDPAConfirmed(dpaStatus) });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}

// ── Site Sweep evidence (v7.8) ────────────────────────────────
// The member's most recent sweep that found anything, as
// { domain, sweptAt, trackers }.
async function latestSweep(base, userId) {
  const recs = await atGet(base, 'Site_Sweeps', `{UserID}='${userId}'`, 'sort[0][field]=LastSweptAt&sort[0][direction]=desc', 5).catch(() => []);
  for (const r of recs) {
    const sw = safeJSON(r.fields.SweepJson, null);
    if (!sw) continue;
    const trackers = Array.isArray(sw.trackers) ? sw.trackers : sweepTrackers({ seenInSource: sw.thirdParties || [] });
    return { domain: r.fields.Domain || sw.domain, sweptAt: sw.completedAt || r.fields.LastSweptAt, trackers };
  }
  return null;
}

// SWEEP-TRACKERS (internal, called by site-sweep.js after a run).
// Writes verified evidence onto the cookie check of every register vendor
// a tracker matches. No fixes are created here: Site Sweep already raised
// the site-wide cookie fix.
async function handleSweepTrackers(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { userId, domain, sweptAt, trackers } = req.body || {};
  if (!userId || !Array.isArray(trackers)) return res.status(400).json({ error: 'userId and trackers required' });
  const base = airtableBase();
  const processors = await atGet(base, 'Vendor_Register', `{UserID}='${userId}'`, '', 100).catch(() => []);
  let updated = 0;
  const matched = new Set();
  for (const r of processors) {
    const tracker = trackers.find(t => trackerMatchesVendor(t, r.fields.VendorName));
    if (!tracker) continue;
    matched.add(tracker.vendor);
    const mc = safeJSON(r.fields.MarketingChecksJson, null)
      || { category: r.fields.Category || normaliseCategory(r.fields.VendorType, r.fields.VendorName), checks: {} };
    if (!MARKETING_CHECKS[mc.category]) mc.category = 'other';
    const checks = applySweepEvidence(mc, tracker, { domain, sweptAt });
    if (!checks) continue;
    mc.checks = checks;
    try {
      await atPatch(base, 'Vendor_Register', r.id, { MarketingChecksJson: JSON.stringify(mc), MarketingScore: calculateMarketingScore(mc.category, checks), Category: mc.category });
      updated++;
    } catch (e) { console.error(`Sweep evidence patch failed for ${r.fields.VendorName}:`, e.message); }
  }
  return res.json({ updated, notInRegister: trackers.filter(t => !matched.has(t.vendor)).map(t => t.vendor) });
}

// ── BACKFILL-PROCESSOR-FIXES handler ─────────────────────────
async function handleBackfillProcessorFixes(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId required' });

  const base = airtableBase();
  const processors = await atGet(base, 'Vendor_Register', `{UserID}='${userId}'`, '', 100).catch(() => []);

  const results = { checked: processors.length, fixesGenerated: 0, skipped: 0, confirmed: 0 };

  for (const r of processors) {
    const dpaStatus = r.fields.DPAStatus || r.fields.AgreementStatus;
    if (isDPAConfirmed(dpaStatus)) { results.confirmed++; continue; }

    const already = await fixExistsFor(base, userId, r.id, 'dpa_breach');
    if (already) { results.skipped++; continue; }

    generateFix({
      userId, fixType: 'dpa_breach', tool: 'Relationships Register (backfill)',
      description: `Processor '${r.fields.VendorName}' has no confirmed Article 28 Data Processing Agreement on file (status: ${dpaStatus || 'Unknown'}). UK GDPR Article 28 requires a written DPA before personal data is shared with a processor.`,
      severity: 'high', sourceRecordId: r.id,
    });
    results.fixesGenerated++;
  }

  return res.json(results);
}

// ── CRON-STATUS handler ───────────────────────────────────────
async function handleCronStatus(req, res) {
  const base = airtableBase();
  const [recent, all] = await Promise.all([
    atGet(base, 'Sector_Intelligence_Feed', '', 'sort[0][field]=PublishedDate&sort[0][direction]=desc', 10).catch(() => []),
    atGet(base, 'Sector_Intelligence_Feed', '', 'sort[0][field]=WeekNumber&sort[0][direction]=desc', 100).catch(() => []),
  ]);
  const now = new Date();
  const sevenDaysAgo  = new Date(now.getTime() - 7  * 86400000);
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 86400000);
  const inLast7  = recent.filter(r => r.fields.PublishedDate && new Date(r.fields.PublishedDate) >= sevenDaysAgo).length;
  const inLast14 = recent.filter(r => r.fields.PublishedDate && new Date(r.fields.PublishedDate) >= fourteenDaysAgo).length;
  const mostRecent = recent[0];
  const mostRecentDate = mostRecent?.fields?.PublishedDate || null;
  const daysSinceMostRecent = mostRecentDate ? Math.floor((now - new Date(mostRecentDate)) / 86400000) : null;
  const weekCounts = {};
  all.forEach(r => { const w = r.fields.WeekNumber; if (w != null) weekCounts[w] = (weekCounts[w] || 0) + 1; });
  const recentWeeks = Object.entries(weekCounts).sort((a,b) => Number(b[0]) - Number(a[0])).slice(0, 6).map(([week, count]) => ({ weekNumber: Number(week), recordCount: count }));
  return res.json({
    totalRecords: all.length, inLast7Days: inLast7, inLast14Days: inLast14,
    mostRecent: mostRecent ? { companyName: mostRecent.fields.CompanyName || null, regulator: mostRecent.fields.Regulator || null, publishedDate: mostRecentDate, addedBy: mostRecent.fields.AddedBy || null, daysAgo: daysSinceMostRecent } : null,
    recentWeeks,
    healthCheck: { cronLikelyRunning: inLast14 > 0, warning: inLast14 === 0 ? 'No records in last 14 days — cron may not be running.' : daysSinceMostRecent > 14 ? 'Most recent record is stale.' : null },
  });
}

// ── MARKETING-CHECK handler (v7.5) ────────────────────────────
async function handleMarketingCheck(req, res) {
  if (req.method === 'GET') return res.json({ categories: MARKETING_CHECKS, labels: MARKETING_CATEGORY_LABELS });

  const { userId, recordId, checkId, status, note, category } = req.body || {};
  if (!userId || !recordId) return res.status(400).json({ error: 'userId and recordId required' });
  const VALID = ['passed', 'needs_attention', 'not_evidenced', 'not_applicable', null];
  if (checkId && !VALID.includes(status)) return res.status(400).json({ error: 'Invalid status' });

  const base = airtableBase();
  const rec = (await atGet(base, 'Vendor_Register', `RECORD_ID()='${recordId}'`, '', 1))[0];
  if (!rec) return res.status(404).json({ error: 'Record not found' });
  if (rec.fields.UserID !== userId) return res.status(403).json({ error: 'Not authorised' });

  const mc = safeJSON(rec.fields.MarketingChecksJson, null)
    || { category: rec.fields.Category || normaliseCategory(rec.fields.VendorType, rec.fields.VendorName), checks: {} };
  if (!MARKETING_CHECKS[mc.category]) mc.category = 'other';
  if (category) {
    if (!MARKETING_CHECKS[category]) return res.status(400).json({ error: 'Unknown category' });
    mc.category = category;
  }

  let fixGenerated = false;
  if (checkId) {
    const def = MARKETING_CHECKS[mc.category].find(d => d.id === checkId);
    if (!def) return res.status(400).json({ error: 'Check does not belong to this category' });
    if (status === null) delete mc.checks[checkId];
    else mc.checks[checkId] = { status, note: note || '', updatedAt: new Date().toISOString().split('T')[0] };

    if ((status === 'not_evidenced' || status === 'needs_attention') && def.severity !== 'medium') {
      const already = await fixExistsFor(base, userId, recordId, def.fixType);
      if (!already) {
        generateFix({
          userId, fixType: def.fixType, tool: 'Relationships Register',
          description: `${rec.fields.VendorName}: ${def.label} — ${status === 'not_evidenced' ? 'not evidenced' : 'needs attention'}. ${def.question} (${def.rule})`,
          severity: def.severity === 'critical' ? 'critical' : 'high', sourceRecordId: recordId,
        });
        fixGenerated = true;
      }
    }
  }

  const marketingScore = calculateMarketingScore(mc.category, mc.checks);
  await atPatch(base, 'Vendor_Register', recordId, { MarketingChecksJson: JSON.stringify(mc), MarketingScore: marketingScore, Category: mc.category });
  return res.json({ checks: mc, marketingScore, fixGenerated });
}


const AD_ACTIVITIES      = ['joint_ads', 'co_branded_content', 'influencer'];
const PRICING_ACTIVITIES = ['joint_ads', 'co_branded_content', 'lead_generation'];

// Which agreement a partner needs depends on how data is shared.
function partnerAgreementRequirement(f) {
  const rel = f.DataRelationship || 'unknown';
  if (rel === 'none')                    return { rel, required: null, ok: true };
  if (rel === 'joint_controller')        return { rel, required: 'Article 26 joint controller arrangement', ok: isDPAConfirmed(f.Article26Status), fixType: 'no_article26_agreement' };
  if (rel === 'independent_controllers') return { rel, required: 'data sharing agreement', ok: isDPAConfirmed(f.DataAgreementStatus), fixType: 'no_data_sharing_agreement' };
  if (rel === 'processor')               return { rel, required: 'Article 28 DPA', ok: isDPAConfirmed(f.DataAgreementStatus), fixType: 'dpa_breach' };
  return { rel: 'unknown', required: 'undetermined', ok: false, fixType: 'partner_relationship_undetermined' };
}

// Which checks apply to an affiliate depends on what it does with data.
function affiliateRequirements(f) {
  const role = f.AffiliateDataRole || 'unknown';
  const act  = (f.RelationshipActivity || f.AffiliateType || '').toLowerCase();
  return {
    role,
    agreement: role === 'our_list' ? 'Article 28 DPA'
             : (role === 'own_list' || role === 'lead_capture') ? 'marketing / data sharing agreement'
             : role === 'no_mailing' ? null : 'unknown',
    consentNaming:  ['own_list', 'lead_capture', 'unknown'].includes(role) && role !== 'no_mailing',
    senderIdentity: ['own_list', 'our_list'].includes(role) || (role === 'unknown' && act.includes('email')),
    landingPage:    role === 'lead_capture' || /lead|comparison|cashback/.test(act),
    adDisclosure:   act.includes('influencer'),
  };
}

function weightedScore(items) {
  const applicable = items.filter(i => i[0]);
  const total = applicable.reduce((s, i) => s + i[2], 0);
  const got   = applicable.filter(i => i[1]).reduce((s, i) => s + i[2], 0);
  return total ? (got / total) * 100 : 100;
}
const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;


// ── Consent wording analysis: shared with Third parties (_partner-watch.js) ──

async function handleConsentCheck(req, res) {
  const { userId, recordId, type, wording, tradingName, sourceUrl } = req.body || {};
  if (!userId || !recordId) return res.status(400).json({ error: 'userId and recordId required' });
  const table = type === 'partner' ? 'Partner_Register' : 'Affiliate_Register';
  const base = airtableBase();
  const rec = (await atGet(base, table, `RECORD_ID()='${recordId}'`, '', 1))[0];
  if (!rec) return res.status(404).json({ error: 'Record not found' });
  if (rec.fields.UserID !== userId) return res.status(403).json({ error: 'Not authorised' });

  const analysis = analyseConsentWording(wording, tradingName);
  const today = new Date().toISOString().split('T')[0];
  const patch = {
    ConsentCheckResultJson: JSON.stringify({ ...analysis, checkedAt: today, sourceUrl: sourceUrl || null }),
    ConsentChainVerified: analysis.result === 'pass',
  };
  if (type === 'partner') {
    patch.PartnerConsentWording = wording;
  } else {
    patch.ConsentWordingPasted = wording;
    patch.ConsentNameCheck = analysis.result;
    if (analysis.result === 'pass') patch.ConsentVerifiedDate = today;
    if (sourceUrl) {
      const urls = safeJSON(rec.fields.VerificationUrls, {});
      urls.signupPage = sourceUrl;
      patch.VerificationUrls = JSON.stringify(urls);
    }
  }
  await atPatch(base, table, recordId, patch);

  // Remember the trading name for next time
  if (tradingName) {
    const profile = (await atGet(base, 'User_Profile', `{UserID}='${userId}'`, '', 1).catch(() => []))[0];
    if (profile && profile.fields.TradingName !== tradingName) {
      atPatch(base, 'User_Profile', profile.id, { TradingName: tradingName }).catch(e => console.error('trading name save non-fatal:', e));
    }
  }
  return res.json({ analysis });
}


// ── PARTNER-REGISTER handler (v7.5 — relevance filter) ───────
async function handlePartnerRegister(req, res) {
  const base   = airtableBase();
  const userId = req.body?.userId || req.query?.userId;

  if (req.method === 'DELETE') {
    const { recordId } = req.query;
    if (!recordId) return res.status(400).json({ error: 'recordId required' });
    try { await atDelete(base, 'Partner_Register', recordId); return res.json({ deleted: true }); }
    catch (e) { return res.status(500).json({ error: e.message }); }
  }

  if (req.method === 'POST') {
    const { recordId, partner } = req.body;
    if (!userId)  return res.status(400).json({ error: 'userId required' });
    if (!partner) return res.status(400).json({ error: 'partner data required' });

    let violationCount = 0, lastViolationDate = null, lastViolationSummary = null;
    let reputationScore = 100, brandSafetyFlag = false, brandSafetyReason = null;
    let enforcementResult = null;
    if (!recordId && partner.PartnerName) {
      const activity = partner.RelationshipActivity || '';
      enforcementResult = await getRelevantEnforcement(base, partner.PartnerName, partner.PartnerType || 'partner', 'joint controller / co-marketing partner (' + activity + ')');
      violationCount = enforcementResult.relevant.length;
      if (enforcementResult.relevant[0]) {
        lastViolationDate    = enforcementResult.relevant[0].DateOfAction || null;
        lastViolationSummary = enforcementResult.relevant[0].Violation    || null;
      }
      for (const v of enforcementResult.relevant) {
        const daysAgo = v.DateOfAction ? Math.floor((Date.now() - new Date(v.DateOfAction)) / 86400000) : 365;
        reputationScore -= daysAgo < 180 ? 20 : daysAgo < 365 ? 12 : 6;
      }
      reputationScore = Math.max(0, reputationScore);
      if (reputationScore < 60 || violationCount >= 2) {
        brandSafetyFlag   = true;
        brandSafetyReason = `${violationCount} relevant enforcement action${violationCount !== 1 ? 's' : ''} identified in sources reviewed.`;
      }
    }

    const d = withDefaults(!recordId);

    const fields = {
      UserID: userId, PartnerName: partner.PartnerName, PartnerType: partner.PartnerType,
      RelationshipDescription: partner.RelationshipDescription,
      Article26Status: d(partner.Article26Status, 'Not yet'),
      Article26Date: partner.Article26Date,
      ConsentChainOwner: d(partner.ConsentChainOwner, 'Unknown'),
      ConsentChainVerified: d(partner.ConsentChainVerified, false),
      PrivacyPolicyUrl: partner.PrivacyPolicyUrl,
      ReputationScore: partner.ReputationScore ?? (recordId ? undefined : reputationScore),
      BrandSafetyFlag: partner.BrandSafetyFlag ?? (recordId ? undefined : brandSafetyFlag),
      BrandSafetyReason: partner.BrandSafetyReason || (recordId ? undefined : brandSafetyReason),
      ViolationCount: partner.ViolationCount ?? (recordId ? undefined : violationCount),
      LastViolationDate: partner.LastViolationDate || (recordId ? undefined : lastViolationDate),
      LastViolationSummary: partner.LastViolationSummary || (recordId ? undefined : lastViolationSummary),
      CampaignLog: partner.CampaignLog,
      CommercialTermsNotes: partner.CommercialTermsNotes,
      DataSharedDescription: partner.DataSharedDescription,
      ICORiskLevel: partner.ICORiskLevel,
      A26ClauseResults: partner.A26ClauseResults,
      PrivacyReviewResults: partner.PrivacyReviewResults,
      Notes: partner.Notes,
      AddedDate: recordId ? undefined : new Date().toISOString().split('T')[0],
      LastChecked: recordId ? undefined : new Date().toISOString().split('T')[0],
      EnforcementRelevanceJson: enforcementResult ? JSON.stringify({ relevant: enforcementResult.relevant, rejected: enforcementResult.rejected, summary: enforcementResult.summary }) : undefined,
      // v7.5 new
      RelationshipActivity: partner.RelationshipActivity,
      MarketingChannels: Array.isArray(partner.MarketingChannels) ? JSON.stringify(partner.MarketingChannels) : partner.MarketingChannels,
      AdComplianceReviewed: d(partner.AdComplianceReviewed, false),
      PricingComplianceReviewed: d(partner.PricingComplianceReviewed, false),
      // v7.5 new
      DataRelationship: d(partner.DataRelationship, 'unknown'),
      DataAgreementStatus: partner.DataAgreementStatus,
      PartnerConsentWording: partner.PartnerConsentWording,
      ConsentChainNotes: partner.ConsentChainNotes,
      AdLastReviewed: partner.AdLastReviewed,
      AdReviewResult: partner.AdReviewResult,
      PricingLastReviewed: partner.PricingLastReviewed,
      PricingReviewResult: partner.PricingReviewResult,
    };

    try {
      const record = recordId
        ? await atPatch(base, 'Partner_Register', recordId, fields)
        : await atCreate(base, 'Partner_Register', fields);

      const fixesGenerated = [];

if (!recordId) {
        const agr = partnerAgreementRequirement(fields);
        if (agr.rel === 'unknown') {
          generateFix({ userId, fixType: 'partner_relationship_undetermined', tool: 'Relationships Register', description: `Confirm whether personal data is shared with '${partner.PartnerName}' and on what basis (joint controllers, independent controllers, processor, or none). This decides which agreement you need.`, severity: 'medium', sourceRecordId: record?.id || null });
          fixesGenerated.push('partner_relationship_undetermined');
        } else if (agr.required && !agr.ok) {
          generateFix({ userId, fixType: agr.fixType, tool: 'Relationships Register', description: `Partner '${partner.PartnerName}' — ${agr.required} not confirmed.`, severity: 'high', sourceRecordId: record?.id || null });
          fixesGenerated.push(agr.fixType);
        }
      }
      return res.json({ record, reputationScore, brandSafetyFlag, violationCount, fixesGenerated });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}

// ── AFFILIATE-REGISTER handler (v7.3 preserved) ─────────────
async function handleAffiliateRegister(req, res) {
  const base   = airtableBase();
  const userId = req.body?.userId || req.query?.userId;

  if (req.method === 'DELETE') {
    const { recordId } = req.query;
    if (!recordId) return res.status(400).json({ error: 'recordId required' });
    try { await atDelete(base, 'Affiliate_Register', recordId); return res.json({ deleted: true }); }
    catch (e) { return res.status(500).json({ error: e.message }); }
  }

  if (req.method === 'POST') {
    const { recordId, affiliate } = req.body;
    if (!userId)    return res.status(400).json({ error: 'userId required' });
    if (!affiliate) return res.status(400).json({ error: 'affiliate data required' });

    let exposureLow = 0, exposureHigh = 0;
    if (!recordId || affiliate.TotalVolumeSent !== undefined) {
      const volume = affiliate.TotalVolumeSent || 0;
      if (!affiliate.ConsentChainVerified) {
        exposureLow  = Math.min(Math.round(volume * 0.02), 50000);
        exposureHigh = Math.min(Math.round(volume * 0.08), 225000);
      }
      if (affiliate.SenderIdentityCompliant === 'Unverified') {
        exposureLow  += 5000;
        exposureHigh += 30000;
      }
    }

    // v7.5: Enforcement relevance check on affiliate create
    let enforcementResult = null;
    if (!recordId && affiliate.AffiliateName) {
      enforcementResult = await getRelevantEnforcement(base, affiliate.AffiliateName, affiliate.AffiliateType || 'affiliate', 'third-party promoter / email affiliate').catch(() => null);
    }

    const d = withDefaults(!recordId);

    const fields = {
      UserID: userId, AffiliateName: affiliate.AffiliateName, AffiliateType: affiliate.AffiliateType,
      DPAStatus: d(affiliate.DPAStatus, 'Not yet'),
      AgreementDate: affiliate.AgreementDate,
      // ConsentChainVerified can only be set TRUE by the consent-check action (2.6).
      ConsentChainVerified: recordId ? (affiliate.ConsentChainVerified === false ? false : undefined) : false,
      ConsentChainNotes: affiliate.ConsentChainNotes,
      SenderIdentityCompliant: d(affiliate.SenderIdentityCompliant, 'Unverified'),
      SenderIdentityNotes: affiliate.SenderIdentityNotes,
      FromNameUsed: affiliate.FromNameUsed,
      PrivacyPolicyUrl: affiliate.PrivacyPolicyUrl,
      CampaignLog: affiliate.CampaignLog,
      TotalVolumeSent: affiliate.TotalVolumeSent || null,
      LastCampaignDate: affiliate.LastCampaignDate,
      ICORiskLevel: affiliate.ICORiskLevel,
      DPAClauseResults: affiliate.DPAClauseResults,
      PrivacyReviewResults: affiliate.PrivacyReviewResults,
      ExposureEstimateLow: exposureLow || null,
      ExposureEstimateHigh: exposureHigh || null,
      Notes: affiliate.Notes,
      LastChecked: recordId ? undefined : new Date().toISOString().split('T')[0],
      RelationshipActivity: affiliate.RelationshipActivity,
      MarketingMaterialsReviewed: d(affiliate.MarketingMaterialsReviewed, false),
      AdDisclosureCompliant: d(affiliate.AdDisclosureCompliant, 'Unverified'),
      LandingPageReviewed: d(affiliate.LandingPageReviewed, false),
      ConsentWordingPasted: affiliate.ConsentWordingPasted,
      ConsentNameCheck: affiliate.ConsentNameCheck,
      ConsentVerifiedDate: affiliate.ConsentVerifiedDate,
      VerificationUrls: affiliate.VerificationUrls,
      CreativeLastReviewed: affiliate.CreativeLastReviewed,
      CreativeReviewResult: affiliate.CreativeReviewResult,
      FromNameUsedVerified: affiliate.FromNameUsedVerified,
      EnforcementRelevanceJson: enforcementResult ? JSON.stringify({ relevant: enforcementResult.relevant, rejected: enforcementResult.rejected, summary: enforcementResult.summary }) : undefined,
    };

    try {
      const record = recordId
        ? await atPatch(base, 'Affiliate_Register', recordId, fields)
        : await atCreate(base, 'Affiliate_Register', fields);

      const fixesGenerated = [];

if (!recordId) {
        const r = affiliateRequirements(fields);
        const name = affiliate.AffiliateName;
        const add = (fixType, description, severity, extra = {}) => {
          generateFix({ userId, fixType, tool: 'Relationships Register', description, severity, sourceRecordId: record?.id || null, ...extra });
          fixesGenerated.push(fixType);
        };
        if (r.consentNaming && !fields.ConsentChainVerified)
          add('affiliate_consent_unverified', `Affiliate '${name}': consent wording not checked. Consent an affiliate collected only covers your marketing if it names your organisation (PECR Reg 22; Saga Services 2021).`, 'critical', { exposureLow, exposureHigh });
        if (r.senderIdentity && fields.SenderIdentityCompliant === 'Unverified')
          add('affiliate_sender_identity_breach', `Affiliate '${name}' sender identity not verified. PECR Reg 23 requires the sender not be disguised or concealed.`, 'high');
        if (!fields.MarketingMaterialsReviewed)
          add('affiliate_misleading_claims', `Affiliate '${name}' marketing materials not reviewed against the CAP Code. You are responsible for claims made on your behalf.`, 'high');
        if (r.adDisclosure && fields.AdDisclosureCompliant !== 'Verified')
          add('affiliate_ad_disclosure', `Influencer '${name}' ad disclosure not verified. Paid content must be clearly identified as advertising (CAP Code 2.1).`, 'high');
        if (r.landingPage && !fields.LandingPageReviewed)
          add('lead_gen_consent_gap', `Affiliate '${name}' landing pages not reviewed. Consent captured there must name your organisation.`, 'critical');
        if (r.agreement && r.agreement !== 'unknown' && !isDPAConfirmed(fields.DPAStatus))
          add(r.role === 'our_list' ? 'dpa_breach' : 'affiliate_agreement_missing', `Affiliate '${name}' — no confirmed ${r.agreement}.`, 'high');
      }
      return res.json({ record, exposureLow, exposureHigh, fixesGenerated, enforcement: enforcementResult || { relevant: [], rejected: [], summary: 'Not checked.' } });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}

// ── COMPETITOR-WATCH handler (v7.5 — claim cross-ref) ────────
async function handleCompetitorWatch(req, res) {
  const base   = airtableBase();
  const userId = req.body?.userId || req.query?.userId;

  if (req.method === 'DELETE') {
    const { recordId } = req.query;
    if (!recordId) return res.status(400).json({ error: 'recordId required' });
    try { await atDelete(base, 'Competitor_Watch', recordId); return res.json({ deleted: true }); }
    catch (e) { return res.status(500).json({ error: e.message }); }
  }

  if (req.method === 'POST') {
    const { recordId, competitor } = req.body;
    if (!userId)     return res.status(400).json({ error: 'userId required' });
    if (!competitor) return res.status(400).json({ error: 'competitor data required' });

    let rulingCount = 0, lastRulingDate = null, lastRulingSummary = null, lastRulingRegulator = null;
    let allRulingsJson = null, recentPromoClaims = null;
    let enforcementResult = null;

    if (!recordId && competitor.CompetitorName) {
      // v7.5: Use relevance-filtered enforcement (with web search fallback)
      try {
        enforcementResult = await getRelevantEnforcement(base, competitor.CompetitorName, 'competitor', 'competitor being monitored for regulatory activity');
        rulingCount = enforcementResult.relevant.length;
        if (enforcementResult.relevant[0]) {
          lastRulingDate      = enforcementResult.relevant[0].DateOfAction || enforcementResult.relevant[0].date || null;
          lastRulingSummary   = enforcementResult.relevant[0].Violation || enforcementResult.relevant[0].violation || null;
          lastRulingRegulator = enforcementResult.relevant[0].Regulator || enforcementResult.relevant[0].regulator || null;
        }
        allRulingsJson = JSON.stringify(enforcementResult.relevant.slice(0, 5).map(v => ({
          date: v.DateOfAction || v.date || '', regulator: v.Regulator || v.regulator || '',
          summary: (v.Violation || v.violation || '').slice(0, 200), fine: v.FineAmount || v.fine || null,
          claimTypes: v.claimTypes || [],
        })));
      } catch (e) {
        console.error('Competitor enforcement non-fatal:', e);
        // Fallback to old method
        const viols = await getViolationsForName(base, competitor.CompetitorName);
        rulingCount = viols.length;
        if (viols[0]) {
          lastRulingDate      = viols[0].fields.DateOfAction || null;
          lastRulingSummary   = viols[0].fields.Violation    || null;
          lastRulingRegulator = viols[0].fields.Regulator    || null;
        }
        allRulingsJson = JSON.stringify(viols.slice(0, 5).map(v => ({
          date: v.fields.DateOfAction || '', regulator: v.fields.Regulator || '',
          summary: (v.fields.Violation || '').slice(0, 200), fine: v.fields.FineAmount || null,
        })));
      }

      // Promo tactics scan (public website only, no ad platforms)
      if (process.env.ANTHROPIC_API_KEY) {
        try {
          const promoRes = await withTimeout(claudeFetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
            body: JSON.stringify({
              max_tokens: 400,
              tools: [{ type: 'web_search_20250305', name: 'web_search' }],
              messages: [{ role: 'user', content: `Search for current marketing promotions, discount claims, urgency claims, or pricing tactics being used by ${competitor.CompetitorName} on their public website in the UK right now. Do NOT access any advertising platforms such as Meta Ad Library, TikTok, or social media ad archives. Only check their public website and search results. Return ONLY a JSON array of up to 5 objects: [{"claimType":"fake_urgency|reference_pricing|superlative|free_claim|other","description":"brief description","complianceNote":"brief compliance observation"}]. No other text.` }],
            }),
          }), 20000);
          if (promoRes.ok) {
            const promoData = await promoRes.json();
            const text = promoData.content?.find(b => b.type === 'text')?.text || '';
            const match = text.match(/\[[\s\S]*\]/);
            if (match) recentPromoClaims = match[0];
          }
        } catch (e) { console.error('Promo scan non-fatal:', e); }
      }
    }

    const fields = {
      UserID: userId, CompetitorName: competitor.CompetitorName,
      Sector: competitor.Sector, WatchStatus: competitor.WatchStatus !== false,
      WebsiteUrl: competitor.WebsiteUrl,
      RecentPromoClaims: competitor.RecentPromoClaims || recentPromoClaims,
      RecentPromoDate: !recordId ? new Date().toISOString().split('T')[0] : undefined,
      RulingCount: competitor.RulingCount ?? rulingCount,
      LastRulingDate: competitor.LastRulingDate || lastRulingDate,
      LastRulingSummary: competitor.LastRulingSummary || lastRulingSummary,
      LastRulingRegulator: competitor.LastRulingRegulator || lastRulingRegulator,
      AllRulingsJson: competitor.AllRulingsJson || allRulingsJson,
      SectorRiskFlag: (rulingCount >= 2) || false,
      SectorRiskReason: rulingCount >= 2 ? `${rulingCount} relevant enforcement actions identified in sources reviewed.` : null,
      Notes: competitor.Notes,
      LastAutoChecked: new Date().toISOString().split('T')[0],
    };

    // v7.5: Cross-reference competitor claim types against user's active campaigns
    let claimCrossRef = null;
    if (!recordId && rulingCount > 0) {
      try {
        const dossiers = await atGet(base, 'Campaign_Dossiers',
          `AND({UserID}='${userId}',OR({DefenceStatus}='live',{DefenceStatus}='approved'))`, '', 20
        ).catch(() => []);
        if (dossiers.length) {
          const userClaimTypes = new Set();
          dossiers.forEach(d => {
            try { JSON.parse(d.fields.ClaimsExtracted || '[]').forEach(c => userClaimTypes.add(c.claimType)); } catch(e){}
          });
          const rulingTypes = [];
          const violationText = (allRulingsJson || '[]').toLowerCase();
          if (violationText.includes('price') || violationText.includes('pricing')) rulingTypes.push('pricing_claim');
          if (violationText.includes('urgency') || violationText.includes('limited')) rulingTypes.push('urgency_claim');
          if (violationText.includes('free') || violationText.includes('mislead')) rulingTypes.push('free_claim');
          const overlapping = rulingTypes.filter(t => userClaimTypes.has(t));
          if (overlapping.length) {
            claimCrossRef = { matchingClaimTypes: overlapping, activeCampaigns: dossiers.length, warning: `This competitor has enforcement history for ${overlapping.join(', ').replace(/_/g, ' ')} — you have ${dossiers.length} active campaign(s) using the same claim types.` };
          }
        }
      } catch(e) { console.error('Claim cross-ref non-fatal:', e); }
    }

    try {
      const record = recordId
        ? await atPatch(base, 'Competitor_Watch', recordId, fields)
        : await atCreate(base, 'Competitor_Watch', fields);
      return res.json({ record, rulingCount, lastRulingSummary, recentPromoClaims, claimCrossRef, enforcement: enforcementResult || { relevant: [], rejected: [], summary: 'Not checked.' } });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
}

// ── SECTOR-INTELLIGENCE handler ──────────────────────────────
async function handleSectorIntelligence(req, res) {
  const { userId, sector, limit = '20' } = req.query;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const base = airtableBase();
  let userSector = sector;
  if (!userSector) {
    const profiles = await atGet(base, 'User_Profile', `{UserID}='${userId}'`, '', 1).catch(() => []);
    userSector = profiles[0]?.fields?.Sector || 'general';
  }
  const [sectorFeed, generalFeed] = await Promise.all([
    atGet(base, 'Sector_Intelligence_Feed', `{Sector}='${userSector}'`, 'sort[0][field]=PublishedDate&sort[0][direction]=desc', parseInt(limit)).catch(() => []),
    atGet(base, 'Sector_Intelligence_Feed', `{Sector}='general'`, 'sort[0][field]=PublishedDate&sort[0][direction]=desc', 10).catch(() => []),
  ]);
  const seen = new Set();
  const feed = [...sectorFeed, ...generalFeed].filter(r => { if (seen.has(r.id)) return false; seen.add(r.id); return true; }).sort((a, b) => new Date(b.fields.PublishedDate) - new Date(a.fields.PublishedDate));
  const profiles = await atGet(base, 'User_Profile', `{UserID}='${userId}'`, '', 1).catch(() => []);
  const profile  = profiles[0];
  if (profile?.id) {
    atPatch(base, 'User_Profile', profile.id, { LastIntelligenceFeedReview: new Date().toISOString().split('T')[0] }).catch(e => console.error('feed review update non-fatal:', e));
  }
  return res.json({ feed, sector: userSector, count: feed.length });
}

// ── COMPETITOR-INTELLIGENCE handler ──────────────────────────
async function handleCompetitorIntelligence(req, res) {
  const { userId, competitorName } = req.query;
  if (!userId || !competitorName) return res.status(400).json({ error: 'userId and competitorName required' });
  const base = airtableBase();
  const viols = await getViolationsForName(base, competitorName);
  const feedRecords = await atGet(base, 'Sector_Intelligence_Feed', `FIND('${competitorName.toLowerCase()}',LOWER({CompanyName}))`, 'sort[0][field]=PublishedDate&sort[0][direction]=desc', 10).catch(() => []);
  return res.json({
    competitorName,
    violations: viols.slice(0, 10).map(v => ({ date: v.fields.DateOfAction || '', regulator: v.fields.Regulator || '', summary: v.fields.Violation || '', fine: v.fields.FineAmount || null })),
    feedMentions: feedRecords.length, totalRulings: viols.length,
  });
}

// ── RELATIONSHIP-WATCH handler (v7.5 — score-based alerts) ───
async function handleRelationshipWatch(req, res) {
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const base  = airtableBase();
  const today = new Date();
  const [vendors, partners, affiliates, competitors, profileRows] = await Promise.all([
    atGet(base, 'Vendor_Register',    `{UserID}='${userId}'`, '', 50).then(notHidden).catch(() => []),
    atGet(base, 'Partner_Register',   `{UserID}='${userId}'`, '', 50).then(notHidden).catch(() => []),
    atGet(base, 'Affiliate_Register', `{UserID}='${userId}'`, '', 50).then(notHidden).catch(() => []),
    atGet(base, 'Competitor_Watch',   `AND({UserID}='${userId}',{WatchStatus}=1)`, '', 50).catch(() => []),
    atGet(base, 'User_Profile', `{UserID}='${userId}'`, '', 1).catch(() => []),
  ]);

  function staleDays(record) {
    const d = record.fields.LastChecked || record.fields.LastAutoChecked;
    return d ? Math.floor((today - new Date(d)) / 86400000) : null;
  }
  function anniversaryDays(dateStr) {
    if (!dateStr) return null;
    const ag = new Date(dateStr);
    const next = new Date(ag); next.setFullYear(today.getFullYear());
    if (next < today) next.setFullYear(today.getFullYear() + 1);
    return Math.floor((next - today) / 86400000);
  }
  function buildAlerts(type, name, record) {
    const alerts = [];
    const f = record.fields;
    const sd = staleDays(record);

    if (type !== 'competitor') {
      const enf = storedEnforcement(f);
      if (enf.length) alerts.push({ type: 'enforcement', severity: 'amber', text: `${enf.length} relevant enforcement action${enf.length !== 1 ? 's' : ''} identified in sources reviewed for ${name}.`, detail: enf.slice(0, 3) });
    }

    if (type === 'processor') {
      const dpa = f.DPAStatus || f.AgreementStatus || '';
      if (!isDPAConfirmed(dpa)) alerts.push({ type: 'dpa', severity: 'red', text: 'No confirmed DPA — Article 28 UK GDPR requirement not met.' });
      const { gaps, unanswered } = marketingGaps(safeJSON(f.MarketingChecksJson, null));
      if (gaps.length) alerts.push({ type: 'marketing', severity: gaps.some(g => g.severity === 'critical') ? 'red' : 'amber', text: `${gaps.length} marketing check${gaps.length !== 1 ? 's' : ''} need attention: ${gaps.map(g => g.label).join(', ')}.` });
      else if (unanswered) alerts.push({ type: 'marketing', severity: 'amber', text: `${unanswered} marketing check${unanswered !== 1 ? 's' : ''} not yet answered for how you use ${name}.` });
      if (sd !== null && sd > 90) alerts.push({ type: 'stale', severity: 'amber', text: `Evidence last reviewed ${sd} days ago. Quarterly re-review recommended.` });
      const ann = anniversaryDays(f.AgreementDate);
      if (ann !== null && ann <= 60) alerts.push({ type: 'anniversary', severity: ann <= 14 ? 'red' : 'amber', text: ann <= 0 ? 'Agreement anniversary was recent — confirm renewed.' : `Agreement anniversary in ${ann} days — review terms.` });
      if (typeof f.ComplianceScore === 'number' && f.ComplianceScore < 50) alerts.push({ type: 'assurance', severity: 'amber', text: `Vendor assurance score is ${f.ComplianceScore}/100 — review the evidence on the vendor.` });
    }

    if (type === 'partner') {
      const agr = partnerAgreementRequirement(f);
      if (agr.rel === 'unknown') alerts.push({ type: 'relationship', severity: 'amber', text: `Data relationship with ${name} not recorded — needed to know which agreement applies.` });
      else if (agr.required && !agr.ok) alerts.push({ type: 'agreement', severity: 'red', text: `No confirmed ${agr.required}.` });
      if (agr.rel !== 'none' && !f.ConsentChainVerified) alerts.push({ type: 'consent', severity: 'amber', text: `Consent for data shared with ${name} not checked.` });
      if (f.BrandSafetyFlag) alerts.push({ type: 'brand', severity: 'amber', text: f.BrandSafetyReason || 'Relevant enforcement history found.' });
      const act = f.RelationshipActivity || '';
      if (AD_ACTIVITIES.includes(act) && !f.AdComplianceReviewed) alerts.push({ type: 'ad_compliance', severity: 'amber', text: `Joint advertising content with ${name} not reviewed against CAP Code.` });
      if (PRICING_ACTIVITIES.includes(act) && !f.PricingComplianceReviewed) alerts.push({ type: 'pricing', severity: 'amber', text: `Pricing claims in campaigns with ${name} not verified against CMA/DMCCA 2024.` });
      if (agr.rel === 'joint_controller') {
        const ann = anniversaryDays(f.Article26Date);
        if (ann !== null && ann <= 60) alerts.push({ type: 'anniversary', severity: ann <= 14 ? 'red' : 'amber', text: `Article 26 arrangement review due in ${ann} days.` });
      }
    }

    if (type === 'affiliate') {
      const q = affiliateRequirements(f);
      if (q.role === 'unknown') alerts.push({ type: 'role', severity: 'amber', text: `How ${name} handles data is not recorded — this decides which checks apply.` });
      if (q.consentNaming && !f.ConsentChainVerified) alerts.push({ type: 'consent', severity: 'red', text: 'Consent wording not confirmed to name you — same exposure as sending without consent.' });
      if (q.senderIdentity && f.SenderIdentityCompliant === 'Unverified') alerts.push({ type: 'sender', severity: 'amber', text: 'Sender identity not verified — PECR Reg 23 risk.' });
      if (q.agreement && q.agreement !== 'unknown' && !isDPAConfirmed(f.DPAStatus)) alerts.push({ type: 'agreement', severity: 'amber', text: `No confirmed ${q.agreement}.` });
      if (!f.MarketingMaterialsReviewed) alerts.push({ type: 'materials', severity: 'amber', text: `Marketing materials for ${name} not reviewed against CAP Code.` });
      if (q.adDisclosure && f.AdDisclosureCompliant !== 'Verified') alerts.push({ type: 'disclosure', severity: 'red', text: `Influencer ${name} ad disclosure not verified — paid content must be clearly labelled.` });
      if (q.landingPage && !f.LandingPageReviewed) alerts.push({ type: 'landing_page', severity: 'amber', text: `Landing pages for ${name} not reviewed for consent capture.` });
    }

    if (type === 'competitor') {
      if (f.RulingCount > 0) alerts.push({ type: 'ruling', severity: 'amber', text: `${f.RulingCount} relevant enforcement action${f.RulingCount !== 1 ? 's' : ''} identified in sources reviewed.` });
      if (sd !== null && sd > 30) alerts.push({ type: 'stale', severity: 'amber', text: `Intelligence last updated ${sd} days ago.` });
    }
    return alerts;
  }

  const watch = [];
  for (const r of vendors) watch.push({ name: r.fields.VendorName || '', type: 'processor', alerts: buildAlerts('processor', r.fields.VendorName, r) });
  for (const r of partners) watch.push({ name: r.fields.PartnerName || '', type: 'partner', alerts: buildAlerts('partner', r.fields.PartnerName, r) });
  for (const r of affiliates) watch.push({ name: r.fields.AffiliateName || '', type: 'affiliate', alerts: buildAlerts('affiliate', r.fields.AffiliateName, r) });
  for (const r of competitors) watch.push({ name: r.fields.CompetitorName || '', type: 'competitor', alerts: buildAlerts('competitor', r.fields.CompetitorName, r) });

  const thirdPartyScore = await calculateThirdPartyScore(userId, base).catch(() => null);
  return res.json({ watch, thirdPartyScore, tradingName: profileRows[0]?.fields?.TradingName || '' });
}

// ── SUMMARY handler ──────────────────────────────────────────
async function handleSummary(req, res) {
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const [fixesRes, profileRes] = await Promise.all([
    fetch(`${APP_URL}/api/fixes?action=get&userId=${userId}`, { headers: internalHeaders() }),
    fetch(`${APP_URL}/api/profile?action=get&userId=${userId}`, { headers: internalHeaders() }),
  ]);
  const fixesData   = fixesRes.ok   ? await fixesRes.json()   : null;
  const profileData = profileRes.ok ? await profileRes.json() : null;
  const thirdPartyScore = await calculateThirdPartyScore(userId, airtableBase()).catch(() => null);
  return res.json({
    score: fixesData?.score ?? 0, scoreBand: fixesData?.scoreBand ?? 'Not Started',
    pendingCount: fixesData?.fixes?.pending?.length ?? 0, completedCount: fixesData?.fixes?.completed?.length ?? 0,
    actioned: fixesData?.actioned ?? { total: 0, count: 0 },
    categoryCounts: fixesData?.categoryCounts ?? { pending: { ico: 0, asa: 0, cma: 0 }, completed: { ico: 0, asa: 0, cma: 0 } },
    streak: profileData?.currentStreak ?? 0, longestStreak: profileData?.longestStreak ?? 0,
    lastCheckDate: profileData?.lastCheckDate ?? null, thirdPartyScore,
  });
}

// ── SCORE-HISTORY handler ────────────────────────────────────
async function handleScoreHistory(req, res) {
  const base = airtableBase();
  if (req.method === 'GET') {
    const { userId, limit = '30' } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const records = await atGet(base, 'Score_History', `{UserID}='${userId}'`, 'sort[0][field]=Date&sort[0][direction]=desc', Math.min(parseInt(limit) || 30, 90));
    return res.json({ snapshots: records.map(r => ({ id: r.id, date: r.fields.Date || '', score: r.fields.Score || 0, pending: r.fields.Pending || 0, completed: r.fields.Completed || 0, scoreChange: r.fields.ScoreChange || 0, triggerEvent: r.fields.TriggerEvent || '', thirdPartyRiskScore: r.fields.ThirdPartyRiskScore ?? null, processorScore: r.fields.ProcessorScore ?? null, partnerScore: r.fields.PartnerScore ?? null, affiliateScore: r.fields.AffiliateScore ?? null })) });
  }
  if (req.method === 'POST') {
    const { userId } = req.body || {};
    const triggerEvent = String(req.body?.triggerEvent || 'Dashboard Load').slice(0, 60);
    if (!userId) return res.status(400).json({ error: 'userId required' });
    // Score is always recalculated on the server — never taken from the browser
    const fr = await fetch(`${APP_URL}/api/fixes?action=get&userId=${encodeURIComponent(userId)}`, { headers: internalHeaders() });
    if (!fr.ok) return res.status(502).json({ error: 'Could not calculate score' });
    const fd = await fr.json();
    const score = fd.score ?? 0;
    const pending = fd.counts?.pending ?? 0;
    const completed = fd.counts?.completed ?? 0;
    const today = new Date().toISOString().split('T')[0];
    // One snapshot per day: compare against the latest snapshot before today
    const recent = await atGet(base, 'Score_History', `{UserID}='${userId}'`, 'sort[0][field]=Date&sort[0][direction]=desc', 5);
    const todays = recent.find(r => r.fields?.Date === today) || null;
    const prev = recent.find(r => r.fields?.Date && r.fields.Date !== today) || null;
    const prevScore = prev?.fields?.Score ?? score;
    const scoreChange = score - prevScore;
    const thirdParty = await calculateThirdPartyScore(userId, base).catch(() => null);
    const fields = { UserID: userId, Date: today, Score: score, Pending: pending, Completed: completed, ScoreChange: scoreChange, TriggerEvent: triggerEvent, ThirdPartyRiskScore: thirdParty?.total ?? null, ProcessorScore: thirdParty?.breakdown?.processors?.score ?? null, PartnerScore: thirdParty?.breakdown?.partners?.score ?? null, AffiliateScore: thirdParty?.breakdown?.affiliates?.score ?? null };
    let snap;
    if (todays) {
      const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null && v !== undefined));
      await atPatch(base, 'Score_History', todays.id, clean);
      snap = { id: todays.id };
      // An alert for today has already been considered
      if (todays.fields?.AlertSent) return res.json({ snapshotId: snap.id, score, scoreChange, alertFired: false, thirdPartyScore: thirdParty });
    } else {
      snap = await atCreate(base, 'Score_History', { ...fields, AlertSent: false });
    }
    let alertFired = false;
    if (scoreChange <= -10) {
      const profiles = await atGet(base, 'User_Profile', `{UserID}='${userId}'`, '', 1);
      const profile = profiles[0];
      if (profile?.fields?.LastAlertSent !== today) {
        try {
          const alertRes = await fetch(`${APP_URL}/api/data?action=send-alert`, { method: 'POST', headers: internalHeaders(), body: JSON.stringify({ userId, alertType: 'score_drop', score, scoreChange }) });
          if (alertRes.ok) { alertFired = true; const patches = []; if (snap?.id) patches.push(atPatch(base, 'Score_History', snap.id, { AlertSent: true })); if (profile?.id) patches.push(atPatch(base, 'User_Profile', profile.id, { LastAlertSent: today })); await Promise.all(patches).catch(e => console.error('alert patch non-fatal:', e)); }
        } catch (e) { console.error('score-drop alert non-fatal:', e); }
      }
    }
    return res.json({ snapshotId: snap?.id, score, scoreChange, alertFired, thirdPartyScore: thirdParty });
  }
  return res.status(405).json({ error: 'Method not allowed' });
}

// ── SEND-ALERT handler ───────────────────────────────────────
async function handleSendAlert(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { userId, alertType } = req.body;
  if (!userId || !alertType) return res.status(400).json({ error: 'userId and alertType required' });
  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_API_KEY) return res.json({ sent: false, reason: 'RESEND_API_KEY not configured' });
  const base = airtableBase();
  const profiles = await atGet(base, 'User_Profile', `{UserID}='${userId}'`, '', 1).catch(() => []);
  const toEmail = profiles[0]?.fields?.Email;
  if (!toEmail) return res.json({ sent: false, reason: 'No email on profile' });

  const alertTemplates = {
    score_drop: { subject: `Your Sendwize compliance score dropped by ${Math.abs(req.body.scoreChange||0)} points`, html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#EA7317;padding:24px 32px;border-radius:8px 8px 0 0"><p style="color:white;font-size:20px;font-weight:700;margin:0">sendwize</p></div><div style="background:#fff;padding:32px;border:1px solid #f0f0f0;border-top:none;border-radius:0 0 8px 8px"><h2 style="margin:0 0 8px">Compliance score alert</h2><p style="color:#555;margin:0 0 24px;font-size:14px">Your score dropped by <strong>${Math.abs(req.body.scoreChange||0)} points</strong>, now at <strong>${req.body.score}/100</strong>.</p><a href="${DASHBOARD_URL}" style="background:#EA7317;color:white;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block">View dashboard</a><p style="margin:32px 0 0;font-size:11px;color:#999">Not legal advice.</p></div></div>` },
    consent_expiry: { subject: `Sendwize: consent expiry approaching`, html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#EA7317;padding:24px 32px;border-radius:8px 8px 0 0"><p style="color:white;font-size:20px;font-weight:700;margin:0">sendwize</p></div><div style="background:#fff;padding:32px;border:1px solid #f0f0f0;border-top:none;border-radius:0 0 8px 8px"><h2 style="margin:0 0 8px">Consent expiry notice</h2><p style="color:#555;margin:0 0 24px;font-size:14px">One or more segments have consent expiring within 30 days.</p><a href="${DASHBOARD_URL}" style="background:#EA7317;color:white;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block">View dashboard</a></div></div>` },
    dpa_anniversary: { subject: `Sendwize: agreement anniversary approaching — ${req.body.entityName || 'a vendor'}`, html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#EA7317;padding:24px 32px;border-radius:8px 8px 0 0"><p style="color:white;font-size:20px;font-weight:700;margin:0">sendwize</p></div><div style="background:#fff;padding:32px;border:1px solid #f0f0f0;border-top:none;border-radius:0 0 8px 8px"><h2>Agreement anniversary alert</h2><p style="color:#555;font-size:14px">Your agreement with <strong>${req.body.entityName || 'a third party'}</strong> is due for review in <strong>${req.body.daysUntil || '30'} days</strong>.</p><a href="${DASHBOARD_URL}" style="background:#EA7317;color:white;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block">Open relationships register</a><p style="margin:32px 0 0;font-size:11px;color:#999">Not legal advice.</p></div></div>` },
    competitor_ruling: { subject: `Sendwize: new ruling involving ${req.body.competitorName || 'a watched competitor'}`, html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#EA7317;padding:24px 32px;border-radius:8px 8px 0 0"><p style="color:white;font-size:20px;font-weight:700;margin:0">sendwize</p></div><div style="background:#fff;padding:32px;border:1px solid #f0f0f0;border-top:none;border-radius:0 0 8px 8px"><h2>Competitor intelligence alert</h2><p style="color:#555;font-size:14px"><strong>${req.body.competitorName || 'A competitor you watch'}</strong> appears in a new regulatory ruling: ${req.body.rulingSummary || ''}.</p><a href="${DASHBOARD_URL}" style="background:#EA7317;color:white;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block">Open sector intelligence</a><p style="margin:32px 0 0;font-size:11px;color:#999">Not legal advice.</p></div></div>` },
    third_party_ruling: { subject: `Sendwize: regulator action against ${escMail(req.body.partnerName || 'someone you work with')}`, html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#EA7317;padding:24px 32px;border-radius:8px 8px 0 0"><p style="color:white;font-size:20px;font-weight:700;margin:0">sendwize</p></div><div style="background:#fff;padding:32px;border:1px solid #f0f0f0;border-top:none;border-radius:0 0 8px 8px"><h2 style="margin:0 0 8px">Someone you work with is in a new ruling</h2><p style="color:#555;margin:0 0 16px;font-size:14px"><strong>${escMail(req.body.partnerName || 'A third party')}</strong> (${escMail(req.body.regulator || 'a regulator')}): ${escMail(req.body.rulingSummary || '')}</p><p style="color:#555;margin:0 0 24px;font-size:14px">If they send, collect or post for you, their marketing can land on you too. Open Third parties to see what to do.</p><a href="${DASHBOARD_URL}" style="background:#EA7317;color:white;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block">Open Third parties</a><p style="margin:32px 0 0;font-size:11px;color:#999">Not legal advice.</p></div></div>` },
    audience_damaged: { subject: `Sendwize: audience alert — ${req.body.segmentName || 'a segment'} needs attention`, html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#EA7317;padding:24px 32px;border-radius:8px 8px 0 0"><p style="color:white;font-size:20px;font-weight:700;margin:0">sendwize</p></div><div style="background:#fff;padding:32px;border:1px solid #f0f0f0;border-top:none;border-radius:0 0 8px 8px"><h2>Audience Read alert</h2><p style="color:#555;font-size:14px">Your <strong>${req.body.segmentName || 'audience'}</strong> segment has moved to <strong>${req.body.sentimentState || 'a negative state'}</strong>.</p><a href="${DASHBOARD_URL}" style="background:#EA7317;color:white;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block">View Audience Read</a></div></div>` },
    dossier_compliance_change: { subject: `Sendwize: compliance change affecting ${req.body.campaignTitle || 'a campaign'}`, html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#EA7317;padding:24px 32px;border-radius:8px 8px 0 0"><p style="color:white;font-size:20px;font-weight:700;margin:0">sendwize</p></div><div style="background:#fff;padding:32px;border:1px solid #f0f0f0;border-top:none;border-radius:0 0 8px 8px"><h2 style="margin:0 0 8px">Campaign compliance alert</h2><p style="color:#555;margin:0 0 16px;font-size:14px">A new regulatory ruling affects claim types in <strong>${req.body.campaignTitle || 'Untitled'}</strong>.</p><a href="${DASHBOARD_URL}" style="background:#EA7317;color:white;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block">Open campaign dossier</a><p style="margin:32px 0 0;font-size:11px;color:#999">Not legal advice.</p></div></div>` },
    segment_state_change: { subject: `Sendwize: ${req.body.segmentName || 'a segment'} moved to ${req.body.sentimentState || 'a new state'}`, html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto"><div style="background:#EA7317;padding:24px 32px;border-radius:8px 8px 0 0"><p style="color:white;font-size:20px;font-weight:700;margin:0">sendwize</p></div><div style="background:#fff;padding:32px;border:1px solid #f0f0f0;border-top:none;border-radius:0 0 8px 8px"><h2 style="margin:0 0 8px">Audience state change</h2><p style="color:#555;margin:0 0 20px;font-size:14px">Your <strong>${req.body.segmentName || 'audience'}</strong> segment has moved to <strong>${req.body.sentimentState || 'a warning state'}</strong>.</p><a href="${DASHBOARD_URL}" style="background:#EA7317;color:white;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px;display:inline-block">Open Audience Read</a><p style="margin:32px 0 0;font-size:11px;color:#999">Not legal advice.</p></div></div>` },
  };
  const tmpl = alertTemplates[alertType];
  if (!tmpl) return res.status(400).json({ error: `Unknown alertType: ${alertType}` });
  const resendRes = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: RESEND_FROM, to: [toEmail], subject: tmpl.subject, html: tmpl.html }) });
  if (!resendRes.ok) { const err = await resendRes.json().catch(() => ({})); return res.status(resendRes.status).json({ sent: false, reason: err.message || 'Resend error' }); }
  const data = await resendRes.json();
  return res.json({ sent: true, messageId: data.id });
}

function escMail(v) { return String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// ── BRIEFING handler ─────────────────────────────────────────
async function handleBriefing(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const base = airtableBase();
  const today = new Date().toISOString().split('T')[0];
  const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
  const profiles = await atGet(base, 'User_Profile', `{UserID}='${userId}'`, '', 1).catch(() => []);
  const profile = profiles[0];
  if (profile?.fields?.LastBriefingSent === today) return res.json({ briefing: profile?.fields?.LastBriefingText || null, cached: true });
  const [fixesRes, vendors, partners, affiliates, competitors] = await Promise.all([
    fetch(`${APP_URL}/api/fixes?action=get&userId=${userId}`, { headers: internalHeaders() }),
    atGet(base, 'Vendor_Register', `{UserID}='${userId}'`, '', 20).catch(() => []),
    atGet(base, 'Partner_Register', `{UserID}='${userId}'`, '', 20).catch(() => []),
    atGet(base, 'Affiliate_Register', `{UserID}='${userId}'`, '', 20).catch(() => []),
    atGet(base, 'Competitor_Watch', `AND({UserID}='${userId}',{WatchStatus}=1)`, '', 20).catch(() => []),
  ]);
  const fixesData = fixesRes.ok ? await fixesRes.json() : null;
  const pending = fixesData?.fixes?.pending || [];
  const score = fixesData?.score || 0;
  const thirdParty = await calculateThirdPartyScore(userId, base).catch(() => null);
  const intelLines = [];
  for (const r of vendors.slice(0,5)) {
    const enf = safeJSON(r.fields.EnforcementRelevanceJson, {})?.relevant || [];
    if (enf.length) intelLines.push(`- Processor ${r.fields.VendorName}: ${enf.length} relevant enforcement action(s) identified.`);
    const { gaps } = marketingGaps(safeJSON(r.fields.MarketingChecksJson, null));
    if (gaps.length) intelLines.push(`- Processor ${r.fields.VendorName}: ${gaps.length} marketing check(s) need attention (${gaps.map(g => g.label).join(', ')}).`);
    const d = r.fields.LastChecked || r.fields.LastAutoChecked;
    if (d && Math.floor((Date.now()-new Date(d))/86400000) > 90) intelLines.push(`- Processor ${r.fields.VendorName}: not re-checked in 90+ days.`);
  }
  for (const r of partners.slice(0,5)) {
    const agr = partnerAgreementRequirement(r.fields);
    if (agr.rel === 'unknown') intelLines.push(`- Partner ${r.fields.PartnerName}: data relationship not recorded.`);
    else if (agr.required && !agr.ok) intelLines.push(`- Partner ${r.fields.PartnerName}: no confirmed ${agr.required}.`);
  }
  for (const r of affiliates.slice(0,5)) {
    if (affiliateRequirements(r.fields).consentNaming && !r.fields.ConsentChainVerified) intelLines.push(`- Affiliate ${r.fields.AffiliateName}: consent wording not confirmed to name you.`);
  }
  for (const r of competitors.slice(0,5)) {
    if ((r.fields.RulingCount || 0) > 0) intelLines.push(`- Competitor ${r.fields.CompetitorName}: ${r.fields.RulingCount} relevant enforcement action(s) on record.`);
  }
  const promptContext = [`Compliance score: ${score}/100`, `Third-party risk score: ${thirdParty?.total ?? 'not calculated'}/100`, `Processors: ${vendors.length}, Partners: ${partners.length}, Affiliates: ${affiliates.length}, Competitors watched: ${competitors.length}`, `Pending fixes: ${pending.length}`, fixesData?.exposure ? `Open regulatory exposure (comparable published cases): £${(fixesData.exposure.totalLow||0).toLocaleString('en-GB')}–£${(fixesData.exposure.totalHigh||0).toLocaleString('en-GB')}; regulator attention likelihood ${fixesData.exposure.likelihood?.level || 'unknown'}` : '', fixesData?.exposure?.clusters?.length ? `Biggest areas: ${fixesData.exposure.clusters.slice(0,3).map(c => `${c.label} (${c.count} finding${c.count>1?'s':''})`).join('; ')}` : '', fixesData?.riskAddressed ? `Exposure addressed this month: £${(fixesData.riskAddressed.monthTotal||0).toLocaleString('en-GB')}` : '', `Top open findings: ${pending.slice(0,3).map(p => (p.description||'').slice(0,90)).join(' | ') || 'none'}`, intelLines.length ? `\nRelationship intelligence:\n${intelLines.join('\n')}` : '\nNo relationship alerts this week.'].filter(Boolean).join('\n');
  const claudeRes = await claudeFetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }, body: JSON.stringify({ max_tokens: 600, system: `You are a compliance advisor for UK email marketers. Write a concise weekly briefing of 180-220 words. Use only the figures given; never invent numbers. Lead with the single most valuable action this week. Never say "compliant", "illegal" or "in breach". Never give legal advice. Plain English. Plain text only: no markdown, no asterisks, no headings, no title line, and no dashes used as punctuation.`, messages: [{ role: 'user', content: `Status:\n${promptContext}\n\nWrite the weekly briefing.` }] }) });
  if (!claudeRes.ok) return res.status(claudeRes.status).json({ error: 'Failed to generate briefing' });
  const briefing = (await claudeRes.json()).content?.[0]?.text || '';
  if (profile?.id) atPatch(base, 'User_Profile', profile.id, { LastBriefingSent: today, LastBriefingText: briefing }).catch(e => console.error('briefing save non-fatal:', e));
  return res.json({ briefing, cached: false });
}

// ── CONSENT-EXPIRY-CHECK ─────────────────────────────────────
async function handleConsentExpiryCheck(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  const base = airtableBase();
  const today = new Date().toISOString().split('T')[0];
  // v7.7: List Intelligence (latest check per list) is the main source;
  // the older Database Auditor is still read when there is no list check.
  let e30=0, e60=0, e90=0, source = 'none';
  const liChecks = await atGet(base, 'List_Intelligence_Checks', `{UserID}='${userId}'`, 'sort[0][field]=CheckDate&sort[0][direction]=desc', 30).catch(() => []);
  const seenLists = new Set();
  for (const c of liChecks) {
    const name = c.fields.ListName || 'List';
    if (seenLists.has(name)) continue;
    seenLists.add(name);
    // Counts were measured on CheckDate; shift the buckets by the days since
    const days = c.fields.CheckDate ? Math.floor((Date.now() - new Date(c.fields.CheckDate)) / 86400000) : 0;
    const b30 = c.fields.Expiring30 || 0, b60 = c.fields.Expiring60 || 0, b90 = c.fields.Expiring90 || 0;
    if (days < 30) { e30 += b30; e60 += b60; e90 += b90; }
    else if (days < 60) { e30 += b30 + b60; e60 += b90; }
    else { e30 += b30 + b60 + b90; }
    source = 'list_intelligence';
  }
  if (source === 'none') {
    const audits = await atGet(base, 'Database_Audits', `{UserID}='${userId}'`, 'sort[0][field]=AuditDate&sort[0][direction]=desc', 1).catch(() => []);
    const audit = audits[0];
    if (!audit) return res.json({ checked: true, alertFired: false, expiringIn30: 0, expiringIn60: 0, expiringIn90: 0, source });
    let expiryTimeline = []; try { expiryTimeline = JSON.parse(audit.fields.ExpiryTimeline || '[]'); } catch {}
    const d30 = new Date(); d30.setDate(d30.getDate()+30); const d60 = new Date(); d60.setDate(d60.getDate()+60); const d90 = new Date(); d90.setDate(d90.getDate()+90);
    expiryTimeline.forEach(s => { if (!s.expiryDate) return; const exp = new Date(s.expiryDate); const count = s.count||1; if (exp<=d30) e30+=count; else if (exp<=d60) e60+=count; else if (exp<=d90) e90+=count; });
    source = 'database_audit';
  }
  if (!e30) return res.json({ checked: true, alertFired: false, expiringIn30: e30, expiringIn60: e60, expiringIn90: e90, source });
  const profiles = await atGet(base, 'User_Profile', `{UserID}='${userId}'`, '', 1).catch(() => []);
  const profile = profiles[0];
  const lastAlert = profile?.fields?.LastAlertSent || '';
  if (lastAlert && Math.floor((new Date(today)-new Date(lastAlert))/86400000) < 7) return res.json({ checked: true, alertFired: false, expiringIn30: e30, expiringIn60: e60, expiringIn90: e90, source });
  const alertRes = await fetch(`${APP_URL}/api/data?action=send-alert`, { method: 'POST', headers: internalHeaders(), body: JSON.stringify({ userId, alertType: 'consent_expiry' }) }).catch(() => ({ ok: false }));
  if (profile?.id) atPatch(base, 'User_Profile', profile.id, { LastAlertSent: today }).catch(() => {});
  return res.json({ checked: true, alertFired: alertRes.ok, expiringIn30: e30, expiringIn60: e60, expiringIn90: e90, source });
}

// ── VENDOR-WATCH (legacy compat) ─────────────────────────────
async function handleVendorWatch(req, res) { return handleRelationshipWatch(req, res); }

// ── SIMULATION-RUN ───────────────────────────────────────────
// v7.9: every stage is filled from the member's own records
// (_readiness.js): background check, risk factors, a letter whose
// questions are each answered from what Sendwize holds (Ready / Partly /
// Missing), the document checklist, a readiness score and the penalty
// frame from the exposure engine. Claude only words the letter, and only
// picks questions from the checklist; if it fails, a plain letter is
// built from the checklist so the stage is never empty.
// v8.0 (version 3 result): an interactive rehearsal. The run opens with
// the trigger in the member's own data and the published case that began
// the same way; every item carries the records the member can attach,
// the findings it would close and the steps to close it; fineModel lets
// the page recompute the likely ICO fine live. ASA never fines, CMA shows
// the legal maximum only. simulation-recheck re-reads the records (no AI)
// so a gap closed in another tool shows here without a new letter.
const SIM_REG = {
  ICO: { orgName: "Information Commissioner's Office", refPrefix: 'ICO-ENF', signatory: 'Senior Enforcement Officer, Direct Marketing Team', tone: 'formal ICO tone, referring to PECR and UK GDPR by regulation or article number' },
  ASA: { orgName: 'Advertising Standards Authority', refPrefix: 'ASA-ENQ', signatory: 'Investigations Executive', tone: 'formal ASA tone, referring to CAP Code rules by number' },
  CMA: { orgName: 'Competition and Markets Authority', refPrefix: 'CMA-CP', signatory: 'Senior Director, Consumer Protection', tone: 'formal CMA tone under the DMCCA 2024' },
};
const SIM_BANDS = {
  standard: { label: 'Standard Risk', colour: '#16a34a', bg: '#f0fdf4', border: '#bbf7d0' },
  elevated: { label: 'Elevated Risk', colour: '#ca8a04', bg: '#fefce8', border: '#fef08a' },
  serious:  { label: 'Serious Risk',  colour: '#dc2626', bg: '#fef2f2', border: '#fecaca' },
};
const SIM_BAND_TEXT = {
  ICO: { standard: 'Your records do not show the patterns the ICO most commonly investigates.', elevated: 'Your records show patterns the ICO actively investigates.', serious: 'Your records show gaps of the kind that have led to ICO enforcement action.' },
  ASA: { standard: 'Your records do not show the patterns behind most upheld ASA complaints.', elevated: 'Your records show patterns associated with ASA complaints.', serious: 'Your records show serious CAP Code concerns.' },
  CMA: { standard: 'Your records do not match the patterns the CMA has targeted.', elevated: 'Your records show patterns the CMA has looked at in its sweeps.', serious: 'Your records show practices the CMA treats as serious under the DMCCA 2024.' },
};
const ANSWER_TEXT = { available: 'Ready', partial: 'Partly', missing: 'Missing' };

function simRef(prefix, userId) {
  const h = createHash('sha256').update(`${userId}|${new Date().toISOString().slice(0, 10)}`).digest('hex').slice(0, 5).toUpperCase();
  return `${prefix}-${h}`;
}

// The trigger's record is asked about first, then the gaps
function letterOrder(items, trigger) {
  const lead = items.find(i => i.id === trigger?.itemId);
  return [...(lead ? [lead] : []), ...[...items].filter(i => i !== lead).sort((a, b) => STATUS_WEIGHT[a.status] - STATUS_WEIGHT[b.status])];
}

function plainLetter(regulator, items, userId, trigger = null) {
  const cfg = SIM_REG[regulator];
  const pick = letterOrder(items, trigger).slice(0, 6);
  return {
    reference: simRef(cfg.refPrefix, userId),
    subject: regulator === 'ICO' ? 'Information request: your direct marketing' : regulator === 'ASA' ? 'Enquiry about your advertising' : 'Information request: your consumer-facing practices',
    opening: `The ${cfg.orgName} is looking into your organisation's marketing and asks you to provide the information below.`,
    context: 'We may use your answers, and any documents you send, to decide whether to take this further.',
    closing: 'Please reply within 28 days of the date of this letter, with copies of the documents referred to.',
    signatory: cfg.signatory,
    questions: pick.map(i => ({ docId: i.id, question: `Please send us copies of your records covering: ${i.name.charAt(0).toLowerCase()}${i.name.slice(1)}.` })),
  };
}

async function simLetter(regulator, items, pending, userId, trigger = null) {
  const cfg = SIM_REG[regulator];
  const ids = items.map(i => i.id);
  const schema = {
    type: 'object', additionalProperties: false,
    required: ['subject', 'opening', 'context', 'closing', 'questions'],
    properties: {
      subject: { type: 'string' }, opening: { type: 'string' }, context: { type: 'string' }, closing: { type: 'string' },
      questions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['docId', 'question'], properties: { docId: { type: 'string', enum: ids }, question: { type: 'string' } } } },
    },
  };
  const findings = pending.filter(f => f.exposure?.category === regulator).slice(0, 6).map(f => `- ${String(f.fixType || '').replace(/_/g, ' ')} (${f.severity}): ${String(f.description || '').slice(0, 200)}`).join('\n') || '- none open';
  const menu = items.map(i => `- ${i.id}: ${i.name}`).join('\n');
  const why = trigger && trigger.kind !== 'none' ? `What prompted the letter: ${trigger.title} Ask about ${trigger.itemId || 'the most relevant record'} first.\n\n` : '';
  try {
    const r = await claudeFetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify({ max_tokens: 1500, messages: [{ role: 'user', content:
      `Write a realistic first-contact letter from the ${cfg.orgName} to a UK business, for a training simulation. Tone: ${cfg.tone}.\n\n${why}Open findings that would have prompted the letter:\n${findings}\n\nAsk 5 or 6 questions. Each question must ask for one of these records, named by its id (use each id at most once, start with the ones most relevant to the findings):\n${menu}\n\nWrite each question as the regulator would, in one or two sentences. Opening, context and closing are one short paragraph each. Plain text, no markdown, no dashes as punctuation. Do not invent dates, figures or case names.` }] }) },
      { effort: 'low', schema });
    if (!r.ok) throw new Error(`Claude ${r.status}`);
    const l = parseJsonSafe((await r.json()).content?.[0]?.text);
    const seen = new Set();
    const qs = (l?.questions || []).filter(q => ids.includes(q.docId) && !seen.has(q.docId) && seen.add(q.docId)).slice(0, 6);
    if (!l?.opening || qs.length < 3) throw new Error('letter too short');
    // The trigger's record always comes first
    const lead = qs.findIndex(q => q.docId === trigger?.itemId);
    if (lead > 0) qs.unshift(qs.splice(lead, 1)[0]);
    return { ...l, questions: qs, reference: simRef(cfg.refPrefix, userId), signatory: cfg.signatory };
  } catch (e) {
    console.warn('Simulation letter fell back to the plain version:', e.message);
    return plainLetter(regulator, items, userId, trigger);
  }
}
function parseJsonSafe(t) { try { return JSON.parse(String(t || '').replace(/```json|```/g, '').trim()); } catch { return null; } }

// Records, findings and the checklist for one regulator (no AI)
async function simulationRecords(userId, regulator) {
  const [fixesRes, rec] = await Promise.all([
    fetch(`${APP_URL}/api/fixes?action=get&userId=${encodeURIComponent(userId)}`, { headers: internalHeaders() }),
    gatherRecords(userId),
  ]);
  const fixesData = fixesRes.ok ? await fixesRes.json() : null;
  const pending = fixesData?.fixes?.pending || [];
  // The checklist for this regulator, with the gaps first
  const items = buildChecklist(rec, pending).filter(i => i.regs.includes(regulator))
    .sort((x, y) => STATUS_WEIGHT[x.status] - STATUS_WEIGHT[y.status]);
  const model = fineModel(pending, regulator, fixesData?.exposure?.regulators?.cma?.max?.amount || null);
  return { fixesData, pending, rec, items, model };
}
const simDocs = items => items.map(i => ({ id: i.id, name: i.name, status: i.status, detail: i.detail, tool: i.tool, at: i.at || null, evidence: i.evidence || [], fixIds: i.fixIds || [], close: i.close || null }));
const simReadiness = items => {
  const score = readinessScore(items), c = s => items.filter(i => i.status === s).length;
  return { score, label: readinessLabel(score), counts: { available: c('available'), partial: c('partial'), missing: c('missing') } };
};

// Re-read the records after the member closes a gap elsewhere. Same
// checklist and fine model as a run, no letter, nothing saved.
async function handleSimulationRecheck(req, res) {
  const { userId, regulator } = req.body || {};
  if (!userId || !SIM_REG[regulator]) return res.status(400).json({ error: 'userId and regulator (ICO | CMA | ASA) required' });
  const { items, model } = await simulationRecords(userId, regulator);
  return res.status(200).json({ regulator, checkedAt: new Date().toISOString(), readiness: simReadiness(items), documents: simDocs(items), fineModel: model, fine: fineFrom(model) });
}

async function handleSimulationRun(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { userId, regulator } = req.body;
  if (!userId || !regulator) return res.status(400).json({ error: 'userId and regulator required' });
  if (!SIM_REG[regulator]) return res.status(400).json({ error: 'regulator must be ICO | CMA | ASA' });
  const base = airtableBase();
  const { fixesData, pending, rec, items, model } = await simulationRecords(userId, regulator);
  const score = fixesData?.score || 0;
  const readiness = readinessScore(items);
  const trigger = findTrigger(rec, pending, regulator);

  // Risk band and factors (stage 2)
  const mine = pending.filter(f => f.exposure?.category === regulator);
  const band = mine.some(f => f.severity === 'critical') ? 'serious' : (mine.some(f => f.severity === 'high') || score < 50) ? 'elevated' : 'standard';
  const byType = {};
  for (const f of mine) byType[f.fixType] = (byType[f.fixType] || 0) + 1;
  const factors = Object.entries(byType).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([t, n]) => ({ icon: '•', text: `${n} open finding${n === 1 ? '' : 's'}: ${t.replace(/_/g, ' ')}` }));
  const missing = items.filter(i => i.status === 'missing');
  if (missing.length) factors.push({ icon: '•', text: `${missing.length} record${missing.length === 1 ? '' : 's'} a regulator would ask for ${missing.length === 1 ? 'is' : 'are'} missing: ${missing.slice(0, 3).map(i => i.name.toLowerCase()).join('; ')}` });

  // Letter (stage 3): every question carries the answer from the records
  const letter = await simLetter(regulator, items, pending, userId, trigger);
  const byId = Object.fromEntries(items.map(i => [i.id, i]));
  letter.questions = letter.questions.map(q => {
    const it = byId[q.docId];
    return it ? { ...q, answer: { status: it.status, label: ANSWER_TEXT[it.status], detail: it.detail, tool: it.tool, name: it.name } } : q;
  });

  // Penalty frame (stage 5) from the exposure engine, never from the AI
  const regs = fixesData?.exposure?.regulators || {};
  let penalty = { low: 0, high: 0, context: '' };
  if (regulator === 'ICO') {
    const ico = regs.ico || {};
    const f = fineFrom(model);
    penalty = ico.count ? { low: ico.low || 0, high: ico.high || 0, likely: f?.likely || ico.mostLikely || null, context: `Range from comparable published ICO cases for ${ico.count} open finding${ico.count === 1 ? '' : 's'}, sized to your business. Not a prediction.` }
      : { low: 0, high: 0, context: 'No open ICO findings, so there is no comparable case range to show.' };
  } else if (regulator === 'CMA') {
    const cma = regs.cma || {};
    penalty = { low: 0, high: 0, context: cma.max ? `The CMA can fine up to the higher of £300,000 or 10% of global turnover. For your business that is up to £${Number(cma.max).toLocaleString('en-GB')}. We show the legal maximum only, not a likely figure.` : 'The CMA can fine up to the higher of £300,000 or 10% of global turnover.' };
  } else {
    penalty = { low: 0, high: 0, context: 'The ASA does not fine. Upheld rulings are published and ads must be withdrawn or changed.' };
  }

  const b = SIM_BANDS[band];
  const result = {
    regulator, version: 3, createdAt: new Date().toISOString(),
    member: { company: rec.profile.CompanyName || rec.profile.BusinessName || '', name: rec.profile.Name || rec.profile.OwnerName || '' },
    trigger,
    fineModel: model,
    readiness: simReadiness(items),
    stage1: { checks: backgroundChecks(rec, pending, regulator) },
    stage2: { band, bandLabel: b.label, bandColour: b.colour, bandBg: b.bg, bandBorder: b.border, bandDescription: SIM_BAND_TEXT[regulator][band], factors },
    stage3: { letter },
    stage4: { documents: simDocs(items) },
    stage5: { penalty, representations: representations(items) },
  };
  // Keep every run so the member can reopen it and see readiness change
  try {
    const rec2 = await atCreate(base, 'Simulations', { UserID: userId, CreatedAt: result.createdAt, Regulator: regulator, Band: `${b.label} · ${readiness}% ready`, ResultJson: JSON.stringify(result).slice(0, 95000) });
    result.simulationId = rec2?.id || null;
  } catch (e) { console.warn('Simulation not saved:', e.message); }
  return res.status(200).json(result);
}

// ── DOSSIER-TOGGLE-MONITORING handler ────────────────────────
async function handleDossierToggleMonitoring(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const { userId, dossierId, monitoringActive, complianceAlerts } = req.body ?? {};
  if (!userId) return res.status(400).json({ error: 'Missing userId' });
  if (!dossierId) return res.status(400).json({ error: 'Missing dossierId' });
  const base = airtableBase();
  const dr = await atFetch(`${base}/Campaign_Dossiers/${dossierId}`, { headers: atHeaders(process.env.AIRTABLE_TOKEN) });
  if (!dr.ok) return res.status(404).json({ error: 'Dossier not found' });
  const record = await dr.json();
  if (record.fields?.UserID !== userId) return res.status(403).json({ error: 'Not authorised' });
  const patch = {};
  if (monitoringActive !== undefined) patch.MonitoringActive = !!monitoringActive;
  if (complianceAlerts !== undefined) patch.ComplianceAlertsJson = complianceAlerts;
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to update' });
  try { await atPatch(base, 'Campaign_Dossiers', dossierId, patch); return res.json({ success: true, dossierId, updated: Object.keys(patch) }); }
  catch (e) { return res.status(500).json({ error: e.message }); }
}

// ── v7.6: Access control ─────────────────────────────────────
// Reference data with no customer information
const PUBLIC_ACTIONS = ['vendors', 'violations', 'cron-status'];
// Server-to-server only: never callable from a browser
// Third parties and Regulator rehearsal actions, by the plan feature they need
const PLAN_FEATURE = {
  'register': 'third_parties', 'partner-register': 'third_parties', 'affiliate-register': 'third_parties',
  'vendor-watch': 'third_parties', 'relationship-watch': 'third_parties', 'marketing-check': 'third_parties',
  'consent-check': 'third_parties', 'competitor-watch': 'third_parties', 'competitor-intelligence': 'third_parties',
  'sector-intelligence': 'third_parties',
  'simulation-run': 'rehearsal', 'simulation-recheck': 'rehearsal',
};
const INTERNAL_ACTIONS = ['send-alert', 'backfill-processor-fixes', 'sweep-trackers'];

// Actions that read, update or delete one customer record by id
const OWNED_RECORD_TABLES = {
  'register':           'Vendor_Register',
  'partner-register':   'Partner_Register',
  'affiliate-register': 'Affiliate_Register',
  'competitor-watch':   'Competitor_Watch',
};

async function assertRecordOwnership(req, res, auth) {
  if (auth.kind !== 'member') return true; // internal / cron callers are trusted
  const { action } = req.query;
  let table = null, recordId = null;
  if (action === 'report') {
    table = REPORT_TABLES[req.query.type];
    recordId = req.query.recordId;
  } else if (OWNED_RECORD_TABLES[action]) {
    table = OWNED_RECORD_TABLES[action];
    recordId = req.method === 'DELETE' ? req.query.recordId : req.body?.recordId;
  }
  if (!table || !recordId) return true; // creating a new record, or nothing to check
  if (!isRecordId(recordId)) { res.status(400).json({ error: 'Invalid recordId' }); return false; }
  const r = await atFetch(`${airtableBase()}/${encodeURIComponent(table)}/${recordId}`, { headers: atHeaders(process.env.AIRTABLE_TOKEN) });
  if (r.status === 404) { res.status(404).json({ error: 'Record not found' }); return false; }
  if (!r.ok) throw new Error(`Ownership check failed: Airtable ${r.status}`);
  const rec = await r.json();
  // Same response as "not found", so record ids can't be probed
  if (rec.fields?.UserID !== auth.userId) { res.status(404).json({ error: 'Record not found' }); return false; }
  return true;
}

// ── Router ────────────────────────────────────────────────────
export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;
  try {
    // v7.6 — identity, then ownership of any record touched by id
    const auth = await requireAuth(req, res, { publicActions: PUBLIC_ACTIONS });
    if (!auth) return;
    if (INTERNAL_ACTIONS.includes(action) && auth.kind !== 'internal') {
      return res.status(403).json({ error: 'Not allowed', code: 'internal_only' });
    }
    if (!(await assertRecordOwnership(req, res, auth))) return;
    // Tools that are on Pro and Agency only (_plans.js)
    if (PLAN_FEATURE[action] && !(await requireFeature(req, res, auth, PLAN_FEATURE[action]))) return;

    if (action === 'report'                  && req.method === 'GET')                       return await handleReport(req, res);
    if (action === 'vendors'                 && req.method === 'GET')                       return await handleVendors(req, res);
    if (action === 'violations'              && req.method === 'GET')                       return await handleViolations(req, res);
    if (action === 'load'                    && req.method === 'POST')                      return await handleLoad(req, res);
    if (action === 'history'                 && req.method === 'GET')                       return await handleHistory(req, res);
    if (action === 'summary'                 && req.method === 'GET')                       return await handleSummary(req, res);
    if (action === 'marketing-checks'         && req.method === 'GET')                      return await handleMarketingCheck(req, res);
    if (action === 'marketing-check'          && req.method === 'POST')                     return await handleMarketingCheck(req, res);
    if (action === 'consent-check'            && req.method === 'POST')                     return await handleConsentCheck(req, res);

    if (action === 'register'                && ['POST','DELETE'].includes(req.method))     return await handleRegister(req, res);
    if (action === 'score-history'           && ['GET','POST'].includes(req.method))        return await handleScoreHistory(req, res);
    if (action === 'send-alert'              && req.method === 'POST')                      return await handleSendAlert(req, res);
    if (action === 'briefing'                && req.method === 'GET')                       return await handleBriefing(req, res);
    if (action === 'consent-expiry-check'    && req.method === 'POST')                      return await handleConsentExpiryCheck(req, res);
    if (action === 'simulation-run'          && req.method === 'POST')                      return (await checkLimit(req, res, auth, 'simulation')) ? await handleSimulationRun(req, res) : undefined;
    if (action === 'simulation-recheck'      && req.method === 'POST')                      return await handleSimulationRecheck(req, res);
    if (action === 'vendor-watch'            && req.method === 'GET')                       return await handleVendorWatch(req, res);
    if (action === 'relationship-watch'      && req.method === 'GET')                       return await handleRelationshipWatch(req, res);
    if (action === 'sector-intelligence'     && req.method === 'GET')                       return await handleSectorIntelligence(req, res);
    if (action === 'competitor-intelligence' && req.method === 'GET')                       return await handleCompetitorIntelligence(req, res);
    if (action === 'partner-register'        && ['POST','DELETE'].includes(req.method))     return await handlePartnerRegister(req, res);
    if (action === 'affiliate-register'      && ['POST','DELETE'].includes(req.method))     return await handleAffiliateRegister(req, res);
    if (action === 'competitor-watch'        && ['POST','DELETE'].includes(req.method))     return await handleCompetitorWatch(req, res);
    if (action === 'backfill-processor-fixes' && req.method === 'POST')                     return await handleBackfillProcessorFixes(req, res);
    if (action === 'sweep-trackers'           && req.method === 'POST')                     return await handleSweepTrackers(req, res);
    if (action === 'cron-status'              && req.method === 'GET')                      return await handleCronStatus(req, res);
    if (action === 'dossier-toggle-monitoring' && req.method === 'POST')                     return await handleDossierToggleMonitoring(req, res);
    return res.status(400).json({ error: 'Unknown action' });
  } catch (error) {
    console.error('data.js error:', error);
    return res.status(500).json({ error: 'Internal server error', detail: error.message });
  }
}
