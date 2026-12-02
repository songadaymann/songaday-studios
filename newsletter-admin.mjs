// songaday.studio/commission/admin/newsletter: where Jonathan writes and sends his newsletter.
// It sits inside the commission admin, so commission-admin.mjs has already done the Access check
// (token and ADMIN_EMAILS) and the CSRF check (a POST must come from the admin's own origin)
// before anything here runs, and these pages use its layout and look.
//
// Pages: the list (counts of addresses by status, and every email with how its sending went),
// a new email, an email (edit while it's a draft, then read-only), its preview as it will
// arrive, the confirm step before sending (it names the count), the subscribers as CSV, and
// taking an address off by hand. No import: everyone on the list signed up and confirmed.
import { escapeHtml } from './fumble-page.mjs';
import { back, hidden, html, layout } from './commission-admin.mjs';
import { readForm, shortDate } from './commission-core.mjs';
import { NEWSLETTER_CONFIRM_DAILY_MAX, NEWSLETTER_LIMITS, NEWSLETTER_RESERVED_SLUGS, NEWSLETTER_SLUG } from './newsletter-config.mjs';
import { archivePath, cleanSubject, renderIssueEmail } from './newsletter-email.mjs';
import { confirmsInLastDay, missingTable, normalizeEmail } from './newsletter.mjs';
import { newsletterFrom, queueIssue, sendProblems, subscribedCount } from './newsletter-send.mjs';
import { sendEmail as sesSend, sesConfigured } from './ses.mjs';

const BASE = '/commission/admin/newsletter';
// Subject, address and a body of up to 100,000 characters, which can be 4 bytes each.
const FORM_MAX_BYTES = 512 * 1024;
const STATUSES = ['subscribed', 'pending', 'unsubscribed', 'bounced', 'complained'];
// A token of the right shape that matches nobody, for previews and test sends: their unsubscribe
// link shows "That link has expired" rather than taking anyone off.
const SAMPLE = { token: 'preview'.padEnd(43, '0') };

const DONE = {
  saved: 'Saved.', created: 'Saved as a draft.', test: 'Test sent to you.', sending: 'Sending. The cron sends a batch every five minutes.',
  deleted: 'Draft deleted.', unsubscribed: 'Unsubscribed.', 'not-found': 'That address isn’t on the list (or is already off it).',
  again: 'The failed ones are queued again. The cron sends a batch every five minutes.', 'none-failed': 'None of those can be sent again.'
};

const nav = (current) => `<nav class="tabs" aria-label="Newsletter">
  <a href="/commission/admin">Commissions</a>
  <a href="${BASE}"${current === 'list' ? ' aria-current="page"' : ''}>Newsletter</a>
  <a href="${BASE}/new"${current === 'new' ? ' aria-current="page"' : ''}>New email</a>
</nav>`;

const page = (request, identity, title, body, { current = '', status = 200 } = {}) =>
  html(request, layout(title, identity, `${nav(current)}\n${body}`), status);

const problem = (request, identity, text, status = 400, where = BASE) => page(request, identity, 'That didn’t work',
  `<p class="problem" role="alert">${escapeHtml(text)}</p>\n<p><a href="${escapeHtml(where)}">Go back</a></p>`, { status });

const done = (url) => {
  const key = url.searchParams.get('done');
  return DONE[key] ? `<p class="done" role="status">${escapeHtml(DONE[key])}</p>` : '';
};

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// ---- Addresses for an issue -----------------------------------------------------------------

// A web address from a subject: "Hello, December!" -> "hello-december".
export function slugFrom(subject) {
  const slug = String(subject ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return slug && !NEWSLETTER_RESERVED_SLUGS.has(slug) ? slug : 'email';
}

// The first of slug, slug-2, slug-3... that no other issue has. A long slug is cut to make room
// for the number, and the cut can end on a hyphen, which goes, so the result never has two
// hyphens in a row (NEWSLETTER_SLUG, which the public route checks, wouldn't take it).
const cut = (slug, length) => slug.slice(0, length).replace(/-+$/, '');
export async function freeSlug(db, slug, id = 0) {
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? slug : `${cut(slug, NEWSLETTER_LIMITS.slug - 5)}-${n}`;
    if (!(await db.prepare('SELECT 1 AS taken FROM newsletter_issues WHERE slug = ? AND id != ?').bind(candidate, id).first())) return candidate;
  }
  return `${cut(slug, 40)}-${Date.now()}`;
}

// What the form says, checked: { subject, slug, body } or { error }.
function readIssueForm(form) {
  const subject = cleanSubject(form.get('subject'));
  const body = String(form.get('body') ?? '').replace(/\r\n?/g, '\n');
  const slug = String(form.get('slug') ?? '').trim().toLowerCase();
  if (!subject) return { error: 'Give it a subject.' };
  if (body.length > NEWSLETTER_LIMITS.body) return { error: `That’s longer than ${NEWSLETTER_LIMITS.body.toLocaleString('en-US')} characters.` };
  if (slug && (slug.length > NEWSLETTER_LIMITS.slug || !NEWSLETTER_SLUG.test(slug) || NEWSLETTER_RESERVED_SLUGS.has(slug))) {
    return { error: 'The web address can only have lowercase letters, numbers and single hyphens.' };
  }
  return { subject, slug, body };
}

// ---- The list -------------------------------------------------------------------------------

async function overview(request, env, url, identity, now) {
  const db = env.COMMISSIONS_DB;
  const [{ results: counts }, { results: issues }] = await Promise.all([
    db.prepare('SELECT status, COUNT(*) AS count FROM newsletter_subscribers GROUP BY status').all(),
    db.prepare(`SELECT i.id, i.slug, i.subject, i.status, i.created_at, i.send_started_at, i.sent_at, i.recipient_count,
        COALESCE(SUM(d.status = 'sent'), 0) AS sent, COALESCE(SUM(d.status = 'failed'), 0) AS failed,
        COALESCE(SUM(d.status = 'skipped'), 0) AS skipped, COALESCE(SUM(d.status IN ('queued', 'sending')), 0) AS waiting
      FROM newsletter_issues i LEFT JOIN newsletter_deliveries d ON d.issue_id = i.id
      GROUP BY i.id ORDER BY i.id DESC LIMIT 200`).all()
  ]);
  const byStatus = Object.fromEntries(counts.map((row) => [row.status, row.count]));
  const problems = sendProblems(env);
  if (!String(env.NEWSLETTER_SNS_TOPIC_ARN ?? '').trim()) problems.push('Bounces and complaints aren’t reaching the list: set NEWSLETTER_SNS_TOPIC_ARN (README, “Newsletter”).');
  if (env.NEWSLETTER_SIGNUPS !== 'open') problems.push('Sign-ups are closed: /newsletter says “Sign-ups open soon” until NEWSLETTER_SIGNUPS is "open".');
  const confirms = await confirmsInLastDay(db, now);
  if (confirms >= NEWSLETTER_CONFIRM_DAILY_MAX) {
    problems.push(`${confirms} confirmation emails in the last 24 hours, the most allowed (NEWSLETTER_CONFIRM_DAILY_MAX), so new sign-ups aren’t being emailed. That many is likely a flood of fake sign-ups. It clears by itself as the hours pass.`);
  }
  const issueLine = (issue) => {
    const when = issue.status === 'draft' ? `draft, started ${shortDate(issue.created_at, now)}`
      : issue.status === 'sending' ? `sending since ${shortDate(issue.send_started_at, now)}: ${issue.sent} sent, ${issue.waiting} waiting`
        : `sent ${shortDate(issue.sent_at ?? issue.send_started_at, now)} to ${issue.sent}`;
    const extra = issue.status === 'draft' ? '' : [issue.failed ? `${issue.failed} failed` : '', issue.skipped ? `${issue.skipped} skipped` : ''].filter(Boolean).join(', ');
    return `  <li><a href="${BASE}/${issue.id}">${escapeHtml(issue.subject)}</a> · ${escapeHtml(when)}${extra ? ` · ${escapeHtml(extra)}` : ''}</li>`;
  };
  return page(request, identity, 'Newsletter', `<h1>Newsletter</h1>
${done(url)}${problems.map((text) => `<p class="problem">${escapeHtml(text)}</p>`).join('\n')}
<ul class="stats">
${STATUSES.map((status) => `  <li>${status[0].toUpperCase()}${status.slice(1)} ${byStatus[status] ?? 0}</li>`).join('\n')}
</ul>
<p><a class="button" href="${BASE}/new">New email</a> <a class="button quiet" href="${BASE}/subscribers.csv">Download the list (CSV)</a></p>
<h2>Emails</h2>
${issues.length ? `<ul>\n${issues.map(issueLine).join('\n')}\n</ul>` : '<p>None yet.</p>'}
<h2>Take an address off</h2>
<form class="search" method="post" action="${BASE}/unsubscribe?again"><label>Email <span>For someone who asks by reply. They can sign up again later.</span><input type="email" name="email" maxlength="${NEWSLETTER_LIMITS.email}" required></label><button type="submit" class="quiet">Unsubscribe</button></form>`, { current: 'list' });
}

// ---- One email ------------------------------------------------------------------------------

function issueForm(action, issue = {}, { error = '' } = {}) {
  return `${error ? `<p class="problem" role="alert">${escapeHtml(error)}</p>\n` : ''}<form class="panel" method="post" action="${action}?again">
  <label>Subject<input type="text" name="subject" maxlength="${NEWSLETTER_LIMITS.subject}" required value="${escapeHtml(issue.subject ?? '')}"></label>
  <label>Web address <span>songaday.studio/newsletter/… Leave it empty to make one from the subject.</span><input type="text" name="slug" maxlength="${NEWSLETTER_LIMITS.slug}" value="${escapeHtml(issue.slug ?? '')}"></label>
  <label>Email <span>A blank line between paragraphs. [words](https://…) makes a link, **words** bold, and https addresses become links.</span><textarea name="body" rows="20">${escapeHtml(issue.body_text ?? '')}</textarea></label>
  <div class="actions">
    <button type="submit" name="action" value="save">Save</button>
    ${issue.id ? '<button type="submit" name="action" value="test" class="quiet">Save and send a test to me</button>' : ''}
  </div>
</form>`;
}

const loadIssue = (db, id) => db.prepare('SELECT * FROM newsletter_issues WHERE id = ?').bind(id).first();

async function newPage(request, identity) {
  return page(request, identity, 'New email', `<h1>New email</h1>\n${issueForm(`${BASE}/new`)}`, { current: 'new' });
}

async function create(request, env, identity, now) {
  const { form, status, error } = await readForm(request, FORM_MAX_BYTES);
  if (!form) return problem(request, identity, error, status, `${BASE}/new`);
  const fields = readIssueForm(form);
  if (fields.error) return page(request, identity, 'New email', `<h1>New email</h1>\n${issueForm(`${BASE}/new`, { subject: form.get('subject'), slug: form.get('slug'), body_text: form.get('body') }, fields)}`, { current: 'new', status: 400 });
  const db = env.COMMISSIONS_DB;
  const slug = await freeSlug(db, fields.slug || slugFrom(fields.subject));
  const at = now.toISOString();
  const row = await db.prepare(`INSERT INTO newsletter_issues (slug, subject, body_text, status, created_at, updated_at)
    VALUES (?, ?, ?, 'draft', ?, ?) RETURNING id`).bind(slug, fields.subject, fields.body, at, at).first();
  return back(`${BASE}/${row.id}?done=created`);
}

async function issuePage(request, env, url, identity, now, id) {
  const db = env.COMMISSIONS_DB;
  const issue = await loadIssue(db, id);
  if (!issue) return problem(request, identity, 'There’s no email with that number.', 404);
  const preview = renderIssueEmail(env, issue, SAMPLE, { preview: true });
  const textPart = `<h2>As plain text</h2>\n<pre>${escapeHtml(preview.text)}</pre>`;
  if (issue.status === 'draft') {
    const count = await subscribedCount(db);
    return page(request, identity, issue.subject, `<h1>${escapeHtml(issue.subject)}</h1>
${done(url)}<p class="meta">Draft · <a href="${BASE}/${id}/preview">See it as it will arrive</a></p>
${issueForm(`${BASE}/${id}`, issue)}
<div class="actions">
  <a class="button" href="${BASE}/${id}/send">Send to the list (${plural(count, 'subscriber')})…</a>
  <form method="post" action="${BASE}/${id}?again">${hidden('action', 'delete')}<button type="submit" class="quiet">Delete draft</button></form>
</div>
${textPart}`);
  }
  const { results } = await db.prepare('SELECT status, COUNT(*) AS count FROM newsletter_deliveries WHERE issue_id = ? GROUP BY status').bind(id).all();
  const counts = Object.fromEntries(results.map((row) => [row.status, row.count]));
  const { results: errors } = await db.prepare(`SELECT last_error, COUNT(*) AS count FROM newsletter_deliveries
    WHERE issue_id = ? AND status = 'failed' GROUP BY last_error ORDER BY count DESC LIMIT 10`).bind(id).all();
  // A run that stopped (paused account, bad keys) leaves its reason on the rows it put back.
  const held = await db.prepare(`SELECT last_error FROM newsletter_deliveries
    WHERE issue_id = ? AND status = 'queued' AND last_error IS NOT NULL LIMIT 1`).bind(id).first('last_error');
  // Failed rows whose address is still on the list can go again, once whatever SES said is fixed
  // (the sandbox refusing a real list, say).
  const retryable = counts.failed ? await db.prepare(`SELECT COUNT(*) AS count FROM newsletter_deliveries d
    JOIN newsletter_subscribers s ON s.id = d.subscriber_id WHERE d.issue_id = ? AND d.status = 'failed' AND s.status = 'subscribed'`).bind(id).first('count') : 0;
  return page(request, identity, issue.subject, `<h1>${escapeHtml(issue.subject)}</h1>
${done(url)}<p class="meta">${issue.status === 'sent' ? `Sent ${escapeHtml(shortDate(issue.sent_at, now))}` : `Sending since ${escapeHtml(shortDate(issue.send_started_at, now))}`} · <a href="${escapeHtml(archivePath(issue.slug))}">On the web</a> · <a href="${BASE}/${id}/preview">As it arrived</a></p>
<ul class="stats">
  <li>To ${issue.recipient_count ?? 0}</li>
  <li>Sent ${counts.sent ?? 0}</li>
  <li>Waiting ${(counts.queued ?? 0) + (counts.sending ?? 0)}</li>
  <li${counts.failed ? ' class="alert"' : ''}>Failed ${counts.failed ?? 0}</li>
  <li>Skipped (left the list first) ${counts.skipped ?? 0}</li>
</ul>
${held ? `<p class="problem">Waiting because Amazon SES said ${escapeHtml(held)}. It goes on by itself once that’s fixed.</p>` : ''}
${errors.length ? `<p>Why some failed: ${errors.map((row) => `${escapeHtml(row.last_error ?? 'unknown')} (${row.count})`).join(', ')}</p>` : ''}
${retryable ? `<form method="post" action="${BASE}/${id}?again">${hidden('action', 'retry-failed')}<button type="submit" class="quiet">Send again to the ${retryable} that failed</button></form>` : ''}
${textPart}`);
}

async function previewPage(request, env, identity, id) {
  const issue = await loadIssue(env.COMMISSIONS_DB, id);
  if (!issue) return problem(request, identity, 'There’s no email with that number.', 404);
  return html(request, renderIssueEmail(env, issue, SAMPLE, { preview: true }).html);
}

// The step before sending, which names how many it goes to. The count goes with the button, and
// Send refuses if the list has changed since, so what he confirmed is what happens.
async function sendPage(request, env, identity, id, { note = '' } = {}) {
  const db = env.COMMISSIONS_DB;
  const issue = await loadIssue(db, id);
  if (!issue) return problem(request, identity, 'There’s no email with that number.', 404);
  if (issue.status !== 'draft') return back(`${BASE}/${id}`);
  const count = await subscribedCount(db);
  const problems = sendProblems(env);
  const blocked = problems.length || !count;
  return page(request, identity, 'Send', `<h1>Send “${escapeHtml(issue.subject)}”</h1>
${note ? `<p class="problem" role="alert">${escapeHtml(note)}</p>\n` : ''}${problems.map((text) => `<p class="problem">${escapeHtml(text)}</p>`).join('\n')}
${!count ? '<p class="problem">Nobody has confirmed a sign-up yet, so there’s nobody to send to.</p>' : ''}
<p>It goes to ${plural(count, 'subscriber')} from ${escapeHtml(newsletterFrom(env))}, a batch every five minutes. Its web page, songaday.studio${escapeHtml(archivePath(issue.slug))}, goes up when sending starts. Once it starts, it can’t be changed or stopped.</p>
<p><a href="${BASE}/${id}/preview">See it as it will arrive</a></p>
<div class="actions">
  ${blocked ? '' : `<form method="post" action="${BASE}/${id}?again">${hidden('action', 'send')}${hidden('count', String(count))}<button type="submit" class="danger">Send to ${plural(count, 'subscriber')}</button></form>`}
  <a class="button quiet" href="${BASE}/${id}">Not yet</a>
</div>`, { status: note ? 409 : 200 });
}

// A test goes to COMMISSION_NOTIFY_TO, through SES when it's set up (so it arrives the way the
// list's will), otherwise through the Email Service binding the commission emails use. It's
// made like a preview: a missing postal address shows as a marker rather than stopping it.
async function sendTest(env, issue) {
  const to = String(env.COMMISSION_NOTIFY_TO ?? '').trim();
  if (!to) return 'Set COMMISSION_NOTIFY_TO (a secret) to get test emails.';
  const message = renderIssueEmail(env, issue, SAMPLE, { preview: true });
  const subject = `[Test] ${message.subject}`;
  if (sesConfigured(env) && String(env.NEWSLETTER_FROM_EMAIL ?? '').trim()) {
    const outcome = await sesSend(env, {
      to, from: newsletterFrom(env), replyTo: env.COMMISSION_REPLY_TO || undefined, subject, text: message.text, html: message.html, headers: message.headers
    });
    return outcome.ok ? null : `Amazon SES didn’t take it: ${String(outcome.error).slice(0, 300)}`;
  }
  if (!env.COMMISSION_EMAIL || !env.COMMISSION_FROM_EMAIL) return 'No way to send email here: Amazon SES isn’t set up, and neither is the COMMISSION_EMAIL binding.';
  try {
    await env.COMMISSION_EMAIL.send({
      to, from: { email: env.COMMISSION_FROM_EMAIL, name: env.COMMISSION_FROM_NAME || 'Jonathan Mann' },
      ...(env.COMMISSION_REPLY_TO ? { replyTo: env.COMMISSION_REPLY_TO } : {}),
      subject, text: message.text, html: message.html
    });
    return null;
  } catch (error) {
    return `The email didn’t go out (${typeof error?.code === 'string' ? error.code.slice(0, 64) : 'unknown'}).`;
  }
}

async function act(request, env, identity, now, id) {
  const db = env.COMMISSIONS_DB;
  const { form, status, error } = await readForm(request, FORM_MAX_BYTES);
  if (!form) return problem(request, identity, error, status, `${BASE}/${id}`);
  const issue = await loadIssue(db, id);
  if (!issue) return problem(request, identity, 'There’s no email with that number.', 404);
  const action = String(form.get('action') ?? '');
  if (action === 'retry-failed') return retryFailed(db, issue);
  if (issue.status !== 'draft') return problem(request, identity, 'That email has gone out, so it can’t be changed.', 409, `${BASE}/${id}`);

  if (action === 'save' || action === 'test') {
    const fields = readIssueForm(form);
    if (fields.error) {
      return page(request, identity, issue.subject, `<h1>${escapeHtml(issue.subject)}</h1>\n${issueForm(`${BASE}/${id}`, { id, subject: form.get('subject'), slug: form.get('slug'), body_text: form.get('body') }, fields)}`, { status: 400 });
    }
    const slug = fields.slug ? fields.slug : issue.slug;
    if (await db.prepare('SELECT 1 AS taken FROM newsletter_issues WHERE slug = ? AND id != ?').bind(slug, id).first()) {
      return page(request, identity, issue.subject, `<h1>${escapeHtml(issue.subject)}</h1>\n${issueForm(`${BASE}/${id}`, { id, subject: fields.subject, slug, body_text: fields.body }, { error: 'Another email has that web address.' })}`, { status: 409 });
    }
    const saved = await db.prepare(`UPDATE newsletter_issues SET subject = ?, slug = ?, body_text = ?, updated_at = ?
      WHERE id = ? AND status = 'draft' RETURNING *`).bind(fields.subject, slug, fields.body, now.toISOString(), id).first();
    if (!saved) return problem(request, identity, 'That email has gone out, so it can’t be changed.', 409, `${BASE}/${id}`);
    if (action === 'test') {
      const failed = await sendTest(env, saved);
      if (failed) return problem(request, identity, `Saved, but the test didn’t go: ${failed}`, 502, `${BASE}/${id}`);
      return back(`${BASE}/${id}?done=test`);
    }
    return back(`${BASE}/${id}?done=saved`);
  }
  if (action === 'delete') {
    await db.batch([
      db.prepare('DELETE FROM newsletter_deliveries WHERE issue_id = ? AND (SELECT status FROM newsletter_issues WHERE id = ?) = \'draft\'').bind(id, id),
      db.prepare("DELETE FROM newsletter_issues WHERE id = ? AND status = 'draft'").bind(id)
    ]);
    return back(`${BASE}?done=deleted`);
  }
  if (action === 'send') {
    const count = await subscribedCount(db);
    if (String(form.get('count') ?? '') !== String(count)) {
      return sendPage(request, env, identity, id, { note: `The list has changed: it’s ${plural(count, 'subscriber')} now. Check and press Send again.` });
    }
    const outcome = await queueIssue(env, id, { now });
    if (outcome.problem) return problem(request, identity, outcome.problem, 409, `${BASE}/${id}/send`);
    return back(`${BASE}/${id}?done=sending`);
  }
  return problem(request, identity, 'That button isn’t one I know.', 400, `${BASE}/${id}`);
}

// Puts an issue's failed emails back in the queue, for addresses still on the list, with their
// tries back, and the issue back to 'sending' so the cron picks them up. For when every address
// failed the same way (the SES sandbox, a setting fixed since): without this, the issue would
// stay 'sent' to nobody. Someone who has left the list meanwhile stays failed.
async function retryFailed(db, issue) {
  if (issue.status === 'draft') return back(`${BASE}/${issue.id}`);
  const [requeued] = await db.batch([
    db.prepare(`UPDATE newsletter_deliveries SET status = 'queued', attempts = 0, last_error = NULL, claim_id = NULL, claimed_at = NULL
      WHERE issue_id = ? AND status = 'failed'
        AND subscriber_id IN (SELECT id FROM newsletter_subscribers WHERE status = 'subscribed') RETURNING subscriber_id`).bind(issue.id),
    db.prepare(`UPDATE newsletter_issues SET status = 'sending', sent_at = NULL
      WHERE id = ? AND status IN ('sending', 'sent')
        AND EXISTS (SELECT 1 FROM newsletter_deliveries WHERE issue_id = ? AND status = 'queued')`).bind(issue.id, issue.id)
  ]);
  const count = requeued.results?.length ?? 0;
  if (count) console.log('newsletter retry failed', issue.id, count);
  return back(`${BASE}/${issue.id}?done=${count ? 'again' : 'none-failed'}`);
}

// ---- The list as a file, and taking someone off ---------------------------------------------

// A cell, quoted when it needs to be, and never starting with a character a spreadsheet would
// read as a formula.
const csvCell = (value) => {
  let cell = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
};

async function exportCsv(request, env, now) {
  const { results } = await env.COMMISSIONS_DB.prepare(`SELECT email, status, created_at, confirmed_at, unsubscribed_at
    FROM newsletter_subscribers ORDER BY id`).all();
  const columns = ['email', 'status', 'created_at', 'confirmed_at', 'unsubscribed_at'];
  const body = [columns.join(','), ...results.map((row) => columns.map((name) => csvCell(row[name])).join(','))].join('\r\n') + '\r\n';
  return new Response(request.method === 'HEAD' ? null : body, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="newsletter-${now.toISOString().slice(0, 10)}.csv"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow'
    }
  });
}

async function unsubscribeByHand(request, env, identity, now) {
  const { form, status, error } = await readForm(request, 4096);
  if (!form) return problem(request, identity, error, status);
  const email = normalizeEmail(form.get('email'));
  if (!email) return problem(request, identity, 'That email address doesn’t look right.');
  const row = await env.COMMISSIONS_DB.prepare(`UPDATE newsletter_subscribers SET status = 'unsubscribed', unsubscribed_at = ?
    WHERE email = ? AND status IN ('pending', 'subscribed') RETURNING id`).bind(now.toISOString(), email).first();
  if (row) console.log('newsletter unsubscribed by hand', row.id);
  return back(`${BASE}?done=${row ? 'unsubscribed' : 'not-found'}`);
}

// ---- Routing --------------------------------------------------------------------------------

// Everything under /commission/admin/newsletter, after commission-admin.mjs's Access and Origin
// checks. Returns a Response.
export async function newsletterAdmin(request, env, url, ctx, identity, now) {
  try {
    return await route(request, env, url, ctx, identity, now);
  } catch (error) {
    // Deployed before migration 0007 was applied: say so rather than fail.
    if (!missingTable(error)) throw error;
    return problem(request, identity, 'The newsletter’s tables aren’t in the database yet. Apply migration 0007: npx wrangler d1 migrations apply songaday-commissions --remote (README, “Newsletter”).', 503, '/commission/admin');
  }
}

async function route(request, env, url, ctx, identity, now) {
  const path = url.pathname;
  const method = request.method;
  const read = method === 'GET' || method === 'HEAD';
  const notAllowed = (allow) => new Response(null, { status: 405, headers: { Allow: allow, 'Cache-Control': 'no-store' } });
  if (path === BASE || path === `${BASE}/`) return read ? overview(request, env, url, identity, now) : notAllowed('GET, HEAD');
  if (path === `${BASE}/new`) {
    if (read) return newPage(request, identity);
    if (method === 'POST') return create(request, env, identity, now);
    return notAllowed('GET, HEAD, POST');
  }
  if (path === `${BASE}/subscribers.csv`) return read ? exportCsv(request, env, now) : notAllowed('GET, HEAD');
  if (path === `${BASE}/unsubscribe`) return method === 'POST' ? unsubscribeByHand(request, env, identity, now) : notAllowed('POST');
  const match = /^\/commission\/admin\/newsletter\/([1-9]\d{0,9})(?:\/(preview|send))?$/.exec(path);
  if (!match) return problem(request, identity, 'There’s nothing here.', 404);
  const id = Number(match[1]);
  if (match[2] === 'preview') return read ? previewPage(request, env, identity, id) : notAllowed('GET, HEAD');
  if (match[2] === 'send') return read ? sendPage(request, env, identity, id) : notAllowed('GET, HEAD');
  if (read) return issuePage(request, env, url, identity, now, id);
  if (method === 'POST') return act(request, env, identity, now, id);
  return notAllowed('GET, HEAD, POST');
}
