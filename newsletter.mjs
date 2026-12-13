// songaday.studio/newsletter: Jonathan's own mailing list, so he can email the people who want
// to hear from him without a mailing-list company in between. Double opt-in: someone types their
// address on /newsletter, gets a confirmation email (newsletter-email.mjs), and is on the list
// once they press Confirm on the page it links to. Every issue carries an unsubscribe link and
// the List-Unsubscribe headers, and both work with one press.
//
// Addresses and issues are in the commissions D1 database (COMMISSIONS_DB, tables in
// commission-migrations/0007_newsletter.sql). Jonathan writes and sends issues on
// /commission/admin/newsletter; the */5 cron sends them through Amazon SES. See README.md,
// "Newsletter".
//
// Nothing here ever says whether an address is on the list: signing up answers the same way
// for a new address, a pending one, one already subscribed and one that bounced.
import { isHuman } from './turnstile.mjs';
import { confirmSnsSubscription, parseSesNotification, verifySnsMessage } from './sns.mjs';
import { later, newYorkDate, visitorKey } from './commission-core.mjs';
import { escapeHtml } from './fumble-page.mjs';
import {
  NEWSLETTER_ARCHIVE_LIST, NEWSLETTER_CONFIRM_DAILY_MAX, NEWSLETTER_CONFIRM_DAYS, NEWSLETTER_CONFIRM_MAX_SENDS, NEWSLETTER_FORM_MAX_BYTES, NEWSLETTER_LIMITS,
  NEWSLETTER_RESEND_MINUTES, NEWSLETTER_RESERVED_SLUGS, NEWSLETTER_SIGNUP_COPY, NEWSLETTER_SLUG
} from './newsletter-config.mjs';
import { renderIssueBody, sendConfirmEmail } from './newsletter-email.mjs';

// ---- Tokens and addresses -------------------------------------------------------------------

// 32 random bytes, base64url (43 characters). It's only ever in a query string (?t=), which the
// Worker doesn't lowercase, so unlike the commission tokens it needn't be hex.
export function newSubscriberToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export const SUBSCRIBER_TOKEN = /^[A-Za-z0-9_-]{43}$/;

// One plain address, as the commission form takes them: no commas, brackets or spaces, so it can
// only ever name one recipient, and printable ASCII only.
const EMAIL = /^[^\s@,;:<>()[\]"'\\]+@[^\s@,;:<>()[\]"'\\]+\.[^\s@,;:<>()[\]"'\\.]+$/;

// The address as it's stored (lowercase, trimmed), or null when it isn't one.
export function normalizeEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  if (!email || email.length > NEWSLETTER_LIMITS.email || !EMAIL.test(email) || !/^[\x21-\x7e]+$/.test(email)) return null;
  return email;
}

// Where someone signed up, from the form's hidden field: a short name, or 'web'.
const cleanSource = (value) => {
  const source = String(value ?? '').trim().toLowerCase();
  return /^[a-z0-9-]{1,40}$/.test(source) ? source : 'web';
};

const minutesAgo = (now, minutes) => new Date(now.getTime() - minutes * 60_000).toISOString();
// A pending link made before this has expired.
export const confirmCutoff = (now) => minutesAgo(now, NEWSLETTER_CONFIRM_DAYS * 24 * 60);

// ---- Signing up -----------------------------------------------------------------------------

// Puts an address on the list as pending, or back on it (after unsubscribing) as pending, and
// claims a confirmation email when one is due. Returns the row to email
// ({ id, email, token, confirm_sent_at, previous }) or null. One batch, one transaction, so two
// sign-ups at once can't both claim the email.
//
// An address keeps its token for good. Mail programs keep the List-Unsubscribe link of every
// email someone was sent, and that link has to keep working (CAN-SPAM wants 30 days at least),
// even for someone who unsubscribed and came back. The token never reached anyone but the
// address itself, so there's nothing to gain by changing it.
//
// - New: pending, new token, email.
// - Pending: emailed again unless one went in the last NEWSLETTER_RESEND_MINUTES or this link has
//   had NEWSLETTER_CONFIRM_MAX_SENDS. Once a link has expired, its count starts again.
// - Subscribed: nothing.
// - Unsubscribed: pending again, so they confirm again.
// - Bounced or complained: nothing, ever.
// - Past NEWSLETTER_CONFIRM_DAILY_MAX confirmation emails in 24 hours across the list: saved as
//   above, but nothing is emailed (see newsletter-config.mjs).
export async function subscribeAddress(env, email, { source = 'web', now = new Date() } = {}) {
  const db = env.COMMISSIONS_DB;
  const at = now.toISOString();
  const dayAgo = minutesAgo(now, 24 * 60);
  const [, , , before, recent, claimed] = await db.batch([
    db.prepare(`INSERT INTO newsletter_subscribers (email, status, token, source, created_at)
      VALUES (?, 'pending', ?, ?, ?) ON CONFLICT (email) DO NOTHING`).bind(email, newSubscriberToken(), source, at),
    db.prepare(`UPDATE newsletter_subscribers SET status = 'pending', source = ?, confirm_sends = 0,
      confirm_sent_at = NULL, confirmed_at = NULL, unsubscribed_at = NULL WHERE email = ? AND status = 'unsubscribed'`)
      .bind(source, email),
    db.prepare(`UPDATE newsletter_subscribers SET confirm_sends = 0 WHERE email = ? AND status = 'pending'
      AND confirm_sent_at IS NOT NULL AND confirm_sent_at < ?`).bind(email, confirmCutoff(now)),
    db.prepare('SELECT confirm_sent_at FROM newsletter_subscribers WHERE email = ?').bind(email),
    db.prepare('SELECT COUNT(*) AS count FROM newsletter_subscribers WHERE confirm_sent_at >= ?').bind(dayAgo),
    db.prepare(`UPDATE newsletter_subscribers SET confirm_sent_at = ?, confirm_sends = confirm_sends + 1
      WHERE email = ? AND status = 'pending' AND (confirm_sent_at IS NULL OR confirm_sent_at < ?) AND confirm_sends < ?
        AND (SELECT COUNT(*) FROM newsletter_subscribers WHERE confirm_sent_at >= ?) < ?
      RETURNING id, email, token, confirm_sent_at`)
      .bind(at, email, minutesAgo(now, NEWSLETTER_RESEND_MINUTES), NEWSLETTER_CONFIRM_MAX_SENDS, dayAgo, NEWSLETTER_CONFIRM_DAILY_MAX)
  ]);
  const row = claimed.results?.[0];
  if (!row && (recent.results?.[0]?.count ?? 0) >= NEWSLETTER_CONFIRM_DAILY_MAX) console.log('newsletter confirm cap reached');
  return row ? { ...row, previous: before.results?.[0]?.confirm_sent_at ?? null } : null;
}

// Addresses sent a confirmation email in the last 24 hours, for the admin's warning.
export const confirmsInLastDay = (db, now = new Date()) =>
  db.prepare('SELECT COUNT(*) AS count FROM newsletter_subscribers WHERE confirm_sent_at >= ?').bind(minutesAgo(now, 24 * 60)).first('count');

// Sends the claimed confirmation email. When it doesn't go out, the claim is undone (the time
// and count put back), so the next sign-up can try again and an earlier link keeps its expiry.
export async function deliverConfirmation(env, row) {
  const outcome = await sendConfirmEmail(env, row);
  if (outcome.sent) {
    console.log('newsletter confirm email', row.id);
    return outcome;
  }
  console.log('newsletter confirm email', row.id, outcome.code);
  await env.COMMISSIONS_DB.prepare(`UPDATE newsletter_subscribers SET confirm_sent_at = ?, confirm_sends = MAX(confirm_sends - 1, 0)
    WHERE id = ? AND confirm_sent_at = ?`).bind(row.previous, row.id, row.confirm_sent_at).run();
  return outcome;
}

// ---- Responses ------------------------------------------------------------------------------

// The sign-up page and each issue's page.
const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-cache',
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "frame-ancestors 'none'"
};

// Pages reached by a link with a token in it: never cached or indexed. same-origin, not
// no-referrer: under no-referrer browsers send "Origin: null" on the page's own form posts,
// which the Origin check below would refuse. The token never leaves the site either way.
const TOKEN_HEADERS = { ...PAGE_HEADERS, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' };

// Only for the bare shell below, which has no CSP meta tag.
const BARE_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

// Without a build (wrangler dev before node build-production.mjs, or tests), the pages fall back
// to a bare document with the same slot, so every flow still works.
export const BARE_NEWSLETTER_SHELL = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mailing list · Song A Day Studio</title>
</head>
<body>
<main id="main"><!--newsletter:main--></main>
</body>
</html>
`;

// The built shell's share tags are the sign-up page's. An issue's page gets its own title and
// address in them (`url`), so a shared issue shows its subject; other pages keep the sign-up's.
export function fillNewsletterShell(shell, { title, main, url = null }) {
  let html = shell.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtml(title)}</title>`);
  if (url) {
    html = html.replace(/<meta property="og:title" content="[^"]*">/, () => `<meta property="og:title" content="${escapeHtml(title)}">`)
      .replace(/<meta property="og:url" content="[^"]*">/, () => `<meta property="og:url" content="${escapeHtml(url)}">`);
  }
  return html.replace('<!--newsletter:main-->', () => main);
}

// The built shell through the assets binding, as commission.mjs fetches its own (/newsletter/shell,
// not shell.html, which the default html_handling answers with a redirect).
async function shell(env, url, headers) {
  try {
    const response = await env.ASSETS?.fetch(new Request(new URL('/newsletter/shell', url)));
    if (response?.ok && response.headers.get('Content-Type')?.includes('text/html')) return { html: await response.text(), headers };
  } catch {
    // fall through to the bare shell
  }
  return { html: BARE_NEWSLETTER_SHELL, headers: { ...headers, 'Content-Security-Policy': BARE_CSP } };
}

async function page(request, env, url, { title, main, shareUrl = null }, { status = 200, headers = PAGE_HEADERS } = {}) {
  const built = await shell(env, url, headers);
  const html = fillNewsletterShell(built.html, { title: `${title} · Song A Day Studio`, main, url: shareUrl });
  return new Response(request.method === 'HEAD' ? null : html, { status, headers: built.headers });
}

const redirect = (location) => new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });
const notAllowed = (allow) => new Response(null, { status: 405, headers: { Allow: allow, 'Cache-Control': 'no-store' } });

const SIGN_UP_LINK = '<p><a href="/newsletter">Sign up for my emails</a></p>';

// A link with a token that's wrong, or a pending one that's expired. Both look the same.
const badLink = (request, env, url) => page(request, env, url, {
  title: 'That link has expired',
  main: `<h1>That link has expired</h1>\n<p class="commission-lead">Sign up again and I’ll send you a new one.</p>\n${SIGN_UP_LINK}`
}, { status: 404, headers: TOKEN_HEADERS });

// "December 1, 2026", in New York.
const longDate = (iso) => iso ? new Date(`${newYorkDate(iso)}T12:00:00Z`).toLocaleDateString('en-US', {
  timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric'
}) : '';

// A POST body as form data, at most `max` bytes. Content-Length isn't required: mail providers'
// one-click unsubscribe posts may come chunked. The body is read up to the limit and no further.
// Takes urlencoded and multipart bodies (RFC 8058 allows either), and a bare
// "List-Unsubscribe=One-Click" with no Content-Type. Returns { form } or { status }.
export async function readSmallForm(request, max = NEWSLETTER_FORM_MAX_BYTES) {
  const { bytes, status } = await readSmallBody(request, max);
  if (!bytes) return { status };
  const type = request.headers.get('Content-Type') ?? '';
  try {
    if (/^multipart\/form-data/i.test(type)) return { form: await new Response(bytes, { headers: { 'Content-Type': type } }).formData() };
    const params = new URLSearchParams(new TextDecoder().decode(bytes));
    const form = new FormData();
    for (const [name, value] of params) form.append(name, value);
    return { form };
  } catch {
    return { status: 400 };
  }
}

// A POST body's bytes, at most `max`, read no further than that. Returns { bytes } or { status }.
async function readSmallBody(request, max) {
  const length = request.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > max)) return { status: 413 };
  const chunks = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return { status: 413 };
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

// A form on these pages posted from these pages. Browsers send Origin on every form POST.
const sameOrigin = (request, url) => request.headers.get('Origin') === url.origin;

// ---- The sign-up page -----------------------------------------------------------------------

// Open when NEWSLETTER_SIGNUPS is "open" and the database and Turnstile are there.
function closedReason(env) {
  if (env.NEWSLETTER_SIGNUPS !== 'open') return 'Sign-ups open soon.';
  if (!env.COMMISSIONS_DB || !env.TURNSTILE_SECRET_KEY) return 'Sign-ups are closed right now. Try again later.';
  return null;
}

// The newsletter's tables come with migration 0007, which is applied by hand (README,
// "Newsletter"). A deploy can go out before it is, so the public pages read through this: a
// missing table is treated as no issues, and the page still answers.
export const missingTable = (error) => /no such table/i.test(String(error?.message ?? error));

async function readIssues(query) {
  try {
    return await query();
  } catch (error) {
    if (!missingTable(error)) throw error;
    console.log('newsletter tables missing: apply migration 0007');
    return null;
  }
}

// Sent issues, newest first: { slug, subject, send_started_at }.
async function sentIssues(env) {
  if (!env.COMMISSIONS_DB) return [];
  const answer = await readIssues(() => env.COMMISSIONS_DB.prepare(`SELECT slug, subject, send_started_at FROM newsletter_issues
    WHERE status IN ('sending', 'sent') ORDER BY send_started_at DESC, id DESC LIMIT ?`).bind(NEWSLETTER_ARCHIVE_LIST).all());
  return answer?.results ?? [];
}

const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
const SENT_NOTE = 'Check your email to confirm. If it isn’t there in a few minutes, look in spam.';

function renderSignupForm({ siteKey, email = '', links = false }) {
  // The callbacks are newsletter-page.js's, which holds a press until Turnstile has its token.
  return `<form class="commission-form" method="post" action="/newsletter/subscribe${links ? '?from=links' : ''}" data-newsletter>
  <label for="n-email">Your email</label>
  <input id="n-email" type="email" name="email" maxlength="${NEWSLETTER_LIMITS.email}" required autocomplete="email"${links ? ' placeholder="Your email"' : ''} value="${escapeHtml(email)}">
  <input class="commission-trap" type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
  <div class="cf-turnstile" data-sitekey="${escapeHtml(siteKey ?? '')}" data-action="newsletter" data-theme="dark" data-appearance="interaction-only"${links ? ' data-size="compact"' : ''} data-callback="newsletterChecked" data-expired-callback="newsletterExpired" data-error-callback="newsletterError"></div>
  <noscript><p class="commission-status">This form needs JavaScript for its check that you’re human.</p></noscript>
  <button type="submit">Sign up</button>
  <p class="commission-status" data-status role="status" aria-live="polite"></p>
</form>`;
}

export function renderLinksSignup(env, url) {
  if (closedReason(env)) return null;
  const content = url.searchParams.get('newsletter') === 'sent'
    ? `<p class="link-signup-note" role="status">${escapeHtml(SENT_NOTE)}</p>`
    : `${renderSignupForm({ siteKey: env.TURNSTILE_SITE_KEY, links: true })}
<script src="/links/newsletter-page.js" defer></script>
<script src="${TURNSTILE_SCRIPT}" defer></script>`;
  return `<section class="link-signup" aria-labelledby="link-signup-title">
  <h2 id="link-signup-title">Mailing list</h2>
  <p>${escapeHtml(NEWSLETTER_SIGNUP_COPY)}</p>
  ${content}
</section>`;
}

export function renderSignupPage({ siteKey, closed = null, note = '', error = '', email = '', issues = [] }) {
  const form = closed ? `<p class="commission-closed">${escapeHtml(closed)}</p>` : `${renderSignupForm({ siteKey, email })}
<script src="${TURNSTILE_SCRIPT}" async defer></script>`;
  const past = issues.length ? `
<h2 id="past-title">Past emails</h2>
<ul class="commission-list" aria-labelledby="past-title">
${issues.map((issue) => `  <li><a href="/newsletter/${escapeHtml(issue.slug)}">${escapeHtml(issue.subject)}</a>${issue.send_started_at ? `, ${escapeHtml(longDate(issue.send_started_at))}` : ''}</li>`).join('\n')}
</ul>` : '';
  return {
    title: 'Mailing list',
    main: `<h1>mailing list</h1>
<p class="commission-lead">${escapeHtml(NEWSLETTER_SIGNUP_COPY)}</p>
${note ? `<p class="commission-note" role="status">${escapeHtml(note)}</p>\n` : ''}${error ? `<p class="commission-error" role="alert">${escapeHtml(error)}</p>\n` : ''}${form}${past}`
  };
}

async function signupPage(request, env, url, { status = 200, error = '', email = '' } = {}) {
  const content = renderSignupPage({
    siteKey: env.TURNSTILE_SITE_KEY, closed: closedReason(env), error, email,
    note: url.searchParams.has('sent') && !error ? SENT_NOTE : '', issues: await sentIssues(env)
  });
  return page(request, env, url, content, { status });
}

async function subscribe(request, env, url, ctx) {
  // A problem shows the page again with the address they typed; a success goes back to the page
  // with a note. Every outcome for a real address is that same success.
  const again = (status, error, email = '') => signupPage(request, env, url, { status, error, email });
  const links = url.searchParams.get('from') === 'links';
  const done = () => redirect(links ? '/links/?newsletter=sent#mailing-list' : '/newsletter?sent');

  const closed = closedReason(env);
  if (closed) return again(503, closed);
  const { form, status } = await readSmallForm(request);
  if (!form) return again(status, status === 413 ? 'That’s too much to send.' : 'That didn’t come through. Try again.');
  // Bots fill in every field, including this one people can't see.
  if (form.get('website')) return done();
  const typed = String(form.get('email') ?? '').slice(0, 1000);
  const email = normalizeEmail(typed);
  if (!email) return again(400, 'That email address doesn’t look right. Give one address.', typed.trim());

  if (env.NEWSLETTER_LIMIT) {
    const { success } = await env.NEWSLETTER_LIMIT.limit({ key: visitorKey(request.headers.get('CF-Connecting-IP')) });
    if (!success) return again(429, 'Too many at once. Try again in a minute.', email);
  }
  if (!(await isHuman(env, form.get('cf-turnstile-response'), 'newsletter'))) {
    return again(403, 'The human check didn’t go through. Try again.', email);
  }

  const claimed = await subscribeAddress(env, email, { source: links ? 'links' : cleanSource(form.get('source')) });
  // The email goes out after the answer, so how long the answer takes says nothing either.
  // (Tests pass no ctx, so there it's awaited.)
  if (claimed) await later(ctx, deliverConfirmation(env, claimed));
  return done();
}

// ---- Confirming -----------------------------------------------------------------------------

const tokenOf = (url, form = null) => {
  const token = String(form?.get('t') ?? url.searchParams.get('t') ?? '');
  return SUBSCRIBER_TOKEN.test(token) ? token : null;
};

const loadByToken = (env, token) => token && env.COMMISSIONS_DB
  ? env.COMMISSIONS_DB.prepare('SELECT id, email, status, token, confirm_sent_at FROM newsletter_subscribers WHERE token = ?').bind(token).first()
  : null;

const confirmedPage = (request, env, url) => page(request, env, url, {
  title: 'You’re signed up',
  main: '<h1>You’re signed up.</h1>\n<p class="commission-lead">Thank you. The next one comes straight to you.</p>\n<p><a href="/newsletter">Past emails</a></p>'
}, { headers: TOKEN_HEADERS });

// A GET only shows a button. Mail scanners open every link in an email, so a link that
// confirmed on GET would sign up anyone whose address was typed in by a stranger.
async function confirmGet(request, env, url) {
  const token = tokenOf(url);
  const row = await loadByToken(env, token);
  if (row?.status === 'subscribed') return confirmedPage(request, env, url);
  if (row?.status !== 'pending' || !row.confirm_sent_at || row.confirm_sent_at < confirmCutoff(new Date())) return badLink(request, env, url);
  return page(request, env, url, {
    title: 'Confirm your email',
    main: `<h1>Confirm your email</h1>
<p class="commission-lead">${escapeHtml(row.email)} will get my emails.</p>
<form class="commission-form" method="post" action="/newsletter/confirm">
  <input type="hidden" name="t" value="${escapeHtml(token)}">
  <button type="submit">Confirm</button>
</form>`
  }, { headers: TOKEN_HEADERS });
}

async function confirmPost(request, env, url) {
  if (!sameOrigin(request, url)) return new Response('That came from somewhere else.', { status: 403, headers: { 'Cache-Control': 'no-store' } });
  const { form, status } = await readSmallForm(request);
  if (!form) return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
  const token = tokenOf(url, form);
  if (!token || !env.COMMISSIONS_DB) return badLink(request, env, url);
  const now = new Date();
  const confirmed = await env.COMMISSIONS_DB.prepare(`UPDATE newsletter_subscribers SET status = 'subscribed', confirmed_at = ?
    WHERE token = ? AND status = 'pending' AND confirm_sent_at >= ? RETURNING id`).bind(now.toISOString(), token, confirmCutoff(now)).first();
  if (confirmed) {
    console.log('newsletter confirmed', confirmed.id);
    return confirmedPage(request, env, url);
  }
  // A second press, or a second tab: already done.
  const row = await loadByToken(env, token);
  return row?.status === 'subscribed' ? confirmedPage(request, env, url) : badLink(request, env, url);
}

// ---- Unsubscribing --------------------------------------------------------------------------

const unsubscribedPage = (request, env, url) => page(request, env, url, {
  title: 'You’re unsubscribed',
  main: `<h1>You’re unsubscribed.</h1>\n<p class="commission-lead">You won’t get any more emails from my list.</p>\n${SIGN_UP_LINK}`
}, { headers: TOKEN_HEADERS });

// Takes an address off the list by its token. Bounced and complained stay as they are: those
// are stronger than unsubscribed. Returns 'done', 'already' or null for an unknown token.
export async function unsubscribeToken(env, token, now = new Date()) {
  if (!token || !env.COMMISSIONS_DB) return null;
  const done = await env.COMMISSIONS_DB.prepare(`UPDATE newsletter_subscribers SET status = 'unsubscribed', unsubscribed_at = ?
    WHERE token = ? AND status IN ('pending', 'subscribed') RETURNING id`).bind(now.toISOString(), token).first();
  if (done) {
    console.log('newsletter unsubscribed', done.id);
    return 'done';
  }
  return (await loadByToken(env, token)) ? 'already' : null;
}

async function unsubscribeGet(request, env, url) {
  const token = tokenOf(url);
  const row = await loadByToken(env, token);
  if (!row) return badLink(request, env, url);
  if (!['pending', 'subscribed'].includes(row.status)) return unsubscribedPage(request, env, url);
  return page(request, env, url, {
    title: 'Unsubscribe',
    main: `<h1>Unsubscribe</h1>
<p class="commission-lead">Stop my emails to ${escapeHtml(row.email)}?</p>
<form class="commission-form" method="post" action="/newsletter/unsubscribe">
  <input type="hidden" name="t" value="${escapeHtml(token)}">
  <button type="submit">Unsubscribe</button>
</form>`
  }, { headers: TOKEN_HEADERS });
}

// Two ways in. A mail program's own Unsubscribe button posts "List-Unsubscribe=One-Click" to
// the link in the List-Unsubscribe header (RFC 8058), from its own servers, with no Origin of
// ours: the token in the link is the whole check, and the answer is plain. The button on the
// page above is a normal form post from this site.
async function unsubscribePost(request, env, url) {
  const { form, status } = await readSmallForm(request);
  if (!form) return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
  const oneClick = form.get('List-Unsubscribe') === 'One-Click';
  if (!oneClick && !sameOrigin(request, url)) {
    return new Response('That came from somewhere else.', { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  const outcome = await unsubscribeToken(env, tokenOf(url, form));
  if (oneClick) {
    return new Response(outcome ? 'Unsubscribed.' : 'Not found.', {
      status: outcome ? 200 : 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  }
  return outcome ? unsubscribedPage(request, env, url) : badLink(request, env, url);
}

// ---- Bounces and complaints ----------------------------------------------------------------

// SNS messages are at most 256 KB, plus the envelope.
const SNS_MAX_BYTES = 300 * 1024;

const plainText = (text, status) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

// What Amazon SES says about the list's mail, through the SNS topic in NEWSLETTER_SNS_TOPIC_ARN.
// Anyone can post here, so nothing is believed until sns.mjs has checked the signature against
// SNS's own certificate and the topic is ours. A hard bounce makes the address 'bounced' and a
// spam complaint 'complained'; neither is ever mailed again, and signing up again doesn't
// change that. Soft bounces (a full mailbox) change nothing. The first message SNS sends is a
// SubscriptionConfirmation, answered by visiting its SubscribeURL (on SNS's host, checked).
async function sesEvents(request, env) {
  const { bytes, status } = await readSmallBody(request, SNS_MAX_BYTES);
  if (!bytes) return plainText('Too big.', status);
  let message;
  try {
    message = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return plainText('Not JSON.', 400);
  }
  const verified = await verifySnsMessage(message, { expectedTopicArn: String(env.NEWSLETTER_SNS_TOPIC_ARN ?? '').trim() });
  if (!verified.ok) {
    console.log('newsletter ses-events refused', verified.reason);
    // SNS drops a message for good on a 4xx and tries again on a 5xx. A certificate that
    // couldn't be fetched says nothing about the message, so that one gets a 503 and comes back.
    return verified.transient ? plainText('Try again.', 503) : plainText('Not verified.', 403);
  }
  if (message.Type === 'SubscriptionConfirmation') {
    const confirmed = await confirmSnsSubscription(message);
    console.log('newsletter ses-events subscription', confirmed ? 'confirmed' : 'not confirmed');
    // A failure answers 502 so SNS tries again.
    return plainText(confirmed ? 'Confirmed.' : 'Not confirmed.', confirmed ? 200 : 502);
  }
  if (message.Type !== 'Notification') return plainText('OK.', 200);
  const report = parseSesNotification(message);
  if (report.action === 'ignore' || !report.emails.length) return plainText('OK.', 200);
  if (!env.COMMISSIONS_DB) return plainText('No database.', 503);
  const at = new Date().toISOString();
  // A complaint is the stronger of the two, so it replaces a bounce; a bounce replaces neither.
  const statement = report.action === 'complaint'
    ? "UPDATE newsletter_subscribers SET status = 'complained', stopped_at = ? WHERE email = ? AND status != 'complained' RETURNING id"
    : "UPDATE newsletter_subscribers SET status = 'bounced', stopped_at = ? WHERE email = ? AND status NOT IN ('bounced', 'complained') RETURNING id";
  const results = await env.COMMISSIONS_DB.batch(report.emails.slice(0, 50)
    .map((email) => env.COMMISSIONS_DB.prepare(statement).bind(at, email)));
  for (const result of results) {
    for (const row of result.results ?? []) console.log('newsletter', report.action, row.id);
  }
  return plainText('OK.', 200);
}

// ---- An issue on the web --------------------------------------------------------------------

// Once an issue is going out, its page is public (the emails link to it). Drafts aren't there.
async function issuePage(request, env, url, slug) {
  const issue = env.COMMISSIONS_DB && slug.length <= NEWSLETTER_LIMITS.slug
    ? await readIssues(() => env.COMMISSIONS_DB.prepare(`SELECT slug, subject, body_text, send_started_at FROM newsletter_issues
      WHERE slug = ? AND status IN ('sending', 'sent')`).bind(slug).first())
    : null;
  if (!issue) {
    return page(request, env, url, {
      title: 'That page isn’t here',
      main: `<h1>That page isn’t here</h1>\n${SIGN_UP_LINK}`
    }, { status: 404 });
  }
  return page(request, env, url, {
    title: issue.subject,
    shareUrl: `https://songaday.studio/newsletter/${issue.slug}`,
    main: `<h1>${escapeHtml(issue.subject)}</h1>
<p class="commission-fine">${escapeHtml(longDate(issue.send_started_at))}</p>
${renderIssueBody(issue.body_text).html}
${SIGN_UP_LINK}`
  });
}

// ---- Routing --------------------------------------------------------------------------------

// Answers everything under /newsletter, or returns null for other paths. Paths are matched in
// lowercase; tokens are in the query string, which keeps its case.
export async function handleNewsletter(request, env, url, ctx) {
  const { pathname } = url;
  if (!/^\/+newsletter(?:\/|$)/i.test(pathname)) return null;
  const tidy = pathname.replace(/\/{2,}/g, '/').replace(/(.)\/+$/, '$1').toLowerCase();
  const method = request.method;
  const read = method === 'GET' || method === 'HEAD';
  // /Newsletter, //newsletter/ and the like land on the tidy address.
  if (read && tidy !== pathname && !(tidy === '/newsletter' && pathname === '/newsletter/')) {
    return new Response(null, { status: 302, headers: { Location: tidy + url.search, 'Cache-Control': 'no-store' } });
  }

  if (tidy === '/newsletter') {
    if (read) return signupPage(request, env, url);
    return notAllowed('GET, HEAD');
  }
  if (tidy === '/newsletter/subscribe') {
    if (method === 'POST') return subscribe(request, env, url, ctx);
    if (read) return redirect('/newsletter');
    return notAllowed('GET, HEAD, POST');
  }
  if (tidy === '/newsletter/confirm') {
    if (read) return confirmGet(request, env, url);
    if (method === 'POST') return confirmPost(request, env, url);
    return notAllowed('GET, HEAD, POST');
  }
  if (tidy === '/newsletter/unsubscribe') {
    if (read) return unsubscribeGet(request, env, url);
    if (method === 'POST') return unsubscribePost(request, env, url);
    return notAllowed('GET, HEAD, POST');
  }
  if (tidy === '/newsletter/ses-events') {
    if (method === 'POST') return sesEvents(request, env);
    return notAllowed('POST');
  }
  const slug = tidy.slice('/newsletter/'.length);
  if (NEWSLETTER_SLUG.test(slug) && !NEWSLETTER_RESERVED_SLUGS.has(slug)) {
    if (read) return issuePage(request, env, url, slug);
    return notAllowed('GET, HEAD');
  }
  return page(request, env, url, { title: 'That page isn’t here', main: `<h1>That page isn’t here</h1>\n${SIGN_UP_LINK}` }, { status: 404 });
}
