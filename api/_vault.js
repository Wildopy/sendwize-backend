// ─────────────────────────────────────────────────────────────
// SENDWIZE — _vault.js v1.0 (Dec 2026)
// Evidence vault: every record Sendwize already keeps that shows a
// member checked their marketing before it went out, gathered in one
// place, and a defence pack built from any of them for the ICO, ASA,
// CMA or a complaint.
//
// Nothing new is collected. Each item is read from the tool's own
// table (copy checks, approved campaigns and sign-offs, list checks,
// site sweeps, findings and fixes). Airtable sets each record's
// createdTime itself, so it is the time the record was made.
//
// Each item gets a seal: SHA-256 of what the pack shows for it plus its
// record id and creation time. The pack's fingerprint is SHA-256 of
// the seals in order. If anything in a record changes later, its seal
// changes, so two packs can be compared line by line.
//
// This module only shapes records; report.js reads Airtable and
// answers requests (action=vault, action=pack).
// ─────────────────────────────────────────────────────────────
import { createHash } from 'node:crypto';
import { sendCall } from './_send-call.js';

export const VAULT_TABLES = {
  copy: 'AI_Compliance_Checks',
  campaign: 'Campaign_Dossiers',
  list: 'List_Intelligence_Checks',
  site: 'Site_Sweeps',
  fix: 'Compliance_Fixes',
  certified: 'Evidence_Certifications',
  verdict: 'Send_Verdicts',
};
export const KIND_LABELS = { copy: 'Copy check', campaign: 'Campaign approval', list: 'List check', site: 'Site sweep', verdict: 'Send-day verdict' };
const PLATFORMS = { mailchimp: 'Mailchimp', klaviyo: 'Klaviyo', hubspot: 'HubSpot' };

const parse = (s, fb) => { try { return s ? JSON.parse(s) : fb; } catch { return fb; } };
const day = v => { const s = String(v || ''); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : ''; };
const clip = (s, n) => String(s ?? '').slice(0, n);
const nice = s => { s = String(s || '').replace(/_/g, ' ').trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
const sha = s => createHash('sha256').update(s).digest('hex');

// Stable JSON (sorted keys) so the same content always gives the same seal
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
export const sealOf = (item) => sha(canon({ id: item.id, recordedAt: item.recordedAt, kind: item.kind, detail: item.detail, title: item.title, outcome: item.outcome }));
export const packFingerprint = items => sha(items.map(i => i.seal).join('\n'));

// ── One record → one vault item (summary + the detail a pack shows) ──
const BUILD = {
  copy(r) {
    const f = r.fields || {};
    const a = parse(f.Analysis, {});
    const violations = Array.isArray(a.violations) ? a.violations : [];
    const call = sendCall(violations);
    const [platform] = String(f.SourceRef || '').split(':');
    return {
      title: f.FileName || 'Copy check', outcome: call.label, tone: call.verdict,
      summary: [f.ContentType ? nice(f.ContentType) : '', PLATFORMS[platform] ? `pulled from ${PLATFORMS[platform]}` : '', `${violations.filter(v => String(v.severity).toLowerCase() !== 'low').length} finding${violations.length === 1 ? '' : 's'}`].filter(Boolean).join(' · '),
      detail: {
        channel: f.ContentType || '', source: PLATFORMS[platform] ? `${PLATFORMS[platform]} campaign ${f.SourceRef.split(':')[1]}` : 'Pasted or uploaded',
        copy: clip(f.MarketingCopy, 6000), riskScore: f.RiskScore ?? null, rulesApplied: a.rulesApplied || [],
        findings: violations.slice(0, 30).map(v => ({ severity: v.severity || '', regulation: clip(v.regulation, 120), issue: clip(v.issue, 400), location: clip(v.location, 120), recommendation: clip(v.recommendation, 400), needsEvidence: !!v.requiresEvidence })),
        recheckOf: a.recheckOf || null,
      },
    };
  },
  campaign(r) {
    const f = r.fields || {};
    if (!f.ApprovedAt && f.DefenceStatus !== 'approved') return null;
    const so = parse(f.SignoffJson, null);
    const signedOff = so && so.status === 'approved';
    return {
      title: f.CampaignTitle || 'Campaign', outcome: signedOff ? 'Signed off' : 'Approved', tone: 'go',
      summary: [f.ApprovedBy ? `approved by ${f.ApprovedBy}` : '', signedOff && so.decidedBy ? `signed off by ${so.decidedBy}` : '', f.EvidenceStrength ? `evidence ${String(f.EvidenceStrength).toLowerCase()}` : ''].filter(Boolean).join(' · '),
      detail: {
        approvedAt: f.ApprovedAt || null, approvedBy: f.ApprovedBy || '', owner: f.OwnerName || '',
        approvalHash: f.ApprovalHash || '', evidenceStrength: f.EvidenceStrength || '', healthScore: f.HealthScore ?? null,
        channels: parse(f.Channels, []), copy: clip(f.CampaignCopySnapshot, 6000),
        signoff: so ? { status: so.status || '', approver: so.approverName || '', requestedBy: so.requestedBy || '', requestedAt: so.requestedAt || null, decidedAt: so.decidedAt || null, decidedBy: so.decidedBy || '', note: clip(so.decisionNote || so.note, 400) } : null,
        pages: parse(f.UrlSnapshots, []).slice(0, 10).map(s => ({ url: s.url || '', status: s.status || '', capturedAt: s.capturedAt || s.timestamp || null, contentHash: s.contentHash || s.hash || null })),
        timeline: parse(f.CampaignEventsJson, []).slice(-15).map(e => ({ date: e.date || null, title: clip(e.title, 120), detail: clip(e.detail, 300) })),
      },
    };
  },
  list(r) {
    const f = r.fields || {};
    const total = Number(f.TotalContacts) || 0;
    const below = Number(f.LiabilityCount) || 0;
    return {
      title: f.ListName || 'Contact list', outcome: below ? `${below.toLocaleString('en-GB')} below consent bar` : 'Consent on file', tone: below ? 'fix_first' : 'go',
      summary: total ? `${total.toLocaleString('en-GB')} contacts checked` : '',
      detail: { totalContacts: total, activeCount: f.ActiveCount ?? null, atRiskCount: f.AtRiskCount ?? null, belowConsentBar: below, belowConsentPct: f.LiabilityPct ?? null, consentHealthScore: f.ConsentHealthScore ?? null },
    };
  },
  site(r) {
    const f = r.fields || {};
    if (!f.LastSweptAt) return null;
    const sw = parse(f.SweepJson, {});
    const findings = Array.isArray(sw.findings) ? sw.findings : [];
    return {
      title: f.Domain || 'Website', outcome: typeof f.SiteScore === 'number' ? `Score ${f.SiteScore}` : 'Swept', tone: findings.length ? 'fix_first' : 'go',
      summary: [f.RunCount ? `${f.RunCount} sweep${f.RunCount === 1 ? '' : 's'}` : '', findings.length ? `${findings.length} finding${findings.length === 1 ? '' : 's'} on the last one` : ''].filter(Boolean).join(' · '),
      detail: { domain: f.Domain || '', lastSweptAt: f.LastSweptAt, siteScore: f.SiteScore ?? null, findings: findings.slice(0, 20).map(x => ({ title: clip(x.title || x.issue, 200), severity: x.severity || '', page: clip(x.url || x.page, 200) })) },
    };
  },
  verdict(r) {
    const f = r.fields || {};
    return {
      title: f.CampaignName || 'Campaign', outcome: f.Verdict || 'Recorded', tone: /hold/i.test(f.Verdict) ? 'hold' : /fix/i.test(f.Verdict) ? 'fix_first' : 'go',
      summary: [f.Channel, f.ListName].filter(Boolean).join(' · '),
      detail: { fingerprint: f.Fingerprint || '', channel: f.Channel || '', list: f.ListName || '' },
    };
  },
};

const DATE_OF = {
  copy: (r) => r.createdTime || r.fields.CheckDate,
  campaign: (r) => r.fields.ApprovedAt || r.fields.SubmittedAt || r.createdTime,
  list: (r) => r.fields.SnapshotTimestamp || r.fields.CheckDate || r.createdTime,
  site: (r) => r.fields.LastSweptAt || r.createdTime,
  verdict: (r) => r.fields.CreatedAt || r.createdTime,
};

export function vaultItem(kind, r) {
  const b = BUILD[kind]?.(r);
  if (!b) return null;
  const item = { id: r.id, kind, kindLabel: KIND_LABELS[kind], date: day(DATE_OF[kind](r)) || day(r.createdTime), recordedAt: r.createdTime || null, ...b };
  item.seal = sealOf(item);
  return item;
}

// Findings raised against a record and what happened to them
export function fixView(r) {
  const f = r.fields || {};
  return {
    sourceId: f.SourceRecordID || null, what: nice(f.FixType), severity: f.Severity || '', tool: f.Tool || '',
    raised: day(f.CreatedDate) || day(r.createdTime), status: f.Status || 'pending',
    closed: day(f.CompletedDate) || day(f.DismissedDate) || null,
    how: f.Status === 'completed' ? ({ improved_on_rerun: 'confirmed by re-running the check', verified: 'confirmed by re-running the check', manual: 'marked fixed by hand', claims_bank: 'answered in Claims watched' }[f.CompletionSource] || 'marked fixed')
      : f.Status === 'dismissed' ? ({ not_applicable: 'not applicable to the business', false_positive: 'Sendwize got it wrong', accepted_risk: 'risk accepted' }[f.DismissReason] || 'dismissed') : 'open',
  };
}
export function certView(r) {
  const f = r.fields || {};
  return { checkId: f.CheckRecordID || null, regulation: clip(f.Regulation, 200), issue: clip(f.Issue, 300), certifiedOn: day(f.CertifiedDate) || day(r.createdTime) };
}

// Text search over what a person would recognise an item by
export function matches(item, q) {
  if (!q) return true;
  const hay = `${item.title} ${item.summary} ${item.kindLabel} ${item.outcome}`.toLowerCase();
  return String(q).toLowerCase().split(/\s+/).filter(Boolean).every(w => hay.includes(w));
}
