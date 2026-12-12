// ─────────────────────────────────────────────────────────────
// SENDWIZE — _vault.js v1.0 (Dec 2026)
// Evidence vault: one dated timeline of everything a member has
// checked, confirmed, approved or fixed, built from the records the
// tools already save. Nothing new is typed in and nothing is stored:
// the vault is a read across existing tables.
//
// Every entry carries a fingerprint (SHA-256 of what it says, the
// record it came from and when Airtable created that record). A pack
// code fingerprints every entry in an export, so the member can show
// later that an exported pack still matches what Sendwize holds.
//
// Deterministic: no AI. Every table and field is read defensively; a
// missing table or field means "no record", never a crash.
// ─────────────────────────────────────────────────────────────
import { createHash } from 'node:crypto';
import { atFetch, fq } from './_airtable.js';

export const VAULT_VERSION = 1;
export const REGULATORS = ['ICO', 'ASA', 'CMA'];
const DPA_OK = ['Confirmed', 'Confirmed and signed', 'In place'];
const PER_TABLE = 300;

// What each kind of entry is called, for filters, the pack contents and the CSV
export const KINDS = {
  copy_check:     'Copy check',
  evidence:       'Evidence confirmed',
  send_verdict:   'Send-day verdict',
  campaign_signoff: 'Campaign sign-off',
  page_scan:      'Landing page scan',
  list_check:     'List check',
  list_certificate: 'Pre-send certificate',
  optout_check:   'Opt-out check',
  domain_verified: 'Website ownership',
  site_sweep:     'Website sweep',
  site_guard:     'Site guard',
  supplier:       'Supplier agreement',
  fix_closed:     'Finding closed',
  fix_reviewed:   'Finding reviewed',
  rehearsal:      'Regulator rehearsal',
};

async function listAll(table, formula, max = PER_TABLE) {
  const out = [];
  let offset = '';
  try {
    do {
      let url = `https://api.airtable.com/v0/${process.env.BASE_ID}/${encodeURIComponent(table)}?pageSize=100&filterByFormula=${encodeURIComponent(formula)}`;
      if (offset) url += `&offset=${encodeURIComponent(offset)}`;
      const r = await atFetch(url, { headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` } });
      if (!r.ok) break;
      const d = await r.json();
      out.push(...(d.records || []));
      offset = d.offset || '';
    } while (offset && out.length < max);
  } catch { /* a missing table is "no records" */ }
  return out.slice(0, max);
}

const json = (s, fb) => { try { return JSON.parse(s || ''); } catch { return fb; } };
const n = v => Number(v || 0).toLocaleString('en-GB');
const plural = (k, w) => `${n(k)} ${w}${Number(k) === 1 ? '' : /(s|ch|sh|x)$/.test(w) ? 'es' : 's'}`;
const clip = (s, len) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > len ? s.slice(0, len - 1) + '…' : s; };
const isoOk = s => !!s && !isNaN(Date.parse(s));

// Date-only fields ("2026-11-03") get the record's own creation time when it
// was made the same day, so entries on one day sort in the order they happened.
function when(dateField, createdTime) {
  if (isoOk(dateField) && String(dateField).length > 10) return new Date(dateField).toISOString();
  if (isoOk(dateField)) {
    const d = String(dateField).slice(0, 10);
    return createdTime && createdTime.slice(0, 10) === d ? createdTime : `${d}T12:00:00.000Z`;
  }
  return createdTime || null;
}

export function fingerprint(e) {
  const basis = [e.kind, e.at, e.title, e.detail, e.source, e.recordedAt || ''].join('␟');
  return createHash('sha256').update(basis).digest('hex');
}

function entry(kind, regs, at, title, detail, rec, tool, extra = {}) {
  if (!at) return null;
  // A date-only field with no same-day record time: the time of day isn't known
  const dateOnly = at.endsWith('T12:00:00.000Z') && rec.createdTime?.slice(0, 10) !== at.slice(0, 10);
  const e = { kind, kindLabel: KINDS[kind], regs, at, title: clip(title, 160), detail: clip(detail, 400), tool, source: `${extra.table}:${rec.id}${extra.sub ? ':' + extra.sub : ''}`, recordedAt: rec.createdTime || null };
  e.fp = fingerprint(e);
  if (dateOnly) e.dateOnly = true;
  return e;
}

const VERDICT_WORDS = { go: 'Go', fix_first: 'Fix first', hold: 'Hold' };
const verdictWord = v => VERDICT_WORDS[v] || v || '';
const CLOSED_HOW = {
  improved_on_rerun: 'Closed and confirmed by a re-check.',
  claims_bank: 'Closed when the claim was backed by evidence in the claims bank.',
  manual: 'Marked as fixed by the team.',
};
const REVIEWED_WHY = { not_applicable: 'Reviewed and found not to apply to this business.', false_positive: 'Reviewed and found to be a false alarm.' };
const fixRegs = c => (REGULATORS.includes(c) ? [c] : []);

// ── Read every source, in parallel ───────────────────────────
export async function vaultEntries(userId) {
  return vaultEntriesFrom(await loadVaultSources(userId));
}

// The raw records behind the vault, so other reports (the monthly value
// email) can read the same records without fetching them twice
export async function loadVaultSources(userId) {
  const u = `{UserID}=${fq(userId)}`;
  const [copy, evidence, verdicts, dossiers, lists, certs, optouts, suppression, sweeps, vendors, fixes, sims] = await Promise.all([
    listAll('AI_Compliance_Checks', u),
    listAll('Evidence_Certifications', u),
    listAll('Send_Verdicts', u, 100),
    listAll('Campaign_Dossiers', u, 200),
    listAll('List_Intelligence_Checks', u),
    listAll('List_Intelligence_Certificates', u, 100),
    listAll('List_Optouts', u, 100),
    listAll('Suppression_Checks', u, 100),
    listAll('Site_Sweeps', u, 50),
    listAll('Vendor_Register', u, 200),
    listAll('Compliance_Fixes', `AND(${u},OR({Status}='completed',{Status}='dismissed'))`, 500),
    listAll('Simulations', u, 100),
  ]);
  return { copy, evidence, verdicts, dossiers, lists, certs, optouts, suppression, sweeps, vendors, fixes, sims };
}

export function vaultEntriesFrom({ copy = [], evidence = [], verdicts = [], dossiers = [], lists = [], certs = [], optouts = [], suppression = [], sweeps = [], vendors = [], fixes = [], sims = [] } = {}) {
  const out = [];
  const push = e => { if (e) out.push(e); };

  for (const r of copy) {
    const f = r.fields;
    if (!f.Verdict && !f.RiskScore && !f.CriticalIssues) continue; // failed runs
    const counts = [f.CriticalIssues ? plural(f.CriticalIssues, 'critical issue') : '', f.Warnings ? plural(f.Warnings, 'warning') : ''].filter(Boolean).join(', ') || 'Nothing flagged';
    const recheck = json(f.Analysis, {})?.recheckOf ? ' Re-check of an earlier version.' : '';
    // Set when the email was pulled from a connected platform, e.g. "mailchimp:abc123"
    const from = { mailchimp: 'Mailchimp', klaviyo: 'Klaviyo', hubspot: 'HubSpot' }[String(f.SourceRef || '').split(':')[0].toLowerCase()];
    push(entry('copy_check', ['ASA', 'CMA'], when(f.CheckDate, r.createdTime), `Copy checked: ${f.FileName || 'marketing copy'}`,
      `${f.Verdict ? `Result: ${f.Verdict}. ` : ''}${counts}.${recheck}${from ? ` Pulled from ${from}.` : ''}${f.ContentHash ? ` Copy fingerprint ${String(f.ContentHash).slice(0, 12)}.` : ''}`,
      r, 'ai-checker.html', { table: 'AI_Compliance_Checks' }));
  }
  for (const r of evidence) {
    const f = r.fields;
    push(entry('evidence', ['ASA', 'CMA'], when(f.CertifiedDate, r.createdTime), `Evidence confirmed: ${f.Issue || f.Regulation || 'claim'}`,
      [f.Regulation, f.Location ? `Where: ${f.Location}` : ''].filter(Boolean).join('. ') + '. The team confirmed it holds evidence for this claim.',
      r, 'ai-checker.html', { table: 'Evidence_Certifications' }));
  }
  for (const r of verdicts) {
    const f = r.fields;
    push(entry('send_verdict', ['ASA', 'CMA', 'ICO'], when(f.CreatedAt, r.createdTime), `Send-day verdict: ${f.CampaignName || 'campaign'}`,
      `Result: ${verdictWord(f.Verdict)}.${f.Channel ? ` Channel: ${f.Channel}.` : ''}${f.ListName ? ` List: ${f.ListName}.` : ''}${f.Fingerprint ? ` Fingerprint ${String(f.Fingerprint).slice(0, 12)}.` : ''}`,
      r, 'send-verdict.html', { table: 'Send_Verdicts' }));
  }
  for (const r of dossiers) {
    const f = r.fields;
    const title = f.CampaignTitle || 'campaign';
    const so = json(f.SignoffJson, null);
    if (so?.requestedAt) {
      push(entry('campaign_signoff', ['ASA', 'CMA'], so.requestedAt, `Sign-off requested: ${title}`,
        `Sent to ${so.approverName || 'an approver'} for approval${so.requestedBy ? ` by ${so.requestedBy}` : ''}.${so.flaggedCount != null ? ` ${plural(so.flaggedCount, 'check')} flagged, ${n(so.clearCount)} clear at the time.` : ''}`,
        r, 'campaign-defence.html', { table: 'Campaign_Dossiers', sub: 'signoff-request' }));
    }
    if (so?.status === 'returned' && so.decidedAt) {
      push(entry('campaign_signoff', ['ASA', 'CMA'], so.decidedAt, `Sent back for changes: ${title}`,
        `${String(so.decidedBy || 'The approver').split(' (')[0]} asked for changes before launch${so.decisionNote ? `: "${clip(so.decisionNote, 200)}"` : '.'}`,
        r, 'campaign-defence.html', { table: 'Campaign_Dossiers', sub: 'signoff-returned' }));
    }
    const snaps = json(f.UrlSnapshots, []).filter(x => x && x.status !== 'error').length;
    if (f.ApprovedAt) {
      push(entry('campaign_signoff', ['ASA', 'CMA'], when(f.ApprovedAt, r.createdTime), `Campaign approved: ${title}`,
        `Approved${f.ApprovedBy ? ` by ${String(f.ApprovedBy).split(' (')[0]}` : ''}${so?.heldConfirmed ? ', confirming the copy check Hold' : ''}. The copy and pages were frozen at approval${snaps ? `, with ${plural(snaps, 'page snapshot')}` : ''}.${f.ApprovalHash ? ` Approval fingerprint ${String(f.ApprovalHash).slice(0, 16)}.` : ''}`,
        r, 'campaign-defence.html', { table: 'Campaign_Dossiers', sub: 'approved' }));
    }
    if (f.PageScanAt) {
      const scan = json(f.PageScanJson, null);
      const pages = scan?.totals?.pages ?? (Array.isArray(scan?.pages) ? scan.pages.length : null);
      push(entry('page_scan', ['ASA', 'CMA'], when(f.PageScanAt, r.createdTime), `Landing pages scanned: ${title}`,
        `${pages ? `${plural(pages, 'page')} checked for claims, pricing and urgency.` : 'Pages checked for claims, pricing and urgency.'}${f.PageScanStatus ? ` Status: ${f.PageScanStatus}.` : ''}`,
        r, 'campaign-defence.html', { table: 'Campaign_Dossiers', sub: 'page-scan' }));
    }
  }
  for (const r of lists) {
    const f = r.fields;
    const pct = f.LiabilityPct != null ? Math.round(Number(f.LiabilityPct)) : (f.TotalContacts ? Math.round(((f.LiabilityCount || 0) / f.TotalContacts) * 100) : 0);
    push(entry('list_check', ['ICO'], when(f.CheckDate, r.createdTime), `List checked: ${f.ListName || 'contact list'}`,
      `${plural(f.TotalContacts || 0, 'contact')} checked for consent evidence and age: ${n(f.LiabilityCount || 0)} (${pct}%) without strong evidence.${f.Expiring30 ? ` ${n(f.Expiring30)} consents due to expire within 30 days.` : ''}`,
      r, 'list-intelligence.html', { table: 'List_Intelligence_Checks' }));
  }
  for (const r of certs) {
    const f = r.fields;
    push(entry('list_certificate', ['ICO'], when(f.IssuedDate, r.createdTime), `Pre-send certificate: ${f.ListName || 'contact list'}`,
      `Certificate ${f.CertificateID || r.id}: ${n(f.ActiveCount || 0)} of ${n(f.TotalContacts || 0)} contacts cleared to send${f.ICOStatus ? `, ${String(f.ICOStatus).toLowerCase()}` : ''}.${f.ExpiresAt ? ` Valid until ${f.ExpiresAt}.` : ''}`,
      r, 'list-intelligence.html', { table: 'List_Intelligence_Certificates' }));
  }
  for (const r of optouts) {
    const f = r.fields;
    push(entry('optout_check', ['ICO'], when(f.CheckDate, r.createdTime), `Opt-outs checked: ${f.ListName || 'contact list'}`,
      `${plural(f.Count || 0, 'opt-out')} recorded and checked against your other lists. Stored as one-way hashes, not email addresses.`,
      r, 'list-intelligence.html', { table: 'List_Optouts' }));
  }
  for (const r of suppression) {
    const f = r.fields;
    push(entry('optout_check', ['ICO'], when(f.CheckDate, r.createdTime), 'Suppression list checked',
      `${f.SendListSize != null ? `A send list of ${plural(f.SendListSize, 'contact')}` : 'A send list'} was checked against ${f.SuppressionListSize != null ? `a suppression list of ${plural(f.SuppressionListSize, 'address')}` : 'the suppression list'}${f.MatchesFound != null ? `: ${plural(f.MatchesFound, 'match')} found` : ''}.`,
      r, 'list-intelligence.html', { table: 'Suppression_Checks' }));
  }
  for (const r of sweeps) {
    const f = r.fields;
    if (!f.Domain) continue;
    if (f.VerifiedAt) push(entry('domain_verified', ['ICO', 'CMA'], when(f.VerifiedAt, r.createdTime), `Ownership proven: ${f.Domain}`,
      'Sendwize confirmed this business controls the domain before watching it.', r, 'site-sweep.html', { table: 'Site_Sweeps', sub: 'verified' }));
    if (f.LastSweptAt && f.SweepJson) {
      const s = json(f.SweepJson, {});
      const found = Array.isArray(s.findings) ? s.findings.length : null;
      const score = f.SiteScore ?? s.score;
      push(entry('site_sweep', ['ICO', 'CMA'], when(f.LastSweptAt, r.createdTime), `Website swept: ${f.Domain}`,
        `Cookies, privacy notice, sign-up consent, terms and business identity checked.${score != null ? ` Site score ${score}/100.` : ''}${found != null ? ` ${found ? plural(found, 'area') + ' flagged for review' : 'Nothing flagged'}.` : ''}`,
        r, 'site-sweep.html', { table: 'Site_Sweeps', sub: `sweep-${f.LastSweptAt}` }));
    }
    if (f.GuardEnabledAt) push(entry('site_guard', ['ICO'], when(f.GuardEnabledAt, r.createdTime), `Site guard switched on: ${f.Domain}`,
      'From this date, real page views record which tags fired and whether the visitor had made a consent choice first.', r, 'site-sweep.html', { table: 'Site_Sweeps', sub: 'guard' }));
  }
  for (const r of vendors) {
    const f = r.fields;
    const status = f.DPAStatus || f.AgreementStatus;
    if (!DPA_OK.includes(status)) continue;
    push(entry('supplier', ['ICO'], when(f.LastChecked, r.createdTime), `Supplier agreement on file: ${f.VendorName || 'platform'}`,
      `Data processing agreement recorded as "${status}"${f.Category ? ` (${String(f.Category).toLowerCase()})` : ''}.`,
      r, 'vendor-checker.html', { table: 'Vendor_Register' }));
  }
  for (const r of fixes) {
    const f = r.fields;
    // Descriptions often start with the tool's name ("Site Sweep: …"); the entry says it later
    let what = String(f.Description || f.FixType || 'finding').replace(/_/g, ' ');
    const pre = what.match(/^([A-Za-z ]{3,30}):\s+/);
    if (pre && (/^(ai checker|sending context)$/i.test(pre[1]) || pre[1].toLowerCase() === String(f.Tool || '').toLowerCase())) what = what.slice(pre[0].length);
    what = clip(what.charAt(0).toUpperCase() + what.slice(1), 140);
    if (f.Status === 'completed') {
      push(entry('fix_closed', fixRegs(f.ExposureCategory), when(f.CompletedDate, r.createdTime), `Fixed: ${what}`,
        `${CLOSED_HOW[f.CompletionSource] || CLOSED_HOW.manual}${f.CreatedDate ? ` First found on ${f.CreatedDate}${f.Tool ? ` by ${f.Tool}` : ''}.` : ''}`,
        r, '', { table: 'Compliance_Fixes' }));
    } else if (REVIEWED_WHY[f.DismissReason]) {
      // "We accept the risk" is not evidence of anything, so it stays out
      push(entry('fix_reviewed', fixRegs(f.ExposureCategory), when(f.DismissedDate, r.createdTime), `Reviewed: ${what}`,
        `${REVIEWED_WHY[f.DismissReason]}${f.CreatedDate ? ` Raised on ${f.CreatedDate}${f.Tool ? ` by ${f.Tool}` : ''}.` : ''}`,
        r, '', { table: 'Compliance_Fixes' }));
    }
  }
  for (const r of sims) {
    const f = r.fields;
    if (!REGULATORS.includes(f.Regulator)) continue;
    push(entry('rehearsal', [f.Regulator], when(f.CreatedAt, r.createdTime), `${f.Regulator} investigation rehearsed`,
      `The team rehearsed answering an ${f.Regulator} enquiry from its own records${f.Band ? ` (${f.Band})` : ''}.`,
      r, 'ico-simulator.html', { table: 'Simulations' }));
  }

  // Newest first; ties broken by source so the order never changes
  return out.sort((a, b) => b.at.localeCompare(a.at) || a.source.localeCompare(b.source));
}

// ── Filters, summary and pack code ───────────────────────────
export function filterEntries(entries, { from = '', to = '', reg = '' } = {}) {
  const f = /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : '';
  const t = isoOk(to) ? new Date(to).toISOString() : '';
  const r = REGULATORS.includes(reg) ? reg : '';
  return entries.filter(e => (!f || e.at.slice(0, 10) >= f) && (!t || e.at <= t) && (!r || e.regs.includes(r)));
}

export function summarise(entries) {
  const byKind = {}, byReg = { ICO: 0, ASA: 0, CMA: 0 };
  for (const e of entries) {
    byKind[e.kind] = (byKind[e.kind] || 0) + 1;
    for (const r of e.regs) byReg[r] = (byReg[r] || 0) + 1;
  }
  const dates = entries.map(e => e.at).sort();
  return {
    total: entries.length, byReg,
    byKind: Object.entries(byKind).sort((a, b) => b[1] - a[1]).map(([kind, count]) => ({ kind, label: KINDS[kind], count })),
    first: dates[0] || null, last: dates[dates.length - 1] || null,
  };
}

// One hash over every entry fingerprint in the pack, in order
export function packHash(entries) {
  return createHash('sha256').update(entries.map(e => e.fp).join('\n')).digest('hex');
}

// SWV1.<from or 0>.<generated, epoch seconds>.<regulator or ALL>.<first 16 of the pack hash>
// Everything needed to rebuild the same pack and compare is in the code itself.
export function packCode({ from = '', reg = '' }, generatedAt, hash) {
  return ['SWV1', from ? from.replace(/-/g, '') : '0', Math.floor(Date.parse(generatedAt) / 1000), reg || 'ALL', hash.slice(0, 16)].join('.');
}

export function parsePackCode(code) {
  const m = String(code || '').trim().match(/^SWV1\.(0|\d{8})\.(\d{9,11})\.(ALL|ICO|ASA|CMA)\.([0-9a-f]{16})$/i);
  if (!m) return null;
  const from = m[1] === '0' ? '' : `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`;
  return { from, to: new Date(Number(m[2]) * 1000).toISOString(), reg: m[3].toUpperCase() === 'ALL' ? '' : m[3].toUpperCase(), hash: m[4].toLowerCase() };
}

// CSV for spreadsheets and for handing to an adviser
export function toCsv(entries) {
  const cell = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = [['Date and time (UTC)', 'Type', 'Regulator', 'Record', 'Detail', 'Recorded in Sendwize', 'Fingerprint (SHA-256)']];
  for (const e of entries) rows.push([e.at, e.kindLabel, e.regs.join(' / '), e.title, e.detail, e.recordedAt || '', e.fp]);
  // Excel trips on formulas in text; a leading quote keeps them as text
  return rows.map(r => r.map(v => cell(/^[=+\-@]/.test(String(v)) ? `'${v}` : v)).join(',')).join('\r\n');
}
