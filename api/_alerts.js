// ─────────────────────────────────────────────────────────────
// SENDWIZE — _alerts.js v1.0 (Dec 2026)
// Where a member's alerts go, and what they say.
//
//   Settings live in User_Profile.AlertsJson (long text):
//     { email: true, slackWebhook: 'https://hooks.slack.com/services/…',
//       events: { scheduledSends, siteGuard, signoffSlack, monthly } }
//   Everything is on by default; Slack starts when a webhook is saved.
//
//   Alerts:
//     scheduledSends  an email scheduled in the next 30 hours with no Go
//                     on the copy, Holds first (connections.js send-watch)
//     siteGuard       Site guard opened a new alert (guard.js rollup)
//     signoffSlack    a sign-off request also goes to Slack with Approve
//                     and Send back buttons, and the decision comes back
//                     to the same channel (submit-check.js)
//     monthly         "What Sendwize did for you" on the 1st (digest.js)
//
// Message builders and the value report are pure, so
// scripts/check-alerts.mjs tests them without Airtable, Resend or Slack.
// ─────────────────────────────────────────────────────────────
import { sendEmail, sendSlack, isSlackWebhook, emailLayout, escHtml, memberEmail } from './_email.js';
import { sendCall } from './_send-call.js';
import { contactSavings } from './_esp-cost.js';
import { summarise } from './_vault.js';

export const APP_URL = 'https://sendwize-backend.vercel.app';
export const ALERT_EVENTS = {
  scheduledSends: 'Emails about to send without a Go, with Holds first',
  siteGuard: 'Site guard catches something on your website',
  signoffSlack: 'Sign-off requests go to Slack too, with Approve and Send back buttons',
  monthly: 'A monthly email of what Sendwize did for you',
};
const DEFAULT_EVENTS = Object.fromEntries(Object.keys(ALERT_EVENTS).map(k => [k, true]));

const json = (s, fb) => { try { return s ? JSON.parse(s) : fb; } catch { return fb; } };
const n = v => Number(v || 0).toLocaleString('en-GB');
const plural = (k, w, ws = `${w}s`) => `${n(k)} ${Number(k) === 1 ? w : ws}`;
const clip = (s, len) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > len ? s.slice(0, len - 1) + '…' : s; };

// ── Settings ──────────────────────────────────────────────────
export function parseAlerts(raw) {
  const s = typeof raw === 'string' ? json(raw, {}) : (raw || {});
  const events = { ...DEFAULT_EVENTS };
  for (const k of Object.keys(DEFAULT_EVENTS)) if (typeof s.events?.[k] === 'boolean') events[k] = s.events[k];
  return { email: s.email !== false, slackWebhook: isSlackWebhook(s.slackWebhook) ? s.slackWebhook.trim() : '', events };
}

// From the settings page. slackWebhook: a new URL, '' to remove, or
// left out to keep the saved one (the page only ever sees it masked).
export function cleanAlerts(input = {}, saved = {}) {
  const prev = parseAlerts(saved);
  const out = { email: input.email === undefined ? prev.email : input.email !== false, slackWebhook: prev.slackWebhook, events: { ...prev.events } };
  if (input.slackWebhook !== undefined) {
    const w = String(input.slackWebhook || '').trim();
    if (w && !isSlackWebhook(w)) throw Object.assign(new Error('That is not a Slack webhook. It starts https://hooks.slack.com/services/'), { userFacing: true });
    out.slackWebhook = w;
  }
  for (const k of Object.keys(DEFAULT_EVENTS)) if (typeof input.events?.[k] === 'boolean') out.events[k] = input.events[k];
  return out;
}

// What the browser sees: never the whole webhook
export function alertsView(settings) {
  const s = parseAlerts(settings);
  const w = s.slackWebhook;
  return { email: s.email, slack: !!w, slackMask: w ? `hooks.slack.com/…/${w.slice(-4)}` : '', events: s.events, labels: ALERT_EVENTS };
}

// The member's contact details and alert settings in one read
export async function memberAlerts(userId) {
  const who = await memberEmail(userId);
  if (!who) return null;
  return { ...who, alerts: parseAlerts(who.alertsJson) };
}

// Sends one alert to whichever channels the member has on for it.
// email: { subject, html }, slack: { text, blocks }. Never throws.
export async function notify(member, event, { email, slack } = {}) {
  const out = { email: { sent: false }, slack: { sent: false } };
  if (!member) return out;
  const s = member.alerts || parseAlerts(member.alertsJson);
  if (!s.events[event]) return out;
  const jobs = [];
  if (email && s.email && member.email) jobs.push(sendEmail({ to: member.email, ...email }).then(r => { out.email = r; }));
  if (slack && s.slackWebhook) jobs.push(sendSlack(s.slackWebhook, slack).then(r => { out.slack = r; }));
  await Promise.all(jobs.map(j => j.catch(() => {})));
  return out;
}

// ── Slack helpers ─────────────────────────────────────────────
export const slackEsc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const section = text => ({ type: 'section', text: { type: 'mrkdwn', text: clip(text, 2900) } });
const context = text => ({ type: 'context', elements: [{ type: 'mrkdwn', text: clip(text, 1900) }] });
const button = (text, url, style, action) => ({ type: 'button', text: { type: 'plain_text', text, emoji: true }, url, action_id: action || `open_${text.toLowerCase().replace(/[^a-z]+/g, '_')}`, ...(style ? { style } : {}) });

// ── Scheduled sends without a Go ──────────────────────────────
const londonTime = s => new Date(s).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });
const holdFirst = (a, b) => (b.lastCheck?.call === 'hold') - (a.lastCheck?.call === 'hold') || String(a.sendAt).localeCompare(String(b.sendAt));
const stateOf = d => (!d.lastCheck ? 'Not checked yet' : d.lastCheck.call === 'hold' ? 'Hold' : `${d.lastCheck.label} when last checked`);

export function scheduledSendsMessages(due, { userId, hours = 30 } = {}) {
  const list = [...due].sort(holdFirst);
  const holds = list.filter(d => d.lastCheck?.call === 'hold').length;
  const total = list.length;
  const url = `${APP_URL}/ai-checker.html?userId=${encodeURIComponent(userId || '')}&drafts=1`;
  const subject = holds
    ? `${holds === 1 ? 'An email on Hold sends' : `${holds} emails on Hold send`} in the next ${hours} hours`
    : `${plural(total, 'email')} sending soon without a Go from Sendwize`;

  const rows = list.slice(0, 12).map(d => {
    const hold = d.lastCheck?.call === 'hold';
    return `<tr><td style="padding:8px 10px;border-bottom:1px solid #eee"><strong>${escHtml(d.name)}</strong><br><span style="color:#777;font-size:13px">${escHtml(d.provider)} · sends ${escHtml(londonTime(d.sendAt))}</span></td><td style="padding:8px 10px;border-bottom:1px solid #eee;white-space:nowrap;color:${hold ? '#b91c1c' : d.lastCheck ? '#b45309' : '#555'};font-weight:600">${escHtml(stateOf(d))}</td></tr>`;
  }).join('');
  const lead = holds
    ? `The Copy Checker said <strong>Hold</strong> on ${holds === 1 ? 'one email that is' : `${holds} emails that are`} still scheduled. Hold means something in the copy could put the campaign at risk. Pause ${holds === 1 ? 'it' : 'them'} on your email platform, or fix the copy and check again.`
    : `These are scheduled in the next ${hours} hours and haven't had a Go on the copy. Open the Copy Checker, choose <strong>Check an email before it sends</strong>, and check each one. It takes about a minute.`;
  const email = {
    subject,
    html: emailLayout({
      heading: holds ? 'Pause before these send' : `${total === 1 ? 'An email is' : `${total} emails are`} about to send`,
      bodyHtml: `<p style="margin:0 0 14px;color:#444;font-size:14px">${lead}</p><table style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>${total > 12 ? `<p style="color:#777;font-size:13px">And ${total - 12} more.</p>` : ''}`,
      ctaText: holds ? 'See what to fix' : 'Check them now', ctaUrl: url,
      footnote: 'You get this because an email platform is connected to Sendwize. Change alerts in your Sendwize settings. Not legal advice.',
    }),
  };

  const lines = list.slice(0, 10).map(d => `${d.lastCheck?.call === 'hold' ? ':octagonal_sign: *Hold*' : d.lastCheck ? `:warning: ${slackEsc(d.lastCheck.label)}` : ':grey_question: Not checked'} · *${slackEsc(clip(d.name, 80))}*\n${slackEsc(d.provider)}, sends ${slackEsc(londonTime(d.sendAt))}`);
  const slack = {
    text: subject,
    blocks: [
      section(holds ? `*${slackEsc(subject)}.* Pause ${holds === 1 ? 'it' : 'them'} or fix the copy before it goes.` : `*${slackEsc(subject)}.*`),
      ...lines.map(section),
      ...(total > 10 ? [context(`And ${total - 10} more in Sendwize.`)] : []),
      { type: 'actions', elements: [button(holds ? 'See what to fix' : 'Check them now', url, holds ? 'danger' : 'primary', 'open_copy_checker')] },
    ],
  };
  return { email, slack, holds, total };
}

// ── Site guard ────────────────────────────────────────────────
export function guardMessages(domain, opened, { userId } = {}) {
  const url = `${APP_URL}/site-sweep.html?userId=${encodeURIComponent(userId || '')}&domain=${encodeURIComponent(domain || '')}`;
  const k = opened.length;
  const subject = k === 1 ? `Site guard: ${clip(opened[0].title, 70)} on ${domain}` : `Site guard caught ${k} things on ${domain}`;
  const email = {
    subject,
    html: emailLayout({
      heading: k === 1 ? 'Site guard caught something' : `Site guard caught ${k} things`,
      bodyHtml: `<p style="margin:0 0 14px;color:#444;font-size:14px">From real visits to <strong>${escHtml(domain)}</strong> yesterday:</p>`
        + opened.slice(0, 6).map(a => `<div style="margin:0 0 12px;padding:10px 12px;border-left:3px solid ${a.severity === 'high' || a.severity === 'red' ? '#dc2626' : '#ca8a04'};background:#fafafa"><strong style="font-size:14px">${escHtml(a.title)}</strong><p style="margin:4px 0 0;color:#555;font-size:13px;line-height:1.5">${escHtml(clip(a.detail, 400))}</p>${a.ruleRef ? `<p style="margin:4px 0 0;color:#999;font-size:12px">${escHtml(a.regulator || '')} ${escHtml(a.ruleRef)}</p>` : ''}</div>`).join('')
        + (k > 6 ? `<p style="color:#777;font-size:13px">And ${k - 6} more.</p>` : ''),
      ctaText: 'Open Site guard', ctaUrl: url,
      footnote: 'You get this because Site guard is on for this website. Change alerts in your Sendwize settings. Not legal advice.',
    }),
  };
  const slack = {
    text: subject,
    blocks: [
      section(`:shield: *${slackEsc(subject)}*`),
      ...opened.slice(0, 5).map(a => section(`*${slackEsc(a.title)}*\n${slackEsc(clip(a.detail, 300))}`)),
      ...(k > 5 ? [context(`And ${k - 5} more in Sendwize.`)] : []),
      { type: 'actions', elements: [button('Open Site guard', url, 'primary', 'open_site_guard')] },
    ],
  };
  return { email, slack };
}

// ── Sign-off in Slack ─────────────────────────────────────────
// The buttons open the one-time sign-off page with the choice made, so
// the approver confirms with their name in one tap. Anyone in the channel
// can use the link, which is the point: post it where the approver is.
export function signoffSlack({ title, requestedBy, summary, note, link, expiresAt, approverName }) {
  const flagged = (summary?.items || []).filter(i => i.verdict !== 'go');
  const total = summary?.items?.length || 0;
  const head = `:memo: *Sign-off needed: ${slackEsc(title || 'campaign')}*\n${slackEsc(requestedBy || 'The marketing team')} asked ${approverName ? slackEsc(approverName) : 'for'} sign-off. ${n(total - flagged.length)} of ${n(total)} checks are a clear Go.`;
  const items = flagged.slice(0, 6).map(i => `${i.verdict === 'hold' ? ':octagonal_sign:' : i.verdict === 'gap' ? ':grey_question:' : ':warning:'} *${slackEsc(i.label)}*: ${slackEsc(clip(i.detail, 220))}`);
  return {
    text: `Sign-off needed: ${title || 'campaign'}`,
    blocks: [
      section(head),
      ...(items.length ? [section(items.join('\n'))] : []),
      ...(note ? [section(`>${slackEsc(clip(note, 600)).replace(/\n/g, '\n>')}`)] : []),
      { type: 'actions', elements: [button('Approve', `${link}&d=approve`, 'primary', 'signoff_approve'), button('Send back', `${link}&d=return`, 'danger', 'signoff_return'), button('Read it all', link, null, 'signoff_open')] },
      context(`The link works once and expires ${String(expiresAt || '').slice(0, 10)}. Whoever decides types their name, and that goes on the record.`),
    ],
  };
}

export function signoffDecidedSlack({ title, who, decision, note, viaSlack }) {
  const ok = decision === 'approve';
  return {
    text: `${ok ? 'Signed off' : 'Sent back'}: ${title || 'campaign'}`,
    blocks: [
      section(`${ok ? ':white_check_mark: *Signed off*' : ':leftwards_arrow_with_hook: *Sent back*'}: ${slackEsc(title || 'campaign')}\nBy ${slackEsc(who)}${viaSlack ? ' from the Slack link' : ''}.${ok ? ' The evidence is frozen and monitoring has started.' : ''}`),
      ...(note ? [section(`>${slackEsc(clip(note, 600)).replace(/\n/g, '\n>')}`)] : []),
    ],
  };
}

// ── Monthly value report ──────────────────────────────────────
// The calendar month before `now`, in UTC
export function previousMonth(now = new Date()) {
  const d = new Date(now);
  const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  return { start: start.toISOString(), end: end.toISOString(), key: start.toISOString().slice(0, 7), label: start.toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }), month: start.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' }) };
}

const dayOf = (field, created) => String(field || created || '').slice(0, 10);
const inMonth = (day, m) => !!day && day >= m.start.slice(0, 10) && day < m.end.slice(0, 10);

// src: loadVaultSources() from _vault.js; entries: vaultEntriesFrom(src)
export function buildValueReport(src = {}, entries = [], month = previousMonth()) {
  const endDay = month.end.slice(0, 10);

  // Copy: Holds and Fix firsts found, and copy fixed then re-checked to Go
  let holds = 0, fixFirst = 0, fixedToGo = 0, copyChecks = 0;
  for (const r of src.copy || []) {
    const f = r.fields || {};
    if (!f.Verdict && !f.RiskScore && !f.CriticalIssues) continue;
    if (!inMonth(dayOf(f.CheckDate, r.createdTime), month)) continue;
    copyChecks++;
    const a = json(f.Analysis, {});
    const call = sendCall(a.violations || []).verdict;
    if (call === 'hold') holds++;
    else if (call === 'fix_first') fixFirst++;
    else if (a.recheckOf) fixedToGo++;
  }

  // Lists: opted-out contacts caught, and contacts that never engage on each
  // list's latest check up to the end of the month
  let leaks = 0, listChecks = 0, contactsChecked = 0;
  const latest = new Map();
  for (const r of [...(src.lists || [])].sort((a, b) => dayOf(b.fields?.CheckDate, b.createdTime).localeCompare(dayOf(a.fields?.CheckDate, a.createdTime)))) {
    const f = r.fields || {};
    const day = dayOf(f.CheckDate, r.createdTime);
    if (!day || day >= endDay) continue;
    const ins = json(f.Results, {})?.insights || null;
    if (inMonth(day, month)) { listChecks++; contactsChecked += Number(f.TotalContacts) || 0; leaks += Number(ins?.leaks?.count) || 0; }
    const name = String(f.ListName || 'Main list').trim().toLowerCase();
    if (!latest.has(name)) latest.set(name, Number(ins?.realList?.savings?.contacts) || 0);
  }
  const savings = contactSavings([...latest.values()].reduce((a, b) => a + b, 0));

  // Site guard alerts first seen this month
  let guard = 0;
  const guardTitles = [];
  for (const r of src.sweeps || []) {
    for (const a of json(r.fields?.GuardJson, {})?.alerts || []) {
      if (!inMonth(String(a.firstSeen || '').slice(0, 10), month)) continue;
      guard++;
      if (guardTitles.length < 3) guardTitles.push(`${a.title} (${r.fields.Domain})`);
    }
  }

  // Campaign sign-offs
  let sentBack = 0, approved = 0;
  for (const r of src.dossiers || []) {
    const f = r.fields || {};
    const so = json(f.SignoffJson, null);
    if (so?.status === 'returned' && inMonth(String(so.decidedAt || '').slice(0, 10), month)) sentBack++;
    if (f.ApprovedAt && inMonth(String(f.ApprovedAt).slice(0, 10), month)) approved++;
  }

  const record = entries.filter(e => e.at < month.end);
  const added = record.filter(e => e.at >= month.start);
  const sum = summarise(record);
  const caught = holds + fixFirst + sentBack;
  return {
    month: month.label, monthName: month.month, key: month.key,
    savings, caught: { total: caught, holds, fixFirst, sentBack, fixedToGo, leaks, guard, guardTitles },
    activity: { copyChecks, listChecks, contactsChecked, approved },
    record: { total: record.length, added: added.length, byReg: sum.byReg },
    hasAnything: record.length > 0,
  };
}

export function valueEmail(rep, { dashUrl } = {}) {
  const c = rep.caught;
  const parts = [];
  if (rep.savings.monthly > 0) parts.push(`£${n(rep.savings.monthly)} a month found`);
  if (c.total) parts.push(`${plural(c.total, 'risky send')} caught`);
  parts.push(`${plural(rep.record.total, 'check')} on record`);
  const subject = `${rep.monthName} on Sendwize: ${parts.join(', ')}`;

  const tile = (big, small) => `<td style="width:33%;padding:14px 10px;background:#FFF7F0;border-radius:8px;text-align:center;vertical-align:top"><div style="font-size:24px;font-weight:700;color:#111">${big}</div><div style="font-size:12px;color:#666;margin-top:4px;line-height:1.4">${small}</div></td>`;
  const tiles = `<table style="width:100%;border-collapse:separate;border-spacing:6px;margin:0 -6px 18px"><tr>${tile(`£${n(rep.savings.monthly)}`, 'a month to save on contacts who never engage')}${tile(n(c.total), `risky send${c.total === 1 ? '' : 's'} caught before ${c.total === 1 ? 'it' : 'they'} went`)}${tile(n(rep.record.total), `check${rep.record.total === 1 ? '' : 's'} on record, ${n(rep.record.added)} new this month`)}</tr></table>`;

  const li = [];
  if (rep.savings.contacts) li.push(`<b>${plural(rep.savings.contacts, 'contact')}</b> on your lists never open, click or buy. Removing them saves about <b>£${n(rep.savings.monthly)} a month</b> (£${n(rep.savings.yearly)} a year) on your email platform.`);
  if (c.holds) li.push(`<b>${plural(c.holds, 'piece')} of copy came back Hold</b>: wording that could have put a campaign at risk.`);
  if (c.fixFirst) li.push(`<b>${n(c.fixFirst)}</b> came back Fix first, with the changes to make.`);
  if (c.fixedToGo) li.push(`<b>${n(c.fixedToGo)}</b> ${c.fixedToGo === 1 ? 'was' : 'were'} fixed and re-checked to a Go.`);
  if (c.sentBack) li.push(`<b>${plural(c.sentBack, 'campaign')}</b> ${c.sentBack === 1 ? 'was' : 'were'} sent back by your approver before launch.`);
  if (c.leaks) li.push(`<b>${plural(c.leaks, 'contact')} who had unsubscribed</b> turned up on a list again and ${c.leaks === 1 ? 'was' : 'were'} caught before a send.`);
  if (c.guard) li.push(`<b>Site guard caught ${plural(c.guard, 'problem')}</b> on your website${c.guardTitles.length ? `: ${c.guardTitles.map(escHtml).join('; ')}` : ''}.`);
  if (rep.activity.approved) li.push(`<b>${plural(rep.activity.approved, 'campaign')}</b> signed off, with the copy and pages frozen as evidence.`);
  if (rep.activity.contactsChecked) li.push(`<b>${n(rep.activity.contactsChecked)}</b> contacts checked for consent across ${plural(rep.activity.listChecks, 'list check')}.`);
  const regs = Object.entries(rep.record.byReg || {}).filter(([, v]) => v).map(([k, v]) => `${k} ${n(v)}`).join(' · ');

  const body = `${tiles}`
    + (li.length ? `<ul style="margin:0 0 16px;padding-left:18px;color:#333;font-size:14px;line-height:1.6">${li.map(x => `<li style="margin:0 0 6px">${x}</li>`).join('')}</ul>` : `<p style="color:#555;font-size:14px;margin:0 0 16px">A quiet month. Run a check before your next send and it lands here next month.</p>`)
    + `<p style="color:#555;font-size:13px;margin:0">Your record now holds ${plural(rep.record.total, 'dated check')}${regs ? ` (${regs})` : ''}. If a regulator or customer ever asks, you can export it as one defence pack from the Evidence vault.</p>`;
  return {
    subject,
    html: emailLayout({
      heading: `What Sendwize did for you in ${rep.monthName}`, bodyHtml: body, ctaText: 'Open your dashboard', ctaUrl: dashUrl,
      footnote: 'Platform savings are estimates at £10 per 1,000 contacts a month, at the low end of Klaviyo and Mailchimp pricing; set your own rate in List health. Not legal advice. Turn this email off in your Sendwize settings.',
    }),
  };
}
