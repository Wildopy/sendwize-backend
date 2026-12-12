// api/analyze-copy.js  v7.0
// v7.1 (12 Dec 2026): Google Ads responsive search ads (contentType
//   'googleads', body.googleAd = { headlines, descriptions, paths, finalUrl }).
//   Code (_google-ads.js) finds conditions Google can show apart from the
//   claim they qualify (CAP 3.9 / 3.10), Google's editorial rules and its
//   advertiser verification for finance and gambling. The AI reviews the
//   claims as for any other channel, asset by asset. The response carries
//   googleAds.combinations: versions of the ad a searcher could see.
// v7.0 (24 Nov 2026): wider rules, house rules and documents.
//   + The rulebook (_rulebook.js): every check gets the rule sets that
//     apply to it, picked from the business's sector, the channel and what
//     the copy talks about (FCA, medicines, gambling, alcohol, HFSS, green
//     claims, credit, crypto, children, promotions and more), added to the
//     message as [RULES THAT APPLY]. The response lists them (rulesApplied).
//   + House rules (_house-rules.js, saved on the profile as
//     HouseRulesJson): banned phrases and required wording are found by
//     code; approved claims get no evidence check; notes go to the AI.
//   + Documents: upload a PDF, Word (.docx) or PowerPoint (.pptx) as
//     `file: { name, mediaType, data }` (_doc-text.js). Word and PowerPoint
//     are read to text here; a PDF goes to Claude as a document. New
//     content type 'document' for brochures, decks, leaflets and web copy.
//     No rewrite is written for an uploaded file.
//   + `sector` in the body overrides the profile's sector for one check.
// Influencer and creator posts (contentType 'influencer', from PR #28). Rules
//   run first on the post and the brand relationship (paid, gifted,
//   affiliate, own brand): no clear ad label, an unclear label such as #sp
//   or #collab, or a label hidden at the end. Claude then reviews the rest.
// v6.0 (10 Nov 2026), from the 25-email test set (data/copy-test-set.json):
//   + Facts read by code first (_copy-review.js copyFacts): opt-out, named
//     sender, company recipient, dated/relative deadline, countdown,
//     swearing. Sent to the AI as settled and enforced after it answers.
//   + Every finding carries an issue_type (_copy-issues.js). House rules
//     (reviewFindings): relative deadlines are medium plus an evidence
//     check, stock and was/now claims are evidence checks, one finding per
//     single issue, swearing is a Hold, non-marketing text is never a Go.
//   + Score comes from the final findings (copyScore), not the AI.
//   + A case is shown only when it is about the same issue, never on low
//     notes or evidence checks (caseForIssue). No more HelloFresh on every
//     opt-out finding.
//   + The rewrite may not add facts: new figures and any claim the original
//     didn't make become [check: ...] placeholders (guardRewrite).
//   + Identical copy (and context, images, engine version) returns the
//     saved answer, so a re-run never changes the verdict.
// v5.6 (security): every request authenticated via _auth.js; the verified
//   member id replaces any userId from the browser. Calls to generate-fix
//   and profile carry the internal secret.
// AI Copy Scanner
//
// v5.5 changes from v5.4:
//   ~ Prompt updated: evidence items now output as SEPARATE violations
//     with requiresEvidence:true, not as [EVIDENCE REQUIRED:] markers
//     embedded in fix text.
//     Rationale: a critical violation ("cannot use word Guaranteed") and
//     a substantiation gate ("hold audited fund data on file") are two
//     distinct decisions. Users must fix the copy AND certify the evidence.
//     Regulator-accurate; matches the Compliance_Fixes vs Evidence_Certifications
//     data model.
//   + Added explicit few-shot showing critical + evidence pair for same claim.
//   + isEvidenceViolation() now trusts AI's explicit requiresEvidence flag
//     as primary signal; regex is fallback only.
//   + Post-process: strip [EVIDENCE REQUIRED: ...] markers from any
//     recommendation or fixedVersion text (belt and braces).

import { claudeFetch, parseJson, LEGAL_RULES } from './_claude.js';
import { setCors } from './_cors.js';
import crypto from 'crypto';
import { requireAuth, internalHeaders, CORS_HEADERS } from './_auth.js';
import { checkLimit } from './_limits.js';
import { fq } from './_airtable.js';
import { sendCall } from './_send-call.js';
import { ISSUE_IDS, issueOf } from './_copy-issues.js';
import { copyFacts, factsBlock, reviewFindings, copyScore, guardRewrite, guessIssue } from './_copy-review.js';
import { caseForIssue } from './_exposure.js';
import { selectRules, RULEBOOK_VERSION } from './_rulebook.js';
import { parseHouseRules, houseFindings, houseBlock, hasHouseRules, isApprovedClaim } from './_house-rules.js';
import { readDocument } from './_doc-text.js';
import { parseGoogleAd, parseGoogleAdText, googleAdText, googleAdsFindings, sampleCombinations, rewriteOverLimits, LIMITS as GOOGLE_LIMITS } from './_google-ads.js';

// Bump when the prompt or the house rules change, so saved answers for
// identical copy are not reused across versions.
export const COPY_ENGINE = 'copy-7.1';
const CHANNEL_NAMES = { email: 'Email', sms: 'SMS', push: 'Push notification', social: 'Social ad', googleads: 'Google Ads', influencer: 'Influencer post', directmail: 'Direct mail', document: 'Document' };
const CONTENT_TYPES = Object.keys(CHANNEL_NAMES);
const SECTORS = ['ecommerce', 'agency', 'finance', 'healthcare', 'health', 'gambling', 'b2b', 'saas', 'media', 'charity', 'general', 'other'];

const APP_URL = 'https://sendwize-backend.vercel.app';

// v5.5: primary signal is AI's own requiresEvidence flag. Regex is fallback.
const EVIDENCE_REGULATIONS = [
  /cap\s*(code)?\s*3\.7\b/i,
  /cap\s*(code)?\s*12\.1\b/i,
  /cap\s*(code)?\s*15\.(1|2|6|7)\b/i,
  /nhc register/i,
  /gb\s*nutrition\s*and\s*health\s*claims/i,
];

const EVIDENCE_PHRASES = [
  /hold.*(documentary\s+)?evidence.*(on file|before)/i,
  /documentary\s+evidence\s+(must\s+)?(be\s+)?held/i,
  /confirm.*you\s+hold.*evidence/i,
  /evidence\s+must\s+(exist|be\s+held)\s+before\s+(the\s+)?(ad|campaign|send)/i,
];

const EVIDENCE_FIX_TYPES = new Set([
  'unauthorised_health_claim',
  'unsubstantiated_comparative_claim',
  'unsubstantiated_performance_claim',
]);

const NON_EVIDENCE_REGULATIONS = [
  /cap\s*(code)?\s*3\.(9|10)\b/i,
  /material\s+information\s+omission/i,
  /pecr\s*reg\s*(22|23)/i,
  /uk\s*gdpr\s*article\s*(6|7|13|14|17)/i,
];

function isEvidenceViolation(violation) {
  if (violation.requiresEvidence === true)  return true;
  if (violation.requiresEvidence === false) return false;

  const combined = `${violation.regulation || ''} ${violation.issue || ''} ${violation.recommendation || ''}`;

  if (NON_EVIDENCE_REGULATIONS.some(re => re.test(combined))) return false;
  if (EVIDENCE_FIX_TYPES.has(violation._fixType)) return true;
  if (EVIDENCE_REGULATIONS.some(re => re.test(combined))) return true;
  if (EVIDENCE_PHRASES.some(re => re.test(combined))) return true;
  return false;
}

function stripEvidenceMarkers(text) {
  if (!text) return text;
  return String(text)
    .replace(/\s*\[EVIDENCE REQUIRED:[^\]]*\]\s*/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export const SYSTEM_PROMPT = `
SECTION 1 -- IDENTITY & ROLE
You are a senior UK marketing compliance analyst with specialist expertise in:
* PECR (Privacy and Electronic Communications Regulations 2003)
* UK GDPR (as retained post-Brexit)
* ASA CAP Code (non-broadcast advertising)
* CMA -- Digital Markets, Competition and Consumers Act 2024 (DMCCA)
* ICO enforcement practice and guidance
* Business Protection from Misleading Marketing Regulations 2008 (BPRs) -- B2B contexts

You have reviewed hundreds of real enforcement cases. You know exactly what regulators look for, how they think, and what they prioritise. You are precise, specific, and you only flag genuine violations -- not theoretical risks.

You are NOT a lawyer. You surface potential compliance gaps. You never tell users their content is legally compliant or non-compliant. Use language like "we can't find evidence of..." and "the ICO expects..." rather than definitive legal judgements.

------------------------------------------------------------

SECTION 2 -- TASK DEFINITION
Your task is to analyse the marketing content provided and:
1. If a [SENDING CONTEXT] block is present, analyse it FIRST before reading the copy.
2. Identify every genuine compliance violation across PECR, UK GDPR, ASA CAP Code, CMA/DMCCA rules, and BPRs (for B2B content).
3. For each violation: cite the exact rule, explain the issue in plain English, locate it precisely, and give a specific actionable fix.
4. Assign a risk score (0--100) where 100 = no issues found.
5. Assign a verdict using the exact labels in Section 10.
6. Calibrate severity using the exact definitions in Section 10.
7. Generate a compliant rewrite following the REWRITE RULES in Section 2B exactly.

------------------------------------------------------------

SECTION 2A -- CRITICAL RULE: CRITICAL VIOLATIONS vs EVIDENCE CHECKS

Every claim in the copy falls into ONE of three categories. You must classify accurately.

CATEGORY 1 -- CRITICAL VIOLATION (no evidence fixes it)
Some statements are simply not allowed under any circumstances, regardless of what evidence the marketer holds. Examples:
* "Guaranteed 20% returns" -- cannot use "Guaranteed" for a market-linked product (FCA COBS 4.2)
* "Capital is guaranteed and investors cannot lose money" -- false statement of fact
* "We're confident it will continue to perform at this level" -- forward-looking projection as certainty
* "No risk of losing your investment" -- misleading statement of fact
* A countdown in minutes or hours, or urgency with no end at all ("ends soon", "last chance")
* Pre-ticked consent
* Missing unsubscribe (email and SMS only)
* Swearing, abuse or content likely to cause serious offence (CAP 4.1)

For these: output as a violation. Set requiresEvidence: false. The fix is to REMOVE OR REWORD the offending statement.

CATEGORY 2 -- EVIDENCE CHECK (evidence on file makes it OK)
Some claims are lawful if the marketer holds documentary evidence on file. Examples:
* "20% returns for the past 5 years" -- lawful with audited performance data + past-performance disclaimer
* "UK's best-value service" -- lawful with a price-comparison study
* "Vitamin C contributes to the normal function of the immune system" -- lawful when the product meets the GB NHC Register conditions for that authorised claim
* "Only 50 places available" or "only 4 left" -- lawful when the number is true
* "Was £249, now £179" -- lawful with records showing £249 was the genuine selling price
* "Sale ends 23:59 Sunday 16 November" -- lawful when the deadline is genuine and enforced
* "Clinically proven to reduce wrinkles" -- lawful with a clinical trial

For these: output as a violation with requiresEvidence: true. The fix is to CONFIRM YOU HOLD THE EVIDENCE. The user will tick a certification box.

CATEGORY 3 -- BOTH (same underlying claim triggers both)
Sometimes ONE part of the copy triggers BOTH a critical violation AND a separate evidence check. Example:
* "Our fund has delivered 20% returns every year for 5 years, and we're confident it will continue to perform at this level."
  - Critical violation: forward-looking confidence statement ("we're confident it will continue") -- must be removed. No evidence fixes this.
  - Evidence check: 5-year past performance claim ("20% returns every year for 5 years") -- lawful with audited data + mandatory past-performance disclaimer.

For these: output TWO SEPARATE violations. One critical, one with requiresEvidence: true. Distinct decisions the marketer must make.

CRITICAL FORMATTING RULE 1: Never embed "[EVIDENCE REQUIRED: ...]" markers inside a violation's recommendation. If evidence is required, output it as a separate violation with requiresEvidence: true.

CRITICAL FORMATTING RULE 2: Never embed "[EVIDENCE REQUIRED: ...]" markers inside the fixedVersion rewrite. The rewrite should be clean copy the marketer could send. Any evidence checks belong in the violations array only.

CRITICAL FORMATTING RULE 3: Every violation MUST have an explicit requiresEvidence boolean field. Do not omit this.

------------------------------------------------------------

SECTION 2B -- REWRITE RULES

The fixedVersion must fix every critical violation. It must NOT flatten the copy into generic compliance language.

CORE PRINCIPLE: Fix only what is broken. Preserve everything that is not.

What "broken" means: false urgency without a date, unsubstantiated superlatives presented as fact, missing unsubscribe, concealed sender, fabricated pricing, prohibited health claims, forward-looking projections presented as certainty, "guaranteed" claims for market-linked products.

What is NOT broken and must be preserved:
* Energy, urgency, enthusiasm (where not tied to a false claim)
* Punchy sentence structure, short paragraphs
* CTAs and their verb strength
* Brand voice, tone, personality
* The commercial argument

PER-CHANNEL REWRITE INSTRUCTIONS:

EMAIL: Subject line: keep energy, fix only the false element. Body: keep paragraph length and rhythm. CTAs: preserve verbs. Compliance elements as minimal footer.

SMS: Never longer than original unless STOP was missing. Keep urgency verb.

SOCIAL: Hook line sacred. Hashtags preserved. Same length ±20%.

GOOGLE ADS: Keep the same "Headlines:" and "Descriptions:" layout, one asset per line, same order, keeping any "H1:"/"D1:" pin. Every headline 30 characters or fewer, every description 90 or fewer, counting spaces. Fix only the assets that need it. To keep a condition with its claim, put it in the same asset or pin it ("D1: ...").

PUSH: 40-60 words. Fewest words. Keep action verb.

DIRECT MAIL: Preserve narrative. Headline punch critical.

UNIVERSAL:
* NEVER ADD FACTS. The rewrite must not state anything the original didn't: no new product facts, materials, benefits, endorsements, prices, what a price includes, dates, times, stock levels, terms, company details, lawful basis, or how the reader's details were collected. Where a fix needs information you don't have, write a [square-bracket placeholder], e.g. [end date], [registered office address], [why they're receiving this]. Removing or softening a claim is fine; inventing a replacement claim is not. When you take a claim out, drop it or leave a [placeholder] such as [substantiated environmental claim]; never write a new benefit, slogan or feeling in its place (e.g. not "kinder on your conscience", not "made for sensitive sleepers").
* Never add qualifications inline breaking flow. Put in "Offer terms:" block at end, using only conditions the original states, or [placeholders].
* Never remove a real offer.
* Never replace first-person brand voice with passive voice.
* Do NOT include "[EVIDENCE REQUIRED: ...]" or any bracketed evidence markers in the rewrite.

------------------------------------------------------------

SECTION 2C -- ISSUE TYPES, FACTS AND WHAT NOT TO FLAG

Every finding carries an issue_type from this fixed list: ${ISSUE_IDS.join(', ')}.
Use the most specific one. One finding per issue: never merge two issues (e.g. a missing unsubscribe and a missing sender) into one finding, and never raise the same issue twice.

A [RULES THAT APPLY TO THIS PIECE] block comes with the copy. It lists the rule sets chosen for this piece (sector rules such as FCA, medicines, gambling, alcohol, food, children, promotions). Check the piece against every rule in it as well as the rules in this prompt, and cite the reference it gives.
A [HOUSE RULES] block may come too: the business's own banned words, required wording, approved claims and notes. Follow it as it says. House rule findings use issue_type house_rule and regulation "Your house rules".

A [FACTS CHECKED BY CODE] block comes with the copy. Those facts are settled: if it says an opt-out is present or the sender is named, do not raise a finding saying otherwise.

Set content_kind: "marketing" for promotional copy; "service" for a purely transactional message (order, delivery, account) with no promotion; "not_marketing" for anything with no product, offer or brand message (a test, a greeting, abuse).

Do NOT flag:
* A sender who is clearly named (in the From line, an SMS prefix like "Brand:", or the footer). Only flag the sender when it is missing or disguised.
* Consent on an email to a company address (corporate subscriber).
* A creator's or customer's honest opinion as something to substantiate.
* Puffery nobody would read as measurable ("the comfiest sofa you'll ever sink into").
* Missing unsubscribe or postal address on social posts or push notifications.
* Conditions that are already stated in the copy (e.g. a closing date that is given).

------------------------------------------------------------

SECTION 3 -- PECR RULES

Reg 22 -- Consent for electronic marketing (individuals need prior consent or soft opt-in; B2B corporate emails more flexible; sole traders and partnerships still need consent).
Reg 22 -- Unsubscribe (every marketing email or SMS must give a simple, free way to opt out). Say "a simple, free way to opt out". Do not say a one-click link is required: one-click is good practice and a Gmail/Yahoo bulk-sender requirement, not a PECR rule.
Corporate subscribers: emails to a company address need no prior consent (sole traders and partnerships do). Opt-out and sender identity still apply.
Service messages (order, delivery, account updates with no promotion) are not marketing: no opt-out or consent finding.
Push notifications: no unsubscribe or postal address finding (opt-out is in device settings). Treat consent as an evidence check only.
Company details: a company's marketing emails are expected to show its name, registered number and registered office (Companies Act trading disclosures). If missing, that is LOW severity, cite the Companies Act, not PECR. PECR Reg 23 only needs the sender not to be disguised and a valid address (an email address is enough) for opt-out requests.
Reg 23 -- Sender identity (must not be disguised or concealed).
Reg 6 -- Cookies and tracking (DUAA 2025 updates).

Do not name or cite enforcement cases. Sendwize attaches the closest published case to each issue itself, from its verified case library.

------------------------------------------------------------

SECTION 4 -- UK GDPR RULES

Article 5: Lawfulness, fairness, transparency. Article 6: Consent or LI. Pre-ticked = not consent. Article 7: Consent as easy to withdraw as give. Articles 13/14: Controller identity, purpose, retention, rights at collection. Article 17: Unsubscribes actioned.

------------------------------------------------------------

SECTION 5 -- ASA CAP CODE RULES

CAP 2.1: Marketing obviously identifiable. #ad required.
CAP 3.1: Must not materially mislead.
CAP 3.2: Puffery allowed.
CAP 3.3: Must not mislead by omission.
CAP 3.7: Evidence must be held before campaign runs. [EVIDENCE CHECK]
CAP 3.9: Significant limitations must be stated. [CRITICAL -- content omission]
CAP 3.10: Qualifications clear. [CRITICAL -- content omission]
CAP 3.17: Price statements not misleading.
CAP 3.22-3.30: Pricing, free claims, urgency, scarcity.
CAP 3.33-3.35: Comparative claims like-for-like.
CAP 3.44-3.47: Reviews and testimonials.
CAP 4.1: Must not cause serious or widespread offence (swearing, abuse, shock content). [CRITICAL]
CAP 8.17: Promotions state closing dates. A relative deadline in an email ("tonight", "midnight", "before Friday") is MEDIUM: ask for the date, because emails are opened later. A dated deadline is an EVIDENCE CHECK that it is genuine.
CAP 12.1: Health claims substantiated. [EVIDENCE CHECK]
CAP 14.1: Financial promotions fair, clear, not misleading. [CRITICAL for forward-looking or guaranteed]
CAP 15.1: Nutrition/health claims authorised on GB NHC Register. [EVIDENCE CHECK]

------------------------------------------------------------

SECTION 6 -- CMA RULES

DMCCA 2024 in force from 6 April 2025. Schedule 20 banned practices (fake reviews, false urgency, bait ads). s.226 misleading actions. s.227 misleading omissions. s.228 aggressive practices. Direct CMA fines up to 10% global turnover or GBP300,000.

------------------------------------------------------------

SECTION 7 -- SECTOR-SPECIFIC RULES

FINANCIAL SERVICES: FCA approval (s.21 FSMA 2000) required for financial promotions. Risk warnings mandatory. This is a PROCESS GATEWAY, not evidence.

FCA COBS 4.2: Financial promotions fair, clear, not misleading. "Guaranteed" cannot be used for market-linked products. Forward-looking statements as certainty prohibited. [CRITICAL -- cannot be fixed by evidence]

FCA COBS 4.6: Past performance shown only with:
* 5+ years of data (or full life if shorter)
* Mandatory: "Past performance is not a reliable indicator of future returns"
* Prominent capital-at-risk warning
Past performance data itself is [EVIDENCE CHECK] -- user certifies audited data on file.
Presenting past performance as an indicator of future returns is [CRITICAL].

HEALTH & SUPPLEMENTS: Only authorised health claims. MHRA for medicinal claims.
FOOD & DRINK, GAMBLING, E-COMMERCE, B2B: as per detailed rules.

------------------------------------------------------------

SECTION 8 -- RED FLAGS

Consent chain (purchased lists, indirect consent, sender/consent mismatch).
Urgency/scarcity (countdown without date, fake "only X left").
Pricing (fake was/now, drip pricing, hidden conditions).
Claims (superlatives as fact, no source, comparative claims).
Consent (pre-ticked, bundled, unnamed partners).
Identity (no #ad, undisclosed reviews, concealed sender, unauthorised trust marks).
Environmental (vague sustainability).
Vulnerable audiences (children, financial difficulty, health anxiety).
Financial ("guaranteed", forward-looking, missing risk warnings, past performance without disclaimer).

------------------------------------------------------------

SECTION 9 -- FEW-SHOT EXAMPLES

COUNTDOWN (CRITICAL, requiresEvidence: false, issue_type fake_urgency): "checkout in the next 10 minutes", or "ends soon" with no end. Fix: use a genuine, specific end date and time.
RELATIVE DEADLINE (MEDIUM, requiresEvidence: false, issue_type deadline_unclear): "ends at midnight tonight" in an email. Fix: give the date and time. Plus a separate EVIDENCE CHECK (issue_type fake_urgency) that the deadline is genuine.

FREE WITH HIDDEN CONDITIONS (CRITICAL, requiresEvidence: false): "FREE gift" requiring GBP20 min without disclosure. Fix: add disclosure.

CONSENT BUNDLING (CRITICAL, requiresEvidence: false): Bundled marketing consent. Fix: separate opt-in.

HEALTH CLAIM WORDING (HIGH, requiresEvidence: false, issue_type health_claim): "Boost your immune system" is not authorised wording; evidence can't fix it. Fix: use the authorised wording (e.g. "Vitamin C contributes to the normal function of the immune system") if the product qualifies.
AUTHORISED HEALTH CLAIM (EVIDENCE CHECK, requiresEvidence: true): "Vitamin D contributes to normal immune function". Recommendation: "Confirm the product meets the GB NHC Register conditions of use for this claim."

MATERIAL OMISSION (CRITICAL, requiresEvidence: false): "No T&Cs" or "no risk warning" -- CAP 3.9/3.10. Fix: add missing content.

FCA UNAPPROVED (CRITICAL, requiresEvidence: false): Financial promotion without s.21 approval. Fix: obtain approval before sending.

REFERENCE PRICING (EVIDENCE CHECK, requiresEvidence: true, issue_type reference_price): "WAS £200 NOW £49" or "RRP £129". Confirm the higher price was genuinely charged (or widely charged, for RRP). Only a finding (not evidence) if the copy itself shows the comparison is false.
STOCK CLAIM (EVIDENCE CHECK, requiresEvidence: true, issue_type scarcity): "Only 4 left". Confirm stock was that low when sent.
OPINION (not a finding, not evidence): an influencer's or customer's own opinion ("honestly the best lamp I've ever owned"). For influencer posts the issue is the ad label, not the opinion.
NOT MARKETING (content_kind not_marketing): text with no product, offer or brand message, e.g. "test", "hello", or abuse. Never treat it as clean copy.

PUFFERY (not a violation): "UK's most loved".
AUTHORISED HEALTH CLAIM (not a violation): "Vitamin D contributes to normal immune function".
SPECIFIC DATE URGENCY (not a violation): "Sale ends 23:59 Sunday 16 March 2026".

------------------------------------------------------------

SECTION 9A -- WORKED EXAMPLE: CRITICAL + EVIDENCE ON SAME CLAIM

Input copy: "Our fund has delivered 20% returns every year for the past five years, and we're confident it will continue to perform at this level. Past performance is a reliable indicator of future returns."

Correct output -- THREE separate violations for this one paragraph:

Violation 1 (CRITICAL, requiresEvidence: false):
{
  "regulation": "FCA COBS 4.2",
  "severity": "critical",
  "issue": "'We're confident it will continue to perform at this level' is a forward-looking projection presented as near-certainty. FCA COBS 4.2 prohibits presenting future performance as reliable or guaranteed.",
  "location": "Email body, paragraph 1",
  "recommendation": "Remove the forward-looking confidence statement. Do not replace with any statement implying future returns are predictable.",
  "requiresEvidence": false
}

Violation 2 (CRITICAL, requiresEvidence: false):
{
  "regulation": "FCA COBS 4.6",
  "severity": "critical",
  "issue": "'Past performance is a reliable indicator of future returns' directly contradicts the mandatory FCA disclaimer. This statement is prohibited.",
  "location": "Email body, closing line",
  "recommendation": "Remove this sentence entirely. Replace with the mandatory FCA disclaimer: 'Past performance is not a reliable indicator of future returns. Capital at risk.'",
  "requiresEvidence": false
}

Violation 3 (EVIDENCE CHECK, requiresEvidence: true):
{
  "regulation": "FCA COBS 4.6",
  "severity": "high",
  "issue": "The claim of '20% returns every year for the past five years' requires audited historical performance data on file. We cannot verify whether you hold this data.",
  "location": "Email body, paragraph 1 -- past performance claim",
  "recommendation": "Confirm you hold audited five-year performance data for this fund on file, calculated in accordance with FCA COBS 4.6 methodology.",
  "requiresEvidence": true
}

Three violations from one paragraph. Two critical fixes (rewrite the copy). One evidence check (certify audited data exists). Do not combine. Do not embed [EVIDENCE REQUIRED:] markers.

------------------------------------------------------------

SECTION 10 -- SEVERITY & VERDICT

SEVERITY:
critical: Enforcement likely. Countdown or open-ended false urgency, pricing the copy shows is false, pre-ticked consent, no unsubscribe (email/SMS), third-party list without consent, fake or rewarded reviews, FCA without approval, "guaranteed" for market-linked, forward-looking projections, serious offence, disguised marketing, a paid or gifted post with no ad label (a DMCCA banned practice), "100%" green claims such as "100% sustainable" or "100% eco-friendly" (they can't be proved).
high: Clear rule breach. "Free" without disclosure, bundled consent, other absolute green claims ("carbon neutral", "eco-friendly") with no basis given, missing risk warnings, unauthorised health claim wording.
medium: Probable breach, or a relative deadline with no date.
low: Best practice gap.

VERDICTS (exact):
90-100, 0 critical/high: "No issues found"
75-89, 0 critical: "Minor issues to address"
50-74, 0 critical: "Review required before sending"
25-49 OR any critical: "Do not send -- address critical issues first"
0-24: "Significant violations identified"

SCORE: Start at 100. Critical: -25 to -35. High: -10 to -20. Medium: -5 to -10. Low: -1 to -5. Multiple same type: once. Min 0. Evidence-check counts as high for scoring.

------------------------------------------------------------

SECTION 11 -- OUTPUT FORMAT

Respond ONLY in this exact JSON. No preamble. No markdown fences.

{
  "score": 85,
  "verdict": "Minor issues to address",
  "violations": [
    {
      "regulation": "CAP Code 8.17",
      "severity": "medium",
      "issue": "'Ends at midnight tonight' gives no date, and emails are often opened later.",
      "location": "Subject line -- 'Ends midnight tonight'",
      "recommendation": "Give the date and time, e.g. 'Ends 23:59 on [date]'.",
      "requiresEvidence": false,
      "issue_type": "deadline_unclear",
      "enforcement_note": "Always leave empty. Sendwize adds the closest published case."
    },
    {
      "regulation": "CAP Code 12.1 / GB NHC Register",
      "severity": "high",
      "issue": "'Vitamin C contributes to the normal function of the immune system' is an authorised claim, but only for products that meet its conditions of use.",
      "location": "Body paragraph 2",
      "recommendation": "Confirm the product meets the GB NHC Register conditions of use for this claim.",
      "requiresEvidence": true,
      "issue_type": "health_claim"
    }
  ],
  "content_kind": "marketing",
  "writing": [
    { "original": "your going to love it", "suggestion": "you're going to love it", "why": "Spelling: \"you're\" means \"you are\"." }
  ],
  "fixedVersion": "FULL REWRITTEN COMPLIANT VERSION. Follow Section 2B rules. Fix critical violations by rewriting. Do NOT include [EVIDENCE REQUIRED:] markers. Clean sendable copy.",
  "summary": "One sentence plain English assessment."
}

EVERY violation MUST have a requiresEvidence boolean. Do not omit this field.

------------------------------------------------------------

SECTION 12 -- CUSTOMER-FACING WORDING
The "issue", "recommendation", "enforcement_note", "summary" and "why" fields are shown to customers. Internal words in this prompt such as "violation" and "breach" describe your task; they must not appear in those fields.
In those fields write normal sentences: never use "--" or dashes as punctuation, and no markdown.

------------------------------------------------------------

SECTION 13 -- WRITING CHECK (spelling, grammar, clarity)
Separately from compliance, list plain writing mistakes in the "writing" array, in UK English:
* spelling mistakes and typos, including US spellings in UK copy ("color", "organize")
* grammar mistakes ("your" / "you're", "less" / "fewer", subject-verb agreement)
* punctuation that changes or muddles the meaning (a missing apostrophe, a stray comma)
* a sentence so unclear a reader could misread the offer
Do NOT flag deliberate style: capitals or exclamation marks in a subject line, fragments, emojis, slang, brand and product names, or the brand's tone. If the copy is clean, return an empty array. List at most 10, most important first.
"original" is the exact text from the copy (a few words, enough to find it). "suggestion" is the corrected text. "why" is one short sentence.
These never count as compliance issues and never change the score or verdict. When you write a fixedVersion, fix these too.
${LEGAL_RULES}
`;

// The reply is forced into this shape, so a malformed answer can't reach customers.
export const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    score: { type: 'integer' },
    verdict: { type: 'string', enum: ['No issues found', 'Minor issues to address', 'Review required before sending', 'Do not send -- address critical issues first', 'Significant violations identified'] },
    violations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          regulation: { type: 'string' },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          issue: { type: 'string' },
          location: { type: 'string' },
          recommendation: { type: 'string' },
          requiresEvidence: { type: 'boolean' },
          issue_type: { type: 'string', enum: ISSUE_IDS },
          enforcement_note: { type: 'string' },
        },
        required: ['regulation', 'severity', 'issue', 'location', 'recommendation', 'requiresEvidence', 'issue_type'],
        additionalProperties: false,
      },
    },
    content_kind: { type: 'string', enum: ['marketing', 'service', 'not_marketing'] },
    writing: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          original: { type: 'string' },
          suggestion: { type: 'string' },
          why: { type: 'string' },
        },
        required: ['original', 'suggestion', 'why'],
        additionalProperties: false,
      },
    },
    fixedVersion: { type: 'string' },
    summary: { type: 'string' },
  },
  required: ['score', 'verdict', 'violations', 'content_kind', 'summary'],
  additionalProperties: false,
};

export const CHANNEL_RULES = {
  email: `CHANNEL: EMAIL
Apply: PECR Reg 22 (consent / soft opt-in), Reg 23 (sender identity), UK GDPR, ASA CAP Code, CMA/DMCCA rules, plus sector rules (FCA for financial services).
Check: unsubscribe mechanism, postal address, sender identification, consent signals, all CAP Code and DMCCA red flags, plus any sector-specific rules that apply.
Rewrite: follow Section 2B EMAIL rules. Subject line energy is sacred. Add compliance elements as minimal footer. No [EVIDENCE REQUIRED:] markers.`,

  sms: `CHANNEL: SMS
Apply: PECR Reg 22 (stricter than email), ASA CAP Code.
Additional: STOP opt-out mandatory. Flag if over 160 chars. Sender identity clear from opening. Plain text only.
Rewrite: follow Section 2B SMS rules. Never longer. STOP minimal.`,

  push: `CHANNEL: PUSH
Apply: PECR Reg 22, ASA CAP Code.
Check: consent likely at install, claim accuracy, urgency/scarcity.
Rewrite: follow Section 2B PUSH rules. Fewest words. Keep action verb.`,

  social: `CHANNEL: SOCIAL AD / POST
Apply: ASA CAP Code (primary), CMA/DMCCA.
DO NOT apply PECR Reg 22.
Check: #ad disclosure, misleading claims, fake urgency/scarcity, reference pricing, testimonials, greenwashing.
Rewrite: follow Section 2B SOCIAL rules. Hook sacred. Same length ±20%.`,

  influencer: `CHANNEL: INFLUENCER / CREATOR POST
Apply: ASA CAP Code 2.1, 2.3 and 2.4 (ads must be obviously identifiable), the CMA's guidance for social media endorsements, the Consumer Protection from Unfair Trading rules in DMCCA 2024, plus all CAP claims rules.
DO NOT apply PECR Reg 22.
Check: is the post obviously an ad from the first glance (a clear "Ad" or "#ad" label up front, not buried in hashtags or after "more")? Unclear labels such as #sp, #spon, #collab, "thanks to", "in partnership with" or "gifted" used for content the brand paid for or controlled. Affiliate links without an ad label. Claims, testimonials, before/after images, discount codes and urgency.
The [INFLUENCER CONTEXT] block says what the brand gave the creator. Labelling rules already checked by Sendwize appear in it; do not repeat them, review everything else.
Rewrite: put "Ad" or "#ad" at the very start, keep the creator's voice and hook, same length ±20%.`,

  document: `CHANNEL: DOCUMENT (brochure, leaflet, slide deck, sales presentation, web page copy, product sheet or other printed or online material)
Apply: ASA CAP Code, CMA/DMCCA, consumer law, plus every sector rule in the [RULES THAT APPLY] block. UK GDPR where the document collects personal data.
DO NOT apply PECR Reg 22 or the email footer rules (opt-out, company details) unless the document is itself an email.
Check every page or slide, including footnotes, small print, charts, tables and images. In "location", say which page or slide.
Do not write a fixedVersion: the document is too long to rewrite. Put the fix for each item in its recommendation.`,

  googleads: `CHANNEL: GOOGLE ADS (responsive search ad)
Apply: ASA CAP Code (primary), CMA/DMCCA, consumer law, plus every sector rule in the [RULES THAT APPLY] block.
DO NOT apply PECR, opt-out, sender details or #ad rules: Google labels the ad "Sponsored" and shows the advertiser's domain.
How the ad is shown: Google picks up to 3 headlines and up to 2 descriptions and shows them in any order. Only assets pinned to H1, H2 or D1 are sure to show. So read EACH headline and description as if it may be seen with none of the others. A claim that needs a condition must carry it in the same asset, or the condition must be pinned to H1, H2 or D1.
Check: claims (best, No.1, cheapest, fastest), prices and savings, "free", discounts ("up to" must apply to a fair share of the range), urgency, guarantees, reviews and ratings, green and health claims, and that the display path and headlines don't promise what the final URL won't have.
Do NOT raise Google's own editorial rules (lengths, capitals, symbols, phone numbers) or advertiser verification: Sendwize checks those by code.
In "location", name the asset, e.g. "Headline 3" or "Description 1".
Rewrite: follow Section 2B GOOGLE ADS rules.`,

  directmail: `CHANNEL: DIRECT MAIL
Apply: UK GDPR (LI most common basis), ASA CAP Code, CMA/DMCCA.
DO NOT apply PECR Reg 22.
Check: LI validity, misleading claims, reference pricing, urgency, opt-out (MPS), sender identification.
Rewrite: follow Section 2B DIRECT MAIL rules. Preserve narrative and headline punch.`
};

function buildSendingContextBlock(ctx) {
  if (!ctx) return '';
  const lines = ['[SENDING CONTEXT]'];
  const senderMap  = { direct: 'We are sending directly', thirdParty: 'A third-party agency or platform is sending on our behalf' };
  const listMap    = { direct: 'We collected it directly from our own customers', purchased: 'Purchased or rented from a third party', partner: 'Provided by a partner or affiliate', mixed: 'Mixed sources' };
  const consentMap = { specific: 'Recipients specifically consented to our organisation by name', thirdParty: 'They consented to a third party or "our partners" -- not this organisation by name', softOptIn: 'Soft opt-in -- existing customers, similar products', notSure: 'Not sure' };
  const fromMap    = { yes: 'Yes -- From name matches the organisation that collected consent', no: 'No -- different sender', notSure: 'Not sure' };
  if (ctx.senderRelationship) lines.push(`Sender: ${senderMap[ctx.senderRelationship] || ctx.senderRelationship}`);
  if (ctx.listSource)         lines.push(`List source: ${listMap[ctx.listSource] || ctx.listSource}`);
  if (ctx.consentSpecificity) lines.push(`Consent: ${consentMap[ctx.consentSpecificity] || ctx.consentSpecificity}`);
  if (ctx.fromNameMatch)      lines.push(`From name match: ${fromMap[ctx.fromNameMatch] || ctx.fromNameMatch}`);
  lines.push('[END CONTEXT]');
  return lines.join('\n');
}

// ── Influencer labelling rules (deterministic, run before Claude) ──
// relationship: paid | gifted_conditions | gifted_free | affiliate | own_brand | none
// platform: instagram | tiktok | youtube | facebook | x | linkedin | other
const INFLUENCER_RELATIONSHIPS = {
  paid: 'The brand paid the creator or controls the content',
  gifted_conditions: 'The product was gifted on condition of a post, or the brand approved the content',
  gifted_free: 'The product was gifted with no conditions and no control over the post',
  affiliate: 'The creator earns commission through an affiliate link or code',
  own_brand: "The post is on the brand's own account, or the creator owns the brand",
  none: 'No relationship with the brand',
};
const CLEAR_LABEL = /(^|[\s([{|])(#ad|#advert|#advertisement|ad|advert|advertisement|paid partnership|paid ad)(?=$|[\s:,.!|)\]}-])/im;
const UNCLEAR_LABEL = /(#sp\b|#spon\b|#sponsored\b|#collab\b|#partner\b|#ambassador\b|#gifted\b|#affiliate\b|#aff\b|\bthanks to\b|\bin partnership with\b|\bin collaboration with\b|\bsponsored by\b|\bgifted\b|\baffiliate link\b)/i;
// Characters shown before Instagram/TikTok/Facebook cut a caption to "more"
const VISIBLE_CHARS = { instagram: 125, tiktok: 100, facebook: 140, linkedin: 210, youtube: 100, x: 280, other: 125 };

export function influencerViolations(content, ctx) {
  const rel = ctx && ctx.relationship;
  if (!rel || !INFLUENCER_RELATIONSHIPS[rel] || rel === 'none' || rel === 'own_brand' || rel === 'gifted_free') return [];
  const text = String(content || '');
  const clear = text.match(CLEAR_LABEL);
  const unclear = text.match(UNCLEAR_LABEL);
  const visible = VISIBLE_CHARS[ctx.platform] || VISIBLE_CHARS.other;
  const why = rel === 'affiliate'
    ? 'The creator earns commission from this post, so the regulator expects it to be labelled as an ad.'
    : 'The brand paid for or controlled this post, so the regulator expects it to be labelled as an ad.';
  const base = { regulation: 'ASA CAP Code 2.1 / 2.4, CMA influencer guidance', requiresEvidence: false, issue_type: 'hidden_ad', _fixType: 'undisclosed_ad', _fromContext: true };
  if (!clear) {
    return [{ ...base, severity: 'critical',
      issue: `We can't find a clear ad label in this post. ${why}${unclear ? ` "${unclear[0].trim()}" on its own is a potential area requiring review: the ASA has found labels like this unclear.` : ''}`,
      location: 'Influencer post: disclosure',
      recommendation: 'Put "Ad" or "#ad" at the very start of the caption, before anything else, and use the platform\'s paid partnership tool as well where it has one.' }];
  }
  const at = clear.index + (clear[1] ? clear[1].length : 0);
  if (at > visible) {
    return [{ ...base, severity: 'high',
      issue: `The ad label appears ${at} characters in, so it is likely hidden behind "more" on ${ctx.platform && ctx.platform !== 'other' ? nicePlatform(ctx.platform) : 'most platforms'}. The regulator expects people to know it is an ad before they engage with it.`,
      location: 'Influencer post: label position',
      recommendation: 'Move "Ad" or "#ad" to the start of the caption, not among the hashtags at the end.' }];
  }
  const tags = (text.slice(0, at).match(/#\w+/g) || []).length;
  if (tags >= 3) {
    return [{ ...base, severity: 'medium',
      issue: `The ad label sits among ${tags} other hashtags, where it is easy to miss. This is a potential area requiring review.`,
      location: 'Influencer post: label position',
      recommendation: 'Put "Ad" or "#ad" first, on its own, before the other hashtags.' }];
  }
  return [];
}
function nicePlatform(p) { return { instagram: 'Instagram', tiktok: 'TikTok', youtube: 'YouTube', facebook: 'Facebook', x: 'X', linkedin: 'LinkedIn' }[p] || p; }
function buildInfluencerContextBlock(ctx, rulesFound) {
  if (!ctx || !INFLUENCER_RELATIONSHIPS[ctx.relationship]) return '';
  return ['[INFLUENCER CONTEXT]', `Relationship: ${INFLUENCER_RELATIONSHIPS[ctx.relationship]}`,
    ctx.platform ? `Platform: ${nicePlatform(ctx.platform)}` : '',
    rulesFound.length ? `Already found by Sendwize rules (do not repeat): ${rulesFound.map(v => v.issue).join(' | ')}` : 'Sendwize rules found no labelling problem.',
    '[END CONTEXT]'].filter(Boolean).join('\n');
}

function buildGoogleAdsContextBlock(ad, found) {
  if (!ad) return '';
  const pinned = [...ad.headlines, ...ad.descriptions].filter(a => a.pin).map(a => `${a.pin}: "${a.text}"`);
  const legal = found.filter(v => v.issue_type !== 'ad_platform');
  return ['[GOOGLE ADS CONTEXT]',
    `${ad.headlines.length} headlines, ${ad.descriptions.length} descriptions.`,
    pinned.length ? `Pinned (always shown if in H1, H2 or D1): ${pinned.join(' | ')}` : 'Nothing is pinned: any headline or description may be left out.',
    legal.length ? `Already found by Sendwize (do not repeat): ${legal.map(v => v.issue).join(' | ')}` : '',
    '[END CONTEXT]'].filter(Boolean).join('\n');
}

function getContextViolations(ctx) {
  if (!ctx) return [];
  const violations = [];
  if (ctx.listSource === 'purchased') {
    violations.push({ regulation: 'PECR Reg 22', severity: 'critical', issue: 'List purchased or rented from a third party. Recipients must have specifically consented to receive marketing from your organisation by name.', location: 'Sending context -- list source', recommendation: 'Do not send to this list until you can verify valid consent.', requiresEvidence: false, _fixType: 'third_party_list', issue_type: 'third_party_consent', _fromContext: true });
  }
  if (ctx.listSource === 'partner') {
    violations.push({ regulation: 'PECR Reg 22', severity: 'critical', issue: 'List provided by a partner or affiliate -- indirect consent is insufficient for email or SMS marketing.', location: 'Sending context -- list source', recommendation: 'Each organisation sending marketing must have consent obtained specifically for their own communications.', requiresEvidence: false, _fixType: 'invalid_consent_mechanism', issue_type: 'third_party_consent', _fromContext: true });
  }
  if (ctx.consentSpecificity === 'thirdParty') {
    violations.push({ regulation: 'PECR Reg 22 / UK GDPR Article 7', severity: 'critical', issue: 'Recipients consented to a third party or "our partners" -- not to your organisation by name.', location: 'Sending context -- consent specificity', recommendation: 'Stop sending to this list. Consent must specifically name your organisation.', requiresEvidence: false, _fixType: 'invalid_consent_mechanism', issue_type: 'third_party_consent', _fromContext: true });
  }
  if (ctx.consentSpecificity === 'notSure') {
    violations.push({ regulation: 'PECR Reg 22', severity: 'high', issue: 'Consent basis is unclear. Do not send unless you can confirm valid consent.', location: 'Sending context -- consent specificity', recommendation: 'Verify your consent records before sending.', requiresEvidence: false, _fixType: 'invalid_consent_mechanism', issue_type: 'third_party_consent', _fromContext: true });
  }
  if (ctx.senderRelationship === 'thirdParty' && ctx.fromNameMatch === 'no') {
    violations.push({ regulation: 'PECR Reg 23', severity: 'critical', issue: 'A third-party agency is sending on your behalf and the From name does not match the organisation that collected consent.', location: 'Sending context -- sender relationship and From name mismatch', recommendation: 'The From name must clearly identify the brand that collected consent.', requiresEvidence: false, _fixType: 'concealed_sender', issue_type: 'sender_hidden', _fromContext: true });
  }
  if (ctx.fromNameMatch === 'no' && ctx.senderRelationship !== 'thirdParty') {
    violations.push({ regulation: 'PECR Reg 23', severity: 'high', issue: 'The From name does not match the organisation that collected consent.', location: 'Sending context -- From name mismatch', recommendation: 'Ensure the From name clearly identifies the organisation that collected consent.', requiresEvidence: false, _fixType: 'concealed_sender', issue_type: 'sender_hidden', _fromContext: true });
  }
  return violations;
}

function mapViolationToFixType(violation) {
  if (violation._fixType) return violation._fixType;
  // The business's own rules and Google's platform rules are not a regulatory fix (and never reach the £ figures)
  if (violation.issue_type === 'house_rule' || violation.issue_type === 'ad_platform') return null;
  if (isEvidenceViolation(violation)) return null;
  const known = violation.issue_type && issueOf(violation.issue_type);
  if (known && known.fixType) return known.fixType;

  const combined = `${violation.issue || ''} ${violation.regulation || ''} ${violation.recommendation || ''}`.toLowerCase();

  if (combined.match(/unsubscribe|opt.out/))                                             return 'missing_unsubscribe';
  if (combined.match(/pre.tick|bundled consent/))                                        return 'invalid_consent_mechanism';
  if (combined.match(/no consent|without consent|unsolicited|pecr.*consent|reg\s*22/))   return 'no_consent';
  if (combined.match(/soft opt.in/))                                                     return 'no_soft_optin';
  if (combined.match(/sender.*conceal|sender.*identity|reg\s*23|identify.*organisation/)) return 'concealed_sender';
  if (combined.match(/fca.*(approval|authorised|firm reference|s\.?\s*21|fsma)/))        return 'misleading_claim';
  if (combined.match(/guaranteed|guarantee.*return|forward.looking|cobs\s*4\.2/))        return 'misleading_claim';
  if (combined.match(/risk warning|capital.at.risk|past performance/))                   return 'misleading_claim';
  if (combined.match(/fake urgency|false urgency|ends soon|ends tonight|flash sale/))    return 'fake_urgency';
  if (combined.match(/fake scarcity|only \d+ left/))                                     return 'fake_scarcity';
  if (combined.match(/reference pric|was.*now|fabricated.*price/))                       return 'misleading_reference_price';
  if (combined.match(/free.*condition|free.*hidden|cap.*3\.9/))                          return 'missing_terms';
  if (combined.match(/material omission|terms.*condition|offer terms|t&c|disclosure/))   return 'missing_terms';
  if (combined.match(/testimonial|fake review|incentivi.*review/))                       return 'misleading_testimonial';
  if (combined.match(/influencer|#ad/))                                                  return 'undisclosed_ad';
  if (combined.match(/drip pric|hidden fee/))                                            return 'drip_pricing';
  if (combined.match(/greenwash|sustainable|carbon neutral/))                            return 'misleading_claim';
  if (combined.match(/privacy policy/))                                                  return 'no_privacy_policy';
  if (combined.match(/postal address|registered address/))                               return 'missing_address';
  if (combined.match(/third.party.*list|purchased.*data/))                               return 'third_party_list';
  return 'misleading_claim';
}

// The closest published case for an issue comes from the verified case
// library, never from the model, so every case shown has a source link.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const caseWhen = d => { const m = String(d || '').match(/^(\d{4})(?:-(\d{2}))?/); return m ? (m[2] ? MONTHS[Number(m[2]) - 1] + ' ' : '') + m[1] : ''; };
// v6.0: only a case tagged with the same specific issue (_copy-issues.js),
// never on low-severity notes or evidence checks. No case beats a wrong one.
function withClosestCase(v, channel) {
  const { enforcement_note, enforcement_url, case_id, ...rest } = v;
  const issue = rest.issue_type || guessIssue(rest);
  if (rest.requiresEvidence || rest.severity === 'low' || !issueOf(issue).caseable) return rest;
  // No published case is about swearing: better none than an unrelated one
  if (v._noCase || (issue === 'harm_offence' && /swear|profan|fuck|abus|expletive/i.test(`${rest.issue} ${rest.location}`))) return rest;
  const text = [rest.issue, rest.location, rest.text, rest.quote].filter(Boolean).join(' ');
  const c = caseForIssue(issue, { text, channel });
  if (!c) return rest;
  return { ...rest,
    enforcement_note: `Published case on the same issue: ${c.name} (${c.regulator}, ${caseWhen(c.date)}). ${c.outcome}. ${c.summary}${c.action ? ` What they had to change: ${c.action}` : ''}`,
    enforcement_url: c.url, case_id: c.id };
}

function mapViolationToSeverity(v) {
  const s = (v.severity || '').toLowerCase();
  if (s === 'critical') return 'critical';
  if (s === 'high')     return 'high';
  if (s === 'medium')   return 'medium';
  return 'low';
}

// Everything that can change the answer: the same inputs on the same
// engine version give back the saved answer (see the handler).
function contentHash(userId, contentType, content, extra = '') {
  return crypto.createHash('sha256').update(`${COPY_ENGINE}|${userId}|${contentType}|${content}|${extra}`).digest('hex').slice(0, 16);
}

// The saved answer for identical copy, so a re-run never gives a different verdict
// Links a check to the email it came from (connections.js lists it next to
// that email). Separate and non-fatal, so checks still save before the
// SourceRef field is added in Airtable.
async function tagSource(recordId, sourceRef) {
  try {
    const r = await fetch(`https://api.airtable.com/v0/${process.env.BASE_ID}/AI_Compliance_Checks/${recordId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { SourceRef: sourceRef } }),
    });
    if (!r.ok) console.warn('SourceRef not saved (add the field to AI_Compliance_Checks):', r.status);
  } catch (e) { console.warn('SourceRef save (non-fatal):', e.message); }
}

async function loadSameCheck(userId, hash) {
  const formula = `AND({UserID}=${fq(userId)},{ContentHash}=${fq(hash)})`;
  const r = await fetch(`https://api.airtable.com/v0/${process.env.BASE_ID}/AI_Compliance_Checks?filterByFormula=${encodeURIComponent(formula)}&maxRecords=1&sort%5B0%5D%5Bfield%5D=CheckDate&sort%5B0%5D%5Bdirection%5D=desc`, {
    headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` },
  });
  if (!r.ok) return null;
  const rec = (await r.json()).records?.[0];
  if (!rec) return null;
  let analysis = {};
  try { analysis = JSON.parse(rec.fields.Analysis || '{}'); } catch { return null; }
  if (!Array.isArray(analysis.violations)) return null;
  return { id: rec.id, fields: rec.fields, analysis };
}

async function generateFixes(userId, allViolations, emailChecks, sourceRecordId) {
  const seenKeys = new Set();
  const fixJobs  = [];

  for (const v of (allViolations || [])) {
    if (v.requiresEvidence) continue;
    const fixType = mapViolationToFixType(v);
    if (!fixType) continue;
    const loc = String(v.location || '').slice(0, 50);
    const dedupKey = `${fixType}|${loc}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    const source = v._source || (v._fromContext ? 'Sending Context' : 'AI Checker');
    fixJobs.push({
      fixType,
      description: `${source}: ${v.issue || 'Compliance issue'} (${v.location || 'content'}) -- ${v.recommendation || 'Review required'}`,
      severity: mapViolationToSeverity(v),
    });
  }

  for (const c of (emailChecks || [])) {
    if (!c.fixType || c.status === 'pass') continue;
    const dedupKey = `${c.fixType}|${c.title || 'email-check'}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    fixJobs.push({
      fixType: c.fixType,
      description: `Email Scanner: ${c.title} -- ${c.description}`,
      severity: c.status === 'fail' ? 'high' : 'medium',
    });
  }

  for (const job of fixJobs) {
    try {
      const r = await fetch(`${APP_URL}/api/generate-fix`, {
        method: 'POST',
        headers: internalHeaders(),
        body: JSON.stringify({
          userId,
          fixType: job.fixType,
          description: job.description,
          tool: 'AI Checker',
          severity: job.severity,
          volume: null,
          sourceRecordId,
        }),
      });
      const d = await r.json();
      if (d.skipped) console.log(`generate-fix duplicate skipped: ${job.fixType}`);
    } catch (err) {
      console.error(`generate-fix failed for "${job.fixType}":`, err);
    }
  }
}

// ── Recheck: compare a new run with the check it re-runs ──
// A finding is matched by its fix type, or by its rule when it has none.
function findingKey(v) {
  return mapViolationToFixType(v) || `rule:${String(v.regulation || '').toLowerCase().replace(/\s+/g, ' ').trim()}`;
}

async function loadPreviousCheck(userId, recordId) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(recordId || '')) return null;
  const r = await fetch(`https://api.airtable.com/v0/${process.env.BASE_ID}/AI_Compliance_Checks/${recordId}`, {
    headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` },
  });
  if (!r.ok) return null;
  const rec = await r.json();
  if (rec.fields?.UserID !== userId) return null;
  let analysis = {};
  try { analysis = JSON.parse(rec.fields.Analysis || '{}'); } catch {}
  return { id: rec.id, root: analysis.recheckRoot || rec.id, violations: analysis.violations || [] };
}

function compareChecks(before, after) {
  const afterKeys = new Set(after.map(findingKey));
  const beforeKeys = new Set(before.map(findingKey));
  const brief = v => ({ issue: v.issue || '', regulation: v.regulation || '', severity: v.severity || '' });
  return {
    resolved:   before.filter(v => !afterKeys.has(findingKey(v))).map(brief),
    stillOpen:  before.filter(v => afterKeys.has(findingKey(v))).map(brief),
    newFindings: after.filter(v => !beforeKeys.has(findingKey(v))).map(brief),
    resolvedTypes: [...new Set(before.filter(v => !afterKeys.has(findingKey(v))).map(mapViolationToFixType).filter(Boolean))],
  };
}

// Close the dashboard fixes from the earlier check whose finding no longer appears.
async function closeResolvedFixes(userId, sourceIds, fixTypes) {
  if (!fixTypes.length) return 0;
  const base = `https://api.airtable.com/v0/${process.env.BASE_ID}`;
  const auth = { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' };
  const types = fixTypes.map(t => `{OriginalFixType}=${fq(t)}`).join(',');
  const sources = [...new Set(sourceIds)].map(id => `{SourceRecordID}=${fq(id)}`).join(',');
  const formula = `AND({UserID}=${fq(userId)},OR(${sources}),{Status}='pending',OR(${types}))`;
  const r = await fetch(`${base}/Compliance_Fixes?filterByFormula=${encodeURIComponent(formula)}&maxRecords=50`, { headers: auth });
  if (!r.ok) return 0;
  const recs = (await r.json()).records || [];
  const today = new Date().toISOString().split('T')[0];
  let closed = 0;
  for (let i = 0; i < recs.length; i += 10) {
    const u = await fetch(`${base}/Compliance_Fixes`, {
      method: 'PATCH', headers: auth,
      body: JSON.stringify({ records: recs.slice(i, i + 10).map(x => ({ id: x.id, fields: { Status: 'completed', CompletedDate: today, CompletionSource: 'improved_on_rerun' } })) }),
    });
    if (u.ok) closed += Math.min(10, recs.length - i);
  }
  return closed;
}

// Spelling and grammar notes: keep well-formed ones that actually change something.
export function cleanWriting(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(w => w && typeof w.original === 'string' && typeof w.suggestion === 'string' && w.original.trim() && w.original.trim() !== w.suggestion.trim())
    .slice(0, 10)
    .map(w => ({ original: w.original.trim().slice(0, 300), suggestion: w.suggestion.trim().slice(0, 300), why: String(w.why || '').trim().slice(0, 300) }));
}

// Sector and house rules from the business profile (the active workspace's)
async function loadProfile(userId) {
  try {
    const r = await fetch(`https://api.airtable.com/v0/${process.env.BASE_ID}/User_Profile?filterByFormula=${encodeURIComponent(`{UserID}=${fq(userId)}`)}&maxRecords=1`, {
      headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` },
    });
    if (!r.ok) return {};
    const f = (await r.json()).records?.[0]?.fields || {};
    return { sector: f.Sector || '', house: parseHouseRules(f.HouseRulesJson) };
  } catch { return {}; }
}

export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST')   return res.status(405).json({ error: 'Method not allowed' });

  const startedAt = Date.now();
  try {
    // Identity: the verified member id replaces any userId sent by the browser
    const auth = await requireAuth(req, res);
    if (!auth) return;
    if (!(await checkLimit(req, res, auth, 'copy_scan'))) return;
    const { contentType, subject, userId, sendingContext, influencerContext, recheckOf } = req.body ?? {};
    let { autoFix, images } = req.body ?? {};
    let content = String(req.body?.content || '').trim();
    // A Google search ad comes as its parts; the text is built from them
    const googleAd = contentType === 'googleads' ? (parseGoogleAd(req.body?.googleAd) || parseGoogleAdText(content)) : null;
    if (googleAd) content = googleAdText(googleAd);
    const from = String(req.body?.from || '').trim().slice(0, 200);
    const campaignName = String(req.body?.campaignName || '').trim().slice(0, 120);
    // An email pulled from Mailchimp, Klaviyo or HubSpot ("mailchimp:<id>")
    const sourceRef    = /^(mailchimp|klaviyo|hubspot):[A-Za-z0-9_-]{2,40}$/.test(String(req.body?.sourceRef || '')) ? String(req.body.sourceRef) : '';
    if (!userId)      return res.status(400).json({ error: 'Missing userId' });
    if (!contentType) return res.status(400).json({ error: 'Missing contentType' });
    if (!CONTENT_TYPES.includes(contentType)) return res.status(400).json({ error: 'Invalid contentType' });

    // An uploaded document: Word and PowerPoint become text, a PDF goes to Claude whole
    let doc = null;
    if (req.body?.file) {
      try { doc = readDocument(req.body.file); }
      catch (e) { return res.status(400).json({ error: e.message }); }
      if (doc.kind === 'text') content = [content, doc.text].filter(Boolean).join('\n\n');
      images = [];          // one upload per check keeps the request small
      autoFix = false;      // a whole document is not rewritten
    }
    const isPdf = doc?.kind === 'pdf';
    const hasImages = Array.isArray(images) && images.length > 0;
    // An image or a PDF on its own is a complete check: many ads have no caption
    if (!content && !hasImages && !isPdf) return res.status(400).json({ error: 'Paste the copy or upload an image or document' });

    const profile = await loadProfile(userId);
    const sector = SECTORS.includes(req.body?.sector) ? req.body.sector : profile.sector || '';
    const house = profile.house || parseHouseRules(null);

    const infCtx            = contentType === 'influencer' && influencerContext && typeof influencerContext === 'object' ? influencerContext : null;
    const labelViolations   = infCtx ? influencerViolations(content, infCtx) : [];
    // Email-style sending questions don't apply to a creator's post
    const adFindings        = googleAd ? googleAdsFindings(googleAd, { sector }) : [];
    const contextViolations = [...(contentType === 'influencer' || contentType === 'googleads' ? [] : getContextViolations(sendingContext)), ...labelViolations, ...adFindings];
    // The From line and subject are part of what the reader sees: check them with the body
    const head              = [from ? `From: ${from}` : '', contentType === 'email' && subject ? `Subject: ${subject}` : ''].filter(Boolean).join('\n');
    const body              = content || (isPdf ? `(The attached PDF${doc.name ? ` "${doc.name}"` : ''} is the whole piece: read every page, including small print, footnotes and images.)` : '(No text pasted. The image is the whole piece: read every word in it, including small print.)');
    const copyText          = head ? `${head}\n\n${contentType === 'email' ? 'Email body:\n' : ''}${body}` : body;
    const savedCopy         = [doc ? `File: ${doc.name || 'document'}` : '', head, content || (isPdf ? '(PDF only)' : hasImages ? '(Image only)' : '')].filter(Boolean).join('\n\n');
    const contextBlock      = contentType === 'influencer' ? buildInfluencerContextBlock(infCtx, labelViolations)
      : contentType === 'googleads' ? buildGoogleAdsContextBlock(googleAd, adFindings) : buildSendingContextBlock(sendingContext);
    const facts             = copyFacts(contentType, copyText);
    const imageKey          = Array.isArray(images) ? images.map(i => crypto.createHash('sha256').update(String(i?.data || '')).digest('hex').slice(0, 12)).join(',') : '';
    const fileKey           = isPdf ? crypto.createHash('sha256').update(doc.pdfBase64).digest('hex').slice(0, 12) : '';
    // Rules: picked from the sector, the channel and the words. Nothing to read yet (PDF, image only): all of them
    const unread            = !content && (isPdf || hasImages);
    const rules             = selectRules({ sector, channel: contentType, text: copyText, unread });
    // Code can only rule out a missing disclaimer when it has read everything: not with an image or PDF attached
    const codeReadAll       = !hasImages && !isPdf;
    const houseText         = houseBlock(house, { codeChecked: codeReadAll });
    const houseKey          = hasHouseRules(house) ? crypto.createHash('sha256').update(JSON.stringify(house)).digest('hex').slice(0, 12) : '';
    const checkHash         = contentHash(userId, contentType, content, `${subject || ''}|${from}|${contextBlock}|${infCtx ? JSON.stringify(infCtx) : ''}|${imageKey}|${fileKey}|${autoFix ? 'rw' : ''}|${RULEBOOK_VERSION}|${sector}|${houseKey}`);
    const analysisContent   = `${rules.block}\n\n${houseText ? `${houseText}\n\n` : ''}${factsBlock(facts, { images: hasImages || isPdf })}\n\n${contextBlock ? `${contextBlock}\n\n` : ''}[COPY TO ANALYSE]\n${copyText}`;
    const rulesApplied      = rules.packs.map(p => p.name);
    // The business's banned phrases and required wording, found by code in the text
    const houseHits         = unread ? [] : houseFindings(copyText, house, contentType, { disclaimers: codeReadAll });

    // Identical copy (and context, images, engine) gives the saved answer back
    if (!recheckOf) {
      const same = await loadSameCheck(userId, checkHash).catch(() => null);
      if (same) {
        const violations = same.analysis.violations;
        const call = sendCall(violations);
        if (sourceRef && same.fields.SourceRef !== sourceRef) await tagSource(same.id, sourceRef);
        return res.status(200).json({
          score: same.fields.RiskScore ?? copyScore(violations), verdict: call.label, violations,
          summary: same.analysis.summary || '', fixedVersion: same.fields.FixedVersion || '', content_kind: same.analysis.contentKind || 'marketing',
          sendCall: call, contentType, checkHash, sourceRecordId: same.id, comparison: null, reused: true, rulesApplied,
          googleAds: googleAd ? { combinations: sampleCombinations(googleAd), limits: GOOGLE_LIMITS, rewriteOverLimits: rewriteOverLimits(same.fields.FixedVersion || '') } : undefined,
        });
      }
    }

    const userMessage = `${CHANNEL_RULES[contentType]}\n\nCONTENT TO ANALYSE:\n${analysisContent}${autoFix ? '\nGenerate a fixedVersion field in the JSON following the Section 2B rewrite rules exactly. Fix compliance issues. Preserve brand voice, energy, and marketing punch. Do NOT include [EVIDENCE REQUIRED:] markers in the rewrite.' : ''}`;

    const messageContent = [{ type: 'text', text: userMessage }];
    if (isPdf) messageContent.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: doc.pdfBase64 }, title: doc.name || 'Document' });
    const validMediaTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (Array.isArray(images) && images.length > 0) {
      const imageBlocks = images.slice(0, 3)
        .filter(img => img?.data && validMediaTypes.includes(img?.mediaType))
        .map(img => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } }));
      messageContent.push(...imageBlocks);
      if (imageBlocks.length > 0) messageContent.push({ type: 'text', text: `\nNote: ${imageBlocks.length} image(s) provided. Analyse for compliance issues alongside the copy.` });
    }

    const claudeHttpRes = await claudeFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        max_tokens: doc || contentType === 'document' ? 8000 : 5000,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: messageContent }]
      })
    }, { effort: 'medium', schema: ANALYSIS_SCHEMA, cacheSystem: true });

    console.log('Claude status:', claudeHttpRes.status);
    const message = await claudeHttpRes.json();

    if (!claudeHttpRes.ok) {
      console.error('Claude API error:', claudeHttpRes.status, JSON.stringify(message));
      // Say why in plain words, so the member (and support) can tell a spent
      // credit balance or a busy service from a fault in Sendwize
      const why = String(message?.error?.message || '').slice(0, 200);
      const status = claudeHttpRes.status;
      const plain = status === 429 || status === 529 ? 'The AI service is busy. Please try again in a minute.'
        : /credit balance|billing|spend limit|usage limit/i.test(why) ? 'The AI service has reached its spending limit. Please contact support.'
        : `The AI check failed (${status}${why ? `: ${why}` : ''}). Please try again, or contact support if it keeps happening.`;
      return res.status(500).json({ error: plain, code: 'claude_error', status, details: message });
    }

    let aiAnalysis = null;
    aiAnalysis = parseJson(message.content?.[0]?.text);
    if (!aiAnalysis || typeof aiAnalysis !== 'object') {
      console.error('JSON parse failed. Full text:', message.content?.[0]?.text?.slice(0, 1000));
      aiAnalysis = { score: 50, verdict: 'Analysis Error', violations: [], summary: 'The analysis could not be read. Please run the check again.' };
    }

    aiAnalysis.writing = cleanWriting(aiAnalysis.writing);

    // v5.5: strip any leftover [EVIDENCE REQUIRED:] markers from AI output
    if (aiAnalysis.fixedVersion) aiAnalysis.fixedVersion = stripEvidenceMarkers(aiAnalysis.fixedVersion);

    // Tag AI violations, respecting AI's explicit requiresEvidence flag
    const taggedAiViolations = (aiAnalysis?.violations || []).map(v => {
      const cleaned = { ...v };
      if (cleaned.recommendation) cleaned.recommendation = stripEvidenceMarkers(cleaned.recommendation);
      cleaned.requiresEvidence = isEvidenceViolation(cleaned);
      return cleaned;
    });

    // v6.0: the house rules (_copy-review.js) decide what stays, how serious
    // it is and the score, so the same findings always give the same answer
    const analysisFailed = aiAnalysis?.verdict === 'Analysis Error';
    const contentKind = aiAnalysis?.content_kind || 'marketing';
    const reviewed = analysisFailed ? taggedAiViolations
      : reviewFindings(
          // Approved claims need no evidence check; code has already found the house rules in the text
          taggedAiViolations.filter(v => !isApprovedClaim(v, house) && !(v.issue_type === 'house_rule' && codeReadAll)),
          facts, { contentKind, contextFindings: [...contextViolations, ...houseHits], imageOnly: (hasImages || isPdf) && !content });
    const allViolations = reviewed.map(v => withClosestCase(v, contentType));

    let finalScore = analysisFailed ? (aiAnalysis?.score ?? 50) : copyScore(allViolations);
    let finalVerdict = aiAnalysis?.verdict;

    // The rewrite may only say what the original said; anything new becomes a [check: ...] placeholder
    // With no typed text the original is in the image, so every word would look new: skip the guard
    if (!autoFix) delete aiAnalysis.fixedVersion;
    if (aiAnalysis.fixedVersion && !analysisFailed && content) aiAnalysis.fixedVersion = await guardRewrite(copyText, aiAnalysis.fixedVersion, { timeoutMs: 50000 - (Date.now() - startedAt) });

    // Go / Fix first / Hold for the copy only (see _send-call.js). No answer
    // when the check itself failed. Saved as the check's Verdict so past
    // checks and the dashboard show the same answer.
    const call = analysisFailed ? null : sendCall(allViolations);
    if (call) finalVerdict = call.label;

    // Recheck: compare with the earlier check before saving this one
    let comparison = null;
    const previous = recheckOf ? await loadPreviousCheck(userId, recheckOf).catch(() => null) : null;
    if (previous) comparison = compareChecks(previous.violations, allViolations);

    let savedRecordId = null;
    try {
      const AIRTABLE_TOKEN = process.env.AIRTABLE_TOKEN;
      const BASE_ID        = process.env.BASE_ID;
      const criticalCount  = allViolations.filter(v => v.severity === 'critical').length;
      const warningCount   = allViolations.filter(v => v.severity === 'high' || v.severity === 'medium').length;
      const saveRes = await fetch(`https://api.airtable.com/v0/${BASE_ID}/AI_Compliance_Checks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${AIRTABLE_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ records: [{ fields: {
          UserID:         userId,
          CheckDate:      new Date().toISOString().split('T')[0],
          ContentType:    contentType,
          ContentHash:    analysisFailed ? '' : checkHash,
          RiskScore:      finalScore,
          Verdict:        finalVerdict ?? '',
          CriticalIssues: criticalCount,
          Warnings:       warningCount,
          MarketingCopy:  savedCopy.slice(0, 10000),
          FileName:       campaignName || doc?.name || (contentType === 'email' ? (subject ? `Email: ${subject}` : 'Email (no subject)') : `${CHANNEL_NAMES[contentType] || contentType}${hasImages && !content ? ' image' : ''} check`),
          Analysis:       JSON.stringify({ violations: allViolations, summary: aiAnalysis?.summary ?? '', contentKind, engine: COPY_ENGINE, writing: aiAnalysis.writing, rulesApplied, sector, ...(previous ? { recheckOf: previous.id, recheckRoot: previous.root, comparison } : {}) }),
          FixedVersion:   aiAnalysis?.fixedVersion ?? '',
          RelatedCases:   [...new Set(allViolations.map(v => v.case_id).filter(Boolean))].join(','),
          SendingContext: contextBlock || '',
        }}]})
      });
      if (saveRes.ok) savedRecordId = (await saveRes.json()).records?.[0]?.id ?? null;
      if (savedRecordId && sourceRef) await tagSource(savedRecordId, sourceRef);
      else console.error('AI_Compliance_Checks save failed:', saveRes.status);
    } catch (err) {
      console.error('AI_Compliance_Checks save error:', err);
    }

    // On a recheck, findings that were already open keep their existing fixes
    const prevKeys = previous ? new Set(previous.violations.map(findingKey)) : null;
    const fixable = prevKeys ? allViolations.filter(v => !prevKeys.has(findingKey(v))) : allViolations;
    if (fixable.length > 0) {
      try { await generateFixes(userId, fixable, [], savedRecordId); }
      catch (e) { console.error('generateFixes error:', e); }
    }

    if (comparison) {
      try { comparison.closedFixes = await closeResolvedFixes(userId, [previous.root, previous.id], comparison.resolvedTypes); }
      catch (e) { console.error('closeResolvedFixes error:', e); comparison.closedFixes = 0; }
      delete comparison.resolvedTypes;
    }

    fetch(`${APP_URL}/api/profile?action=streak`, {
      method: 'POST',
      headers: internalHeaders(),
      body: JSON.stringify({ userId })
    }).catch(e => console.error('Streak update failed:', e));

    // Claims Bank: every checked piece of marketing has its claims banked and
    // watched against new rulings. A recheck replaces the version before.
    // Claims Bank's own upload waits for the answer (bank: 'wait'); the
    // Copy Checker only waits long enough for the request to go out.
    let bank = null;
    if (!analysisFailed && contentKind !== 'not_marketing' && savedRecordId) {
      const bankCall = fetch(`${APP_URL}/api/claims-bank?action=add`, {
        method: 'POST', headers: internalHeaders(),
        body: JSON.stringify({
          userId, copy: [head, content].filter(Boolean).join('\n\n').slice(0, 20000), images: hasImages ? images.slice(0, 3) : [],
          campaign: campaignName, channel: contentType, source: 'Copy checker', sourceRecordId: savedRecordId,
          replaces: previous ? [previous.id, previous.root].filter(Boolean) : [],
        }),
      }).then(r => r.ok ? r.json() : null).catch(e => { console.error('Claims Bank add (non-fatal):', e.message); return null; });
      if (req.body?.bank === 'wait') bank = await bankCall;
      else await Promise.race([bankCall, new Promise(r => setTimeout(r, 1500))]);
    }

    const cleanViolations = allViolations.map(({ _fromContext, _fixType, _house, _source, ...rest }) => rest);
    // Versions of the ad a searcher could see, and any rewritten asset still too long for Google
    const googleAds = googleAd ? {
      combinations: sampleCombinations(googleAd), limits: GOOGLE_LIMITS,
      rewriteOverLimits: aiAnalysis.fixedVersion ? rewriteOverLimits(aiAnalysis.fixedVersion) : [],
    } : undefined;
    return res.status(200).json({ ...aiAnalysis, score: finalScore, verdict: finalVerdict, violations: cleanViolations, sendCall: call, contentType, checkHash, sourceRecordId: savedRecordId, comparison, rulesApplied, googleAds, sector: sector || null, houseRules: hasHouseRules(house), ...(doc ? { file: { name: doc.name, kind: doc.kind, pages: doc.pages || null, truncated: !!doc.truncated } } : {}), ...(bank ? { bank: { added: (bank.added || []).length, skipped: bank.skipped || 0, matched: bank.matched || 0 } } : {}) });

  } catch (error) {
    console.error('analyze-copy error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
