// ─────────────────────────────────────────────────────────────
// SENDWIZE — profile.js v6.9
// v6.9: alerts. GET ?action=alerts returns where alerts go (email on or
//       off, Slack connected or not, which alerts) with the webhook masked;
//       POST ?action=alerts saves { alerts: { email, slackWebhook, events } }
//       into User_Profile.AlertsJson (cleaned by _alerts.js); POST
//       ?action=alerts-test sends a test to each channel that is on.
// v6.8: GET ?action=plan says which plan the member is on and which tools
//       it leaves locked (_plans.js), for the dashboard and upgrade cards.
// v6.7: house rules. GET ?action=house-rules returns the business's own
//       rules for the copy checker; POST ?action=house-rules saves them
//       (body { houseRules: { banned, disclaimers, approved, notes } },
//       cleaned by _house-rules.js) into User_Profile.HouseRulesJson.
// v6.6: the business profile is required before exposure figures show.
//       get/save return profileComplete and profileMissing (keys of
//       REQUIRED_PROFILE in _exposure.js still to answer).
// v6.5: fields that sharpen exposure figures: annualTurnover, listSize,
//       consentRecords (all|some|none), priorRegulatorContact and
//       complaintsReceived (Yes|No), typicalCampaignBudget and
//       typicalCampaignRevenue. An exact turnover also sets RevenueBand.
//       Sector accepts the values the profile page sends (health,
//       general, gambling were rejected before).
// v6.4 (security): every request authenticated via _auth.js; the
//       verified member id replaces any userId from the browser.
// v6.3: Added CPL (Number) field — cost per lead/subscriber.
//       Returned in fmt(), accepted in handleSave().
//       All other code identical to v6.2.
// ─────────────────────────────────────────────────────────────
import { atFetch } from './_airtable.js';
import { setCors } from './_cors.js';
import { requireAuth, memberTier, CORS_HEADERS } from './_auth.js';
import { planView } from './_plans.js';
import { bandFromTurnover, BAND_LABELS, CONSENT_RECORDS, profileGaps } from './_exposure.js';
import { cleanHouseRules, parseHouseRules } from './_house-rules.js';
import { parseAlerts, cleanAlerts, alertsView } from './_alerts.js';
import { sendEmail, sendSlack, emailLayout } from './_email.js';

const posNum = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1e12) ? Math.round(v) : null;
const yesNo  = v => (v === 'Yes' || v === 'No') ? v : null;

export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', CORS_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();
  const { action } = req.query;
  // Identity: the verified member id replaces any userId sent by the browser
  const auth = await requireAuth(req, res, { allowUnpaid: true });
  if (!auth) return;
  if (req.method === 'GET'  && action === 'plan')   return res.json({ success: true, plan: planView(await memberTier(auth)) });
  if (req.method === 'GET'  && action === 'get')    return handleGet(req, res);
  if (req.method === 'POST' && action === 'save')   return handleSave(req, res);
  if (req.method === 'POST' && action === 'streak') return handleStreak(req, res);
  if (action === 'house-rules' && (req.method === 'GET' || req.method === 'POST')) return handleHouseRules(req, res);
  if (action === 'alerts' && (req.method === 'GET' || req.method === 'POST')) return handleAlerts(req, res);
  if (action === 'alerts-test' && req.method === 'POST') return handleAlertsTest(req, res);
  return res.status(400).json({ error: 'Unknown action. Use ?action=get|save|streak|house-rules|plan|alerts|alerts-test' });
}

function hdrs(token) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

async function fetchProfile(userId, token, baseId) {
  try {
    const r = await atFetch(
      `https://api.airtable.com/v0/${baseId}/User_Profile?filterByFormula={UserID}='${userId}'&maxRecords=1`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!r.ok) {
      console.error('User_Profile fetch failed after retries:', r.status);
      return { record: null, lookupFailed: true };
    }
    const d = await r.json();
    const record = d.records?.length > 0 ? d.records[0] : null;
    return { record, lookupFailed: false };
  } catch (e) {
    console.error('fetchProfile error:', e);
    return { record: null, lookupFailed: true };
  }
}

function fmt(record, userId) {
  const f = record.fields;
  const missing = profileGaps(f);
  return {
    profileId:          record.id,
    userId:             f.UserID           || userId,
    revenueBand:        f.RevenueBand      || null,
    sector:             f.Sector           || 'ecommerce',
    businessSize:       f.BusinessSize     || 'smb',
    emailVolume:        f.EmailVolume      || 'medium_send',
    email:              f.Email            || null,
    currentStreak:      f.CurrentStreak    || 0,
    longestStreak:      f.LongestStreak    || 0,
    lastCheckDate:      f.LastCheckDate    || null,
    lastAlertSent:      f.LastAlertSent    || null,
    lastBriefingSent:   f.LastBriefingSent || null,
    onboardingComplete: f.OnboardingComplete || false,
    averageOrderValue:  f.AverageOrderValue  || null,
    cpl:                f.CPL                || null,   // v6.3 — cost per lead, feeds Financial Hero Block
    // v6.5 — sharpen exposure figures
    annualTurnover:        f.AnnualTurnover         || null,
    listSize:              f.ListSize               || null,
    consentRecords:        f.ConsentRecords         || null,
    priorRegulatorContact: f.PriorRegulatorContact  || null,
    complaintsReceived:    f.ComplaintsReceived     || null,
    typicalCampaignBudget: f.TypicalCampaignBudget  || null,
    typicalCampaignRevenue:f.TypicalCampaignRevenue || null,
    // v6.6 — required before exposure figures show
    profileComplete:       missing.length === 0,
    profileMissing:        missing,
  };
}

async function handleGet(req, res) {
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  const AIRTABLE_TOKEN = process.env.AIRTABLE_TOKEN;
  const BASE_ID        = process.env.BASE_ID;

  const { record: existing, lookupFailed } = await fetchProfile(userId, AIRTABLE_TOKEN, BASE_ID);
  if (existing) return res.json({ success: true, isDefault: false, ...fmt(existing, userId) });

  if (lookupFailed) {
    return res.status(200).json({
      success: false, isDefault: false, degraded: true,
      reason: 'Could not confirm profile state — Airtable lookup failed',
      profileId: null, userId,
      revenueBand: null, sector: 'ecommerce', businessSize: 'smb',
      emailVolume: 'medium_send', email: null,
      currentStreak: 0, longestStreak: 0, lastCheckDate: null,
      lastAlertSent: null, lastBriefingSent: null,
      onboardingComplete: null, averageOrderValue: null,
      cpl: null,   // v6.3
    });
  }

  const defaultFields = Object.fromEntries(Object.entries({
    UserID: userId, Sector: 'ecommerce', BusinessSize: 'smb', EmailVolume: 'medium_send',
  }).filter(([, v]) => v !== null && v !== undefined));

  const createRes = await atFetch(`https://api.airtable.com/v0/${BASE_ID}/User_Profile`, {
    method: 'POST', headers: hdrs(AIRTABLE_TOKEN),
    body: JSON.stringify({ records: [{ fields: defaultFields }] }),
  });

  if (!createRes.ok) {
    console.error('User_Profile create failed after retries:', createRes.status);
    return res.status(200).json({
      success: false, isDefault: true, degraded: true,
      reason: `Airtable temporarily unavailable (status ${createRes.status})`,
      profileId: null, userId,
      revenueBand: null, sector: 'ecommerce', businessSize: 'smb',
      emailVolume: 'medium_send', email: null,
      currentStreak: 0, longestStreak: 0, lastCheckDate: null,
      lastAlertSent: null, lastBriefingSent: null,
      onboardingComplete: false, averageOrderValue: null,
      cpl: null,   // v6.3
    });
  }

  const created = await createRes.json();
  return res.json({ success: true, isDefault: true,
    message: 'Profile created. Revenue band required to complete setup.',
    ...fmt(created.records[0], userId),
  });
}

async function handleSave(req, res) {
  // v6.3: added cpl to destructure
  const { userId, sector, businessSize, emailVolume, email, onboardingComplete, averageOrderValue, cpl,
          annualTurnover, listSize, consentRecords, priorRegulatorContact, complaintsReceived,
          typicalCampaignBudget, typicalCampaignRevenue } = req.body ?? {};
  let { revenueBand } = req.body ?? {};
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  const validRevenueBands = ['Under £1M', '£1M–£10M', '£10M–£50M', 'Over £50M'];
  const validSectors      = ['ecommerce', 'agency', 'finance', 'healthcare', 'health', 'gambling', 'b2b', 'saas', 'media', 'charity', 'general', 'other'];
  const validSizes        = ['micro', 'smb', 'midmarket'];
  const validVolumes      = ['micro_send', 'small_send', 'medium_send', 'large_send', 'enterprise_send'];
  if (revenueBand  && !validRevenueBands.includes(revenueBand))  return res.status(400).json({ error: `Invalid revenueBand. Must be one of: ${validRevenueBands.join(', ')}` });
  if (sector       && !validSectors.includes(sector))            return res.status(400).json({ error: `Invalid sector. Must be one of: ${validSectors.join(', ')}` });
  if (businessSize && !validSizes.includes(businessSize))        return res.status(400).json({ error: `Invalid businessSize. Must be one of: ${validSizes.join(', ')}` });
  if (emailVolume  && !validVolumes.includes(emailVolume))       return res.status(400).json({ error: `Invalid emailVolume. Must be one of: ${validVolumes.join(', ')}` });
  if (consentRecords && !CONSENT_RECORDS.includes(consentRecords)) return res.status(400).json({ error: `Invalid consentRecords. Must be one of: ${CONSENT_RECORDS.join(', ')}` });
  // An exact turnover decides the band, so the two never disagree
  const turnoverBand = bandFromTurnover(posNum(annualTurnover));
  if (turnoverBand) revenueBand = BAND_LABELS[turnoverBand];

  const AIRTABLE_TOKEN = process.env.AIRTABLE_TOKEN;
  const BASE_ID        = process.env.BASE_ID;
  const { record: existing } = await fetchProfile(userId, AIRTABLE_TOKEN, BASE_ID);

  const rawFields = {
    UserID:             userId,
    RevenueBand:        revenueBand        || null,
    Sector:             sector             || null,
    BusinessSize:       businessSize       || null,
    EmailVolume:        emailVolume        || null,
    Email:              email              || null,
    AverageOrderValue:  (typeof averageOrderValue === 'number' && averageOrderValue > 0) ? averageOrderValue : null,
    CPL:                (typeof cpl === 'number' && cpl > 0) ? cpl : null,   // v6.3
    AnnualTurnover:         posNum(annualTurnover),
    ListSize:               posNum(listSize),
    ConsentRecords:         consentRecords || null,
    PriorRegulatorContact:  yesNo(priorRegulatorContact),
    ComplaintsReceived:     yesNo(complaintsReceived),
    TypicalCampaignBudget:  posNum(typicalCampaignBudget),
    TypicalCampaignRevenue: posNum(typicalCampaignRevenue),
    ...(typeof onboardingComplete === 'boolean' ? { OnboardingComplete: onboardingComplete } : {}),
  };
  const fields = Object.fromEntries(
    Object.entries(rawFields).filter(([, v]) => v !== null && v !== undefined)
  );

  let record;
  if (existing) {
    const r = await atFetch(`https://api.airtable.com/v0/${BASE_ID}/User_Profile/${existing.id}`, {
      method: 'PATCH', headers: hdrs(AIRTABLE_TOKEN),
      body: JSON.stringify({ fields }),
    });
    if (!r.ok) {
      console.error('User_Profile patch failed after retries:', r.status);
      return res.status(r.status).json({ error: r.status === 422 ? 'Some profile fields are missing in Airtable. Add the new User_Profile fields from the review guide.' : 'Failed to save profile — please try again' });
    }
    record = await r.json();
  } else {
    const createFields = Object.fromEntries(Object.entries({
      Sector: 'ecommerce', BusinessSize: 'smb', EmailVolume: 'medium_send',
      ...fields,
    }).filter(([, v]) => v !== null && v !== undefined));
    const r = await atFetch(`https://api.airtable.com/v0/${BASE_ID}/User_Profile`, {
      method: 'POST', headers: hdrs(AIRTABLE_TOKEN),
      body: JSON.stringify({ records: [{ fields: createFields }] }),
    });
    if (!r.ok) {
      console.error('User_Profile create failed after retries:', r.status);
      return res.status(r.status).json({ error: 'Failed to save profile — please try again' });
    }
    record = (await r.json()).records[0];
  }

  return res.json({ success: true, ...fmt(record, userId) });
}

async function handleStreak(req, res) {
  const { userId } = req.body ?? {};
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  const AIRTABLE_TOKEN = process.env.AIRTABLE_TOKEN;
  const BASE_ID        = process.env.BASE_ID;
  const { record: existing } = await fetchProfile(userId, AIRTABLE_TOKEN, BASE_ID);
  if (!existing) return res.status(404).json({ error: 'Profile not found. Call ?action=get first.' });

  const f             = existing.fields;
  const today         = new Date();
  const todayStr      = today.toISOString().split('T')[0];
  const lastCheckDate = f.LastCheckDate || null;
  const currentStreak = f.CurrentStreak || 0;
  const longestStreak = f.LongestStreak || 0;

  let newStreak = 1;
  if (lastCheckDate) {
    const last      = new Date(lastCheckDate);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const lastStr      = last.toISOString().split('T')[0];
    const yesterdayStr = yesterday.toISOString().split('T')[0];
    if (lastStr === todayStr) {
      return res.json({ success: true, currentStreak, longestStreak, lastCheckDate, message: 'Streak already updated today' });
    } else if (lastStr === yesterdayStr) {
      newStreak = currentStreak + 1;
    }
  }

  const newLongest = Math.max(newStreak, longestStreak);
  const fields = Object.fromEntries(Object.entries({
    CurrentStreak: newStreak, LongestStreak: newLongest, LastCheckDate: todayStr,
  }).filter(([, v]) => v !== null && v !== undefined));

  const r = await atFetch(`https://api.airtable.com/v0/${BASE_ID}/User_Profile/${existing.id}`, {
    method: 'PATCH', headers: hdrs(AIRTABLE_TOKEN),
    body: JSON.stringify({ fields }),
  });
  if (!r.ok) {
    console.error('Streak update failed after retries:', r.status);
    return res.status(r.status).json({ error: 'Failed to update streak' });
  }

  return res.json({ success: true, currentStreak: newStreak, longestStreak: newLongest, lastCheckDate: todayStr, streakContinued: newStreak > 1 });
}

// ── House rules (the business's own rules for the copy checker) ──
async function handleHouseRules(req, res) {
  const userId = req.method === 'GET' ? req.query.userId : req.body?.userId;
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  const AIRTABLE_TOKEN = process.env.AIRTABLE_TOKEN;
  const BASE_ID        = process.env.BASE_ID;
  const { record, lookupFailed } = await fetchProfile(userId, AIRTABLE_TOKEN, BASE_ID);
  if (lookupFailed) return res.status(502).json({ error: 'Could not load your profile. Please try again.' });

  if (req.method === 'GET') return res.json({ success: true, houseRules: parseHouseRules(record?.fields?.HouseRulesJson) });

  const houseRules = cleanHouseRules(req.body?.houseRules);
  const fields = { HouseRulesJson: JSON.stringify(houseRules) };
  const r = record
    ? await atFetch(`https://api.airtable.com/v0/${BASE_ID}/User_Profile/${record.id}`, { method: 'PATCH', headers: hdrs(AIRTABLE_TOKEN), body: JSON.stringify({ fields }) })
    : await atFetch(`https://api.airtable.com/v0/${BASE_ID}/User_Profile`, { method: 'POST', headers: hdrs(AIRTABLE_TOKEN), body: JSON.stringify({ records: [{ fields: { UserID: userId, Sector: 'ecommerce', BusinessSize: 'smb', EmailVolume: 'medium_send', ...fields } }] }) });
  if (!r.ok) {
    console.error('House rules save failed:', r.status);
    return res.status(r.status === 422 ? 422 : 502).json({ error: r.status === 422 ? 'The HouseRulesJson field is missing in Airtable. Add it to User_Profile (long text).' : 'Could not save your house rules. Please try again.' });
  }
  return res.json({ success: true, houseRules });
}

// ── Alerts (v6.9) ─────────────────────────────────────────────
async function handleAlerts(req, res) {
  const userId = req.method === 'GET' ? req.query.userId : req.body?.userId;
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  const AIRTABLE_TOKEN = process.env.AIRTABLE_TOKEN;
  const BASE_ID        = process.env.BASE_ID;
  const { record, lookupFailed } = await fetchProfile(userId, AIRTABLE_TOKEN, BASE_ID);
  if (lookupFailed) return res.status(502).json({ error: 'Could not load your settings. Please try again.' });
  const email = record?.fields?.Email || null;
  if (req.method === 'GET') return res.json({ success: true, alerts: alertsView(record?.fields?.AlertsJson), sendsTo: email });

  let alerts;
  try { alerts = cleanAlerts(req.body?.alerts || {}, record?.fields?.AlertsJson); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  const fields = { AlertsJson: JSON.stringify(alerts) };
  const r = record
    ? await atFetch(`https://api.airtable.com/v0/${BASE_ID}/User_Profile/${record.id}`, { method: 'PATCH', headers: hdrs(AIRTABLE_TOKEN), body: JSON.stringify({ fields }) })
    : await atFetch(`https://api.airtable.com/v0/${BASE_ID}/User_Profile`, { method: 'POST', headers: hdrs(AIRTABLE_TOKEN), body: JSON.stringify({ records: [{ fields: { UserID: userId, Sector: 'ecommerce', BusinessSize: 'smb', EmailVolume: 'medium_send', ...fields } }] }) });
  if (!r.ok) {
    console.error('Alerts save failed:', r.status);
    return res.status(r.status === 422 ? 422 : 502).json({ error: r.status === 422 ? 'The AlertsJson field is missing in Airtable. Add it to User_Profile (long text).' : 'Could not save your alerts. Please try again.' });
  }
  return res.json({ success: true, alerts: alertsView(alerts), sendsTo: email });
}

async function handleAlertsTest(req, res) {
  const userId = req.body?.userId;
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  const { record, lookupFailed } = await fetchProfile(userId, process.env.AIRTABLE_TOKEN, process.env.BASE_ID);
  if (lookupFailed) return res.status(502).json({ error: 'Could not load your settings. Please try again.' });
  const s = parseAlerts(record?.fields?.AlertsJson);
  const email = record?.fields?.Email || null;
  const [mail, slack] = await Promise.all([
    s.email && email ? sendEmail({ to: email, subject: 'Sendwize alerts are working', html: emailLayout({ heading: 'Alerts are working', bodyHtml: '<p style="color:#555;font-size:14px;margin:0">This is a test. Sendwize will email you here when an email is about to send on Hold or without a Go, when Site guard catches something, and once a month with what Sendwize did for you.</p>', footnote: 'Change alerts in your Sendwize settings.' }) }) : { sent: false, reason: s.email ? 'No email address on your profile' : 'Email alerts are off' },
    s.slackWebhook ? sendSlack(s.slackWebhook, { text: 'Sendwize alerts are working', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: ':white_check_mark: *Sendwize alerts are working.* Holds on scheduled sends, Site guard catches and sign-off requests will post in this channel.' } }] }) : { sent: false, reason: 'Slack is not connected' },
  ]);
  return res.json({ success: true, email: mail, slack });
}
