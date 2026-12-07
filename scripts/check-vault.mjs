// node scripts/check-vault.mjs — checks the Evidence vault (api/_vault.js)
// against a fake Airtable: every source becomes a dated entry, "we accept
// the risk" stays out, and a pack code only verifies while nothing changes.
import assert from 'node:assert/strict';

process.env.BASE_ID = 'base'; process.env.AIRTABLE_TOKEN = 'token';
const ago = n => new Date(Date.now() - n * 864e5).toISOString();
const TABLES = {
  AI_Compliance_Checks: [{ id: 'recAAAAAAAAAAAAA1', createdTime: ago(2), fields: { UserID: 'u1', CheckDate: ago(2).slice(0, 10), Verdict: 'Go', FileName: 'Email' } }],
  Evidence_Certifications: [{ id: 'recBBBBBBBBBBBBB1', createdTime: ago(1), fields: { UserID: 'u1', CertifiedDate: ago(1).slice(0, 10), Issue: 'Save 40%' } }],
  Campaign_Dossiers: [{ id: 'recCCCCCCCCCCCCC1', createdTime: ago(5), fields: { UserID: 'u1', CampaignTitle: 'BF', ApprovedAt: ago(1), ApprovedBy: 'Sam (s@x.co)' } }],
  List_Intelligence_Checks: [{ id: 'recDDDDDDDDDDDDD1', createdTime: ago(12), fields: { UserID: 'u1', CheckDate: ago(12).slice(0, 10), ListName: 'News', TotalContacts: 100, LiabilityCount: 5 } }],
  Vendor_Register: [
    { id: 'recIIIIIIIIIIIII1', createdTime: ago(70), fields: { UserID: 'u1', VendorName: 'Klaviyo', DPAStatus: 'Confirmed' } },
    { id: 'recIIIIIIIIIIIII2', createdTime: ago(70), fields: { UserID: 'u1', VendorName: 'Other', DPAStatus: 'Not requested' } },
  ],
  Compliance_Fixes: [
    { id: 'recJJJJJJJJJJJJJ1', createdTime: ago(30), fields: { UserID: 'u1', Status: 'completed', CompletedDate: ago(9).slice(0, 10), Description: 'Site Sweep: Tags before consent', Tool: 'Site Sweep', ExposureCategory: 'ICO' } },
    { id: 'recJJJJJJJJJJJJJ2', createdTime: ago(30), fields: { UserID: 'u1', Status: 'dismissed', DismissReason: 'accepted_risk', Description: 'x', ExposureCategory: 'ICO' } },
  ],
};
globalThis.fetch = async url => {
  const t = decodeURIComponent(String(url).match(/v0\/[^/]+\/([^?/]+)/)[1]);
  return TABLES[t] ? new Response(JSON.stringify({ records: TABLES[t] })) : new Response('{}', { status: 404 });
};
const V = await import('../api/_vault.js');

const all = await V.vaultEntries('u1');
assert.equal(all.length, 6, 'one entry per piece of evidence');
assert.ok(all.every(e => e.fp.length === 64 && e.kindLabel && e.at));
assert.ok(!all.some(e => e.title.includes('Other')), 'no agreement, no entry');
assert.ok(!all.some(e => e.source.endsWith('recJJJJJJJJJJJJJ2')), 'accepted risk is not evidence');
assert.equal(all.find(e => e.kind === 'fix_closed').title, 'Fixed: Tags before consent');
assert.deepEqual(all.map(e => e.at), [...all.map(e => e.at)].sort().reverse(), 'newest first');
assert.ok(V.filterEntries(all, { reg: 'ICO' }).every(e => e.regs.includes('ICO')));

const gen = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
const code = V.packCode({ reg: '' }, gen, V.packHash(V.filterEntries(all, { to: gen })));
const p = V.parsePackCode(code);
assert.ok(p && p.to === gen);
const verify = async () => V.packHash(V.filterEntries(await V.vaultEntries('u1'), p)).startsWith(p.hash);
assert.equal(await verify(), true, 'unchanged records verify');
TABLES.List_Intelligence_Checks[0].fields.TotalContacts = 999;
assert.equal(await verify(), false, 'an edited record no longer verifies');
assert.equal(V.parsePackCode('nonsense'), null);
assert.ok(V.toCsv([{ ...all[0], title: '=HYPERLINK("x")' }]).includes(`"'=HYPERLINK(""x"")"`), 'CSV formulas are neutralised');
console.log('vault: all checks passed');
