# Sendwize settings checklist (v1.0, 9 Dec 2026)

Every setting Sendwize reads, where it goes and what it does. All of them live in **Vercel → sendwize-backend → Settings → Environment Variables**. After changing any of them, redeploy (Deployments → ⋯ on the top one → Redeploy).

Tick **Production** for everything. Tick **Preview** as well, except where it says not to.

## Must be set

| Setting | What it is | Where to get it |
|---|---|---|
| `AIRTABLE_TOKEN` | Reads and writes the Sendwize database | Airtable → Builder hub → Personal access tokens. Give it access to the Sendwize base only, with these scopes: data.records:read, data.records:write, schema.bases:read |
| `BASE_ID` | Which Airtable base | The `app…` part of the base's URL |
| `ANTHROPIC_API_KEY` | Claude, for checks and drafts | console.anthropic.com → API keys. Set a monthly spend limit there too |
| `MEMBERSTACK_SECRET_KEY` | Checks who is signed in, and their plan | Memberstack → Dev tools. Use the live key (`sk_…`, not `sk_sb_…`) in Production |
| `MEMBERSTACK_APP_ID` | Makes sure sign-in tokens were issued for your app | Memberstack → Dev tools |
| `INTERNAL_API_SECRET` | Lets Sendwize's own functions call each other | Any long random string (at least 40 characters). Never share it |
| `CRON_SECRET` | Lets Vercel's scheduled jobs run | Any long random string. Vercel sends it to the jobs automatically |
| `CONNECTIONS_SECRET` | Encrypts customers' email platform API keys | Any long random string. **If this changes, every customer has to reconnect their platform** |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Daily usage limits and Site guard | Added automatically by Vercel → Storage → Upstash (the `KV_REST_API_*` names work too) |
| `RESEND_API_KEY` | Sends Sendwize's emails | resend.com → API keys |

## Plans

| Setting | What it is |
|---|---|
| `SENDWIZE_STARTER_PLAN_IDS` | The four Starter plan IDs, comma separated (see project file `sendwize/memberstack-ids.md`) |
| `SENDWIZE_PRO_PLAN_IDS` | The four Pro plan IDs |
| `SENDWIZE_AGENCY_PLAN_IDS` | The four Agency plan IDs |
| `SENDWIZE_ADMIN_MEMBER_IDS` | Your own login's member ID (`mem_…`): every tool with no plan |
| `SENDWIZE_REQUIRE_PLAN` | `true` at launch: anyone signed in without a paid plan is sent to pricing |
| `SENDWIZE_MAX_WORKSPACES` | Clients per Agency account. Leave unset for 10 |

## Security

| Setting | What it is |
|---|---|
| `SENTRY_DSN` | Turns on error monitoring. Sentry → Settings → Projects → your project → Client Keys (DSN) |
| `SENDWIZE_ALLOWED_ORIGINS` | Only needed for a new website address that should call the API, e.g. `https://app.sendwize.co.uk`. sendwize.co.uk, www.sendwize.co.uk and the Webflow staging site are already allowed |
| `SENDWIZE_AUTH_ENFORCE` | **Should not exist.** If it's there and set to `false`, anyone can call the API without signing in. Delete it |
| `SENDWIZE_ALLOW_USERID_BYPASS` | **Should not exist** (testing only, never on Production). Delete it unless you are testing that day |

## Optional

| Setting | What it is |
|---|---|
| `SENDWIZE_FREE_CHECK` | `true` turns on the free check on the landing page |
| `SENDWIZE_FREE_CHECK_DAILY` | Free checks a day across everyone (default 30) |
| `SENDWIZE_FREE_CHECK_SALT` | Any random string. Hides visitors' IP addresses in the free check log |
| `SENDWIZE_ALERT_EMAIL` | Where the morning free check summary goes |
| `SENDWIZE_LIMIT_<TOOL>` | Overrides one daily limit, e.g. `SENDWIZE_LIMIT_COPY_SCAN=100` |
| `SENDWIZE_CLAUDE_MODEL` | Which Claude model. Leave unset |
| `DASHBOARD_URL` | The dashboard address used in emails. Set it when the live domain moves |
| `SITE_SWEEP_BROWSER` | `off` stops Site Sweep using a real browser |
| `MONITOR_KEY` | Old supplier-monitor key. Leave unset |
| `AIRTABLE_API_KEY`, `AIRTABLE_BASE_ID` | Old names, read by one older endpoint as a fallback. Leave unset |

## Account security (do once)

1. **Make the GitHub repository private.** GitHub → Wildopy/sendwize-backend → Settings → General → Danger Zone → Change visibility → Private. It's public today, so anyone can read Sendwize's code.
2. **Turn on two-step sign-in** on GitHub, Vercel, Airtable, Memberstack, Stripe, Upstash, Anthropic, Resend and your email account. Anyone who gets into one of these can reach customer data.
3. **Vercel → Settings → Deployment Protection:** keep "Vercel Authentication" on for previews, so test versions aren't open to the public.
4. **Airtable token:** limit it to the Sendwize base only (see above), never "all current and future bases".
5. **Never paste keys into email, chat or documents.** If one has been shared, make a new one and delete the old one.
