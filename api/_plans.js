// ─────────────────────────────────────────────────────────────
// SENDWIZE — _plans.js v1.1 (Dec 2026)
// v1.1: SENDWIZE_ADMIN_MEMBER_IDS (Memberstack member ids, comma separated)
//   get every tool and pass the paid-plan check, without a plan. For the
//   owner's own login: Memberstack can't add a paid plan by hand, and a
//   free plan would let anyone who found its id add it to themselves.
// Underscore prefix: not an endpoint. Read by _auth.js, _limits.js,
// connections.js, profile.js and scripts/check-plans.mjs.
//
// Which plan unlocks which tool. Plans and prices are in the launch plan:
//   Starter  pre-send check with 1 email platform, Copy Checker, List
//            health, dashboard, evidence vault. Limits about a third of Pro.
//   Pro      everything above, plus all 3 platforms, the defence pack,
//            Site guard and monthly re-sweeps, Campaign Defence,
//            Claims watch, Third parties and Regulator rehearsal.
//   Agency   everything in Pro, 10 client workspaces, limits per client.
//
// Tiers switch on when SENDWIZE_STARTER_PLAN_IDS or SENDWIZE_PRO_PLAN_IDS
// is set (Memberstack plan ids, comma separated; Agency uses the existing
// SENDWIZE_AGENCY_PLAN_IDS). Until then every member gets every tool, as
// before. A paid plan that is in none of the lists counts as Pro, so an
// older plan (such as the first founding plan) never loses a tool.
//
// Pure functions only, so they can be tested without Memberstack.
// ─────────────────────────────────────────────────────────────

export const TIERS = ['starter', 'pro', 'agency'];
export const TIER_NAMES = { starter: 'Starter', pro: 'Pro', agency: 'Agency' };

// key → the lowest plan that includes it, and how the upgrade card names it
// (name at the start of a line, mid inside a sentence)
export const FEATURES = {
  connections:      { tier: 'pro',    mid: 'more than one email platform', name: 'More than one email platform', line: 'Starter connects one email platform. Pro connects Klaviyo, Mailchimp and HubSpot together.' },
  defence_pack:     { tier: 'pro',    mid: 'the one-click defence pack', name: 'The one-click defence pack',   line: 'Export every check, sign-off and fix as one dated pack if a regulator writes.' },
  site_monitoring:  { tier: 'pro',    mid: 'Site guard or monthly re-sweeps', name: 'Site guard and monthly re-sweeps', line: 'Keep watching your site every day after the first sweep.' },
  campaign_defence: { tier: 'pro',    mid: 'Campaign Defence', name: 'Campaign Defence',             line: 'Named sign-off before launch, then your claims and pages watched.' },
  claims_watch:     { tier: 'pro',    mid: 'Claims watch', name: 'Claims watch',                 line: 'Every claim you make, checked against new ASA, ICO and CMA rulings.' },
  third_parties:    { tier: 'pro',    mid: 'Third parties', name: 'Third parties',                line: 'The suppliers, partners and affiliates who handle your data or send for you.' },
  rehearsal:        { tier: 'pro',    mid: 'Regulator rehearsal', name: 'Regulator rehearsal',          line: 'Rehearse an ICO, ASA or CMA investigation with your own records.' },
  workspaces:       { tier: 'agency', mid: 'client workspaces', name: 'Client workspaces',            line: 'A separate Sendwize account for each client, with their logo and colours.' },
};

// Email platforms each plan may connect at once (per client on Agency)
export const CONNECTION_CAP = { starter: 1, pro: 3, agency: 3 };

// Daily limits are today's limits times this (Starter about a third of Pro)
export const LIMIT_SCALE = { starter: 1 / 3, pro: 1, agency: 1 };

const ids = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

export function planIdLists(env = process.env) {
  return {
    starter: ids(env.SENDWIZE_STARTER_PLAN_IDS),
    pro: ids(env.SENDWIZE_PRO_PLAN_IDS),
    agency: ids(env.SENDWIZE_AGENCY_PLAN_IDS),
  };
}

// Tiers are on once Starter or Pro ids are set (Agency alone is the
// client-workspace switch that already existed)
export function tiersOn(env = process.env) {
  const l = planIdLists(env);
  return l.starter.length > 0 || l.pro.length > 0;
}

// The owner's own logins: every tool, no plan needed
export function isAdminMember(memberId, env = process.env) {
  return !!memberId && ids(env.SENDWIZE_ADMIN_MEMBER_IDS).includes(memberId);
}

// Every tier plan id, so the paid-plan check counts them all
export function allTierPlanIds(env = process.env) {
  const l = planIdLists(env);
  return [...l.starter, ...l.pro, ...l.agency];
}

// The member's tier from their active Memberstack plan ids.
//   null ids (Memberstack unreachable) → 'agency', so an outage never locks out payers
//   no active plan → null
//   several plans → the highest
//   a paid plan in no list → 'pro'
export function tierFromPlanIds(planIds, env = process.env) {
  if (!tiersOn(env)) return 'agency';
  if (planIds == null) return 'agency';
  if (!planIds.length) return null;
  const l = planIdLists(env);
  if (planIds.some(id => l.agency.includes(id))) return 'agency';
  if (planIds.some(id => l.pro.includes(id))) return 'pro';
  if (planIds.some(id => l.starter.includes(id))) {
    // Another paid plan beside Starter (e.g. an older plan) still counts as Pro
    return planIds.every(id => l.starter.includes(id)) ? 'starter' : 'pro';
  }
  return 'pro';
}

const rank = t => (t ? TIERS.indexOf(t) : -1);

export function allows(tier, feature) {
  const f = FEATURES[feature];
  if (!f) return true;
  return rank(tier) >= rank(f.tier);
}

export function lockedFeatures(tier) {
  return Object.keys(FEATURES).filter(k => !allows(tier, k));
}

export function connectionCap(tier) {
  return CONNECTION_CAP[tier] || CONNECTION_CAP.starter;
}

export function scaledLimit(base, tier) {
  const s = LIMIT_SCALE[tier] ?? 1;
  return Math.max(1, Math.round(base * s));
}

// The 403 body the browser turns into an upgrade card (sw-auth.js)
export function upgradeBody(feature, tier) {
  const f = FEATURES[feature] || { tier: 'pro', name: 'This tool', mid: 'this tool', line: '' };
  const needs = f.tier;
  return {
    error: `${tier ? `Your ${TIER_NAMES[tier]} plan` : 'Your plan'} doesn't include ${f.mid || f.name}. It comes with ${needs === 'agency' ? 'the Agency plan' : 'Pro and Agency'}.`,
    code: 'upgrade_required',
    feature, featureName: f.name, line: f.line,
    needs, needsName: TIER_NAMES[needs],
    tier: tier || null, tierName: tier ? TIER_NAMES[tier] : null,
  };
}

// What the browser needs to show locks and upgrade cards
export function planView(tier, env = process.env) {
  return {
    tiersOn: tiersOn(env),
    tier: tier || null,
    tierName: tier ? TIER_NAMES[tier] : null,
    locked: lockedFeatures(tier),
    connectionCap: tier ? connectionCap(tier) : 0,
    features: Object.fromEntries(Object.entries(FEATURES).map(([k, f]) => [k, { needs: f.tier, needsName: TIER_NAMES[f.tier], name: f.name, line: f.line }])),
  };
}
