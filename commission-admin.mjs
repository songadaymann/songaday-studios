// songaday.studio/commission/admin: Jonathan's queue, behind Cloudflare Access. The Worker checks
// the Access token itself (RS256 against the team's certs, with the application's audience) and
// an ADMIN_EMAILS allowlist behind it, and fails closed: without Access set up, the admin works
// only on localhost (wrangler dev) with COMMISSION_ADMIN_LOCAL=yes, a dev-only var. The pages
// render on the server and run no script, but for the Write page's saving as he types (one
// inline script, allowed by a nonce on that page alone).
import { escapeHtml } from './fumble-page.mjs';
import { serveMedia } from './media.mjs';
import {
  ADMIN_PAGE_SIZE, AMOUNT_MAX_CENTS, CANCELLED_KEEP_DAYS, DELIVER_MAX_BYTES, INTAKE_ALARM_PER_DAY, LIMITS, SONG_MAX_BYTES, SPAM_KEEP_DAYS
} from './commission-config.mjs';
import {
  IN_LINE, LOCAL_HOSTS, cleanLine, cleanText, daysBetween, deadlineWatch, dollars, later, loadRequest, newYorkDate,
  pageUrl, parseDollars, parseMoney, placeInLine, randomHex, readForm, shareUrl, shortDate, sniffAudio, transitionProblem
} from './commission-core.mjs';
import { draftText, emailParts, flushOutbox, linksTheirPage, queueEmail } from './commission-email.mjs';
import { GMAIL_KINDS, gmailReady } from './commission-gmail.mjs';
import { recordPayment } from './commission-stripe.mjs';
import { allUploads, eraseUploads, fileSize, lastCheckin, macDeleteAfter, uploadsOpen } from './commission-uploads.mjs';
import { newsletterAdmin } from './newsletter-admin.mjs';

// ---- Access ---------------------------------------------------------------------------------

const HOUR = 3_600_000;
const MINUTE = 60_000;
// Per team domain: { jwks: Map(kid → JWK), keys: Map(kid → CryptoKey), fetchedAt, missFetchedAt }.
const certCache = new Map();

const utf8 = (text) => new TextEncoder().encode(text);
function base64urlBytes(text) {
  const base64 = text.replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(atob(base64 + '='.repeat((4 - base64.length % 4) % 4)), (char) => char.charCodeAt(0));
}
const base64urlJson = (text) => JSON.parse(new TextDecoder().decode(base64urlBytes(text)));

async function fetchCerts(team) {
  try {
    const response = await fetch(`${team}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    const { keys } = await response.json();
    return new Map((Array.isArray(keys) ? keys : []).filter((jwk) => jwk?.kid).map((jwk) => [jwk.kid, jwk]));
  } catch {
    return null;
  }
}

// Certs are kept for an hour and fetched again once on an unknown kid (Access rotates its keys
// every six weeks), at most once a minute, so junk tokens can't make every request a fetch.
async function accessKey(team, kid) {
  const now = Date.now();
  let entry = certCache.get(team);
  if (!entry || now - entry.fetchedAt > HOUR) {
    const jwks = await fetchCerts(team);
    if (!jwks) return null;
    entry = { jwks, keys: new Map(), fetchedAt: now, missFetchedAt: entry?.missFetchedAt ?? 0 };
    certCache.set(team, entry);
  } else if (!entry.jwks.has(kid) && now - entry.missFetchedAt > MINUTE) {
    entry.missFetchedAt = now;
    const jwks = await fetchCerts(team);
    if (jwks) Object.assign(entry, { jwks, keys: new Map(), fetchedAt: now });
  }
  const jwk = entry.jwks.get(kid);
  if (!jwk) return null;
  if (!entry.keys.has(kid)) {
    entry.keys.set(kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
  }
  return entry.keys.get(kid);
}

export async function verifyAccessJwt(token, team, audience) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) return null;
  try {
    const header = base64urlJson(parts[0]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
    const key = await accessKey(team, header.kid);
    if (!key) return null;
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, base64urlBytes(parts[2]), utf8(`${parts[0]}.${parts[1]}`)))) return null;
    const payload = base64urlJson(parts[1]);
    const now = Date.now() / 1000;
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(audience)) return null;   // a token for another Access app on the team fails
    if (payload.iss !== team) return null;
    if (!(payload.exp > now - 60)) return null;
    if (payload.nbf !== undefined && payload.nbf > now + 60) return null;
    return payload;
  } catch {
    return null;
  }
}

// Access's team domain as an address, or '' when Access isn't set up.
function accessTeam(env) {
  let team = String(env.ACCESS_TEAM_DOMAIN ?? '').trim().replace(/\/+$/, '');
  // Zero Trust's settings show the team domain without https://.
  if (team && !/^https:\/\//i.test(team)) team = `https://${team.replace(/^[a-z]+:\/\//i, '')}`;
  return team;
}

// Where Access sends a browser to sign in (https://<team>.cloudflareaccess.com), or ''.
function signInOrigin(env) {
  try {
    const team = new URL(accessTeam(env));
    return team.protocol === 'https:' ? team.origin : '';
  } catch {
    return '';
  }
}

// Who is signed in, or null. The email must also be in ADMIN_EMAILS: an Access policy that's
// wider than meant (an "Everyone" rule with one-time PINs) would pass every check above.
// Without Access, localhost alone isn't enough: `wrangler dev --local-upstream localhost`
// presents every request as localhost, whoever sent it (a phone on the Wi-Fi, a tunnel), so it
// also takes COMMISSION_ADMIN_LOCAL=yes, which only .dev.vars sets.
export async function accessIdentity(request, env, url) {
  const team = accessTeam(env);
  const audience = String(env.ACCESS_AUD ?? '').trim();
  if (!team || !audience) {
    return env.COMMISSION_ADMIN_LOCAL === 'yes' && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname) ? 'local' : null;
  }
  const payload = await verifyAccessJwt(request.headers.get('Cf-Access-Jwt-Assertion'), team, audience);
  if (!payload) return null;
  const email = String(payload.email ?? '').trim().toLowerCase();
  const allowed = String(env.ADMIN_EMAILS ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  return email && allowed.includes(email) ? email : null;
}

// ---- Responses ------------------------------------------------------------------------------

// form-action names the admin itself and, in handleAdmin, Access's sign-in. A browser checks
// every hop of a form post against it. Once the Access session has run out, Access answers a
// button press with a redirect to its sign-in on the team domain; under 'self' alone the
// browser blocks that hop, the button does nothing, and the only clue is in the console
// (2026-11-16, on a request page left open while the song was written).
// The Write page adds its one script, by nonce, and lets it post back here (connect-src).
const adminPolicy = (signIn = '', nonce = '') => `default-src 'none'; style-src 'unsafe-inline'; ${nonce ? `script-src 'nonce-${nonce}'; connect-src 'self'; ` : ''}img-src 'self' data:; media-src 'self'; form-action 'self'${signIn ? ` ${signIn}` : ''}; base-uri 'none'; frame-ancestors 'none'`;
const FORM_ACTION = "form-action 'self';";

const ADMIN_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  // Not no-referrer: under that, browsers send "Origin: null" on the page's own form posts, and
  // the CSRF check below would refuse every one of them.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': adminPolicy()
};

const PRIVATE_MEDIA = {
  cacheControl: 'private, no-store',
  // The memo is a stranger's bytes on the admin's origin: even a file that got past the sniffer
  // can't run as a page here.
  headers: { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' }
};

const STYLE = `
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: #f6f4ef; color: #111; font: 18px/1.5 -apple-system, "Helvetica Neue", Arial, sans-serif; }
a { color: #b0102b; }
header { padding: 12px 16px; background: #000; color: #fff; border-bottom: 4px solid #ff2445; }
header a { color: #fff; }
header p { margin: 0; font-size: 14px; }
header strong { font-size: 18px; }
main { max-width: 860px; margin: 0 auto; padding: 16px 16px 64px; }
h1 { font-size: 28px; line-height: 1.2; margin: 8px 0 16px; }
h2 { font-size: 22px; margin: 32px 0 12px; }
h3 { font-size: 18px; margin: 0 0 8px; }
.stats { display: flex; flex-wrap: wrap; gap: 8px 20px; margin: 0 0 12px; padding: 0; list-style: none; font-size: 15px; }
.stats .alert { color: #b0102b; font-weight: 700; }
nav.tabs { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 20px; }
nav.tabs a { padding: 6px 10px; border: 2px solid #111; color: #111; text-decoration: none; font-size: 15px; font-weight: 700; }
nav.tabs a[aria-current] { background: #111; color: #fff; }
nav.tabs a.alert { border-color: #b0102b; color: #b0102b; }
nav.tabs a.alert[aria-current] { background: #b0102b; color: #fff; }
.card { margin: 0 0 20px; padding: 16px; background: #fff; border: 2px solid #111; overflow-wrap: anywhere; }
.meta { margin: 0 0 12px; font-size: 15px; }
.tag { display: inline-block; padding: 0 6px; background: #111; color: #fff; font-size: 13px; font-weight: 700; letter-spacing: .04em; }
.tag.soon { background: #ff2445; }
.tag.passed { background: #7a0016; }
dl { display: grid; grid-template-columns: minmax(0, 9em) minmax(0, 1fr); gap: 6px 16px; margin: 0; }
dt { font-weight: 700; color: #555; font-size: 15px; padding-top: 2px; }
dd { margin: 0; }
dd p { margin: 0 0 .7em; }
dd p:last-child { margin-bottom: 0; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-top: 16px; }
.actions form { margin: 0; }
button, .button { display: inline-block; padding: 10px 16px; border: 2px solid #111; background: #111; color: #fff; font-family: inherit; font-size: 16px; font-weight: 700; line-height: 1.2; text-decoration: none; cursor: pointer; }
button.quiet, .button.quiet { background: #fff; color: #111; }
button.danger { background: #b0102b; border-color: #b0102b; }
form.panel { margin: 0 0 24px; padding: 16px; background: #fff; border: 2px solid #111; }
label { display: block; margin: 0 0 14px; font-weight: 700; }
label span { display: block; font-weight: 400; font-size: 15px; color: #555; }
input[type=text], input[type=url], input[type=email], textarea, select { display: block; width: 100%; margin-top: 4px; padding: 10px; border: 2px solid #111; border-radius: 0; background: #fff; font: inherit; }
input[type=file] { display: block; margin-top: 4px; max-width: 100%; font-size: 16px; }
label.check { display: flex; gap: 10px; align-items: center; font-weight: 400; }
textarea { min-height: 8em; resize: vertical; font-weight: 400; }
audio { display: block; width: 100%; margin: 8px 0; }
.done { padding: 10px 14px; background: #e6f4e6; border: 2px solid #1d6b1d; }
.done form { display: inline-block; margin: 0 0 0 10px; }
.done button { padding: 4px 12px; font-size: 15px; }
.problem { padding: 10px 14px; background: #fde8eb; border: 2px solid #b0102b; }
table { width: 100%; border-collapse: collapse; font-size: 15px; }
th, td { padding: 6px 8px; border-bottom: 1px solid #ccc; text-align: left; vertical-align: top; }
.table { overflow-x: auto; }
.link { font: 14px/1.4 ui-monospace, Menlo, monospace; word-break: break-all; user-select: all; background: #fff; padding: 8px; border: 1px dashed #111; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #fff; padding: 12px; border: 1px solid #111; font-size: 15px; }
pre.lyrics { font: inherit; }
details { margin: 0 0 16px; }
summary { cursor: pointer; font-weight: 700; }
.pager { display: flex; justify-content: space-between; margin-top: 16px; }
form.search { display: flex; gap: 8px; align-items: flex-end; margin: 0 0 16px; }
form.search label { flex: 1; margin: 0; }
.watch { margin: 0 0 20px; padding: 12px 16px; background: #fff; border: 2px solid #ff2445; overflow-wrap: anywhere; }
.watch h2 { margin: 0 0 8px; font-size: 18px; }
.watch ul { margin: 0; padding-left: 20px; }
body.write { display: flex; flex-direction: column; height: 100vh; height: 100dvh; }
body.write main { flex: 1; min-height: 0; width: 100%; max-width: none; padding: 12px 16px 16px; }
#desk { display: flex; flex-direction: column; height: 100%; }
.desk-bar { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; margin: 0 0 12px; font-size: 15px; }
.desk-bar .grow { flex: 1; }
.desk { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
.sheet { display: flex; flex-direction: column; min-height: 0; }
.sheet label { margin: 0 0 6px; font-size: 15px; }
.sheet audio { margin: 0 0 8px; }
/* TextEdit's 20 pt Helvetica at 100% is 20 px here: a Mac point and a CSS pixel are the same size on screen. */
.sheet textarea { flex: 1; min-height: 0; margin: 0; padding: 24px 28px; border: 1px solid #c8c4bb; resize: none; font: 400 20px/1.45 Helvetica, "Helvetica Neue", Arial, sans-serif; }
@media (max-width: 760px) {
  body.write { height: auto; }
  .desk { grid-template-columns: minmax(0, 1fr); }
  .sheet textarea { min-height: 70vh; flex: none; }
}
@media (max-width: 560px) {
  dl { grid-template-columns: minmax(0, 1fr); gap: 0; }
  dt { margin-top: 10px; }
}
`;

// Exported for the newsletter's pages (newsletter-admin.mjs), which sit inside this admin.
export function layout(title, identity, body, { page = '', script = '' } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Commissions</title>
<style>${STYLE}</style>
</head>
<body${page ? ` class="${page}"` : ''}>
<header><p><strong><a href="/commission/admin">Commissions</a></strong> · Signed in as ${escapeHtml(identity === 'local' ? 'local (wrangler dev)' : identity)}${identity === 'local' ? '' : ' · <a href="/commission/admin/sign-out">Sign out</a>'}</p></header>
<main>
${body}
</main>${script}
</body>
</html>
`;
}

export const html = (request, body, status = 200, nonce = '') => new Response(request.method === 'HEAD' ? null : body, {
  status, headers: nonce ? { ...ADMIN_HEADERS, 'Content-Security-Policy': adminPolicy('', nonce) } : ADMIN_HEADERS
});
const forbidden = (text = 'The admin isn’t set up yet, or you’re not signed in.') =>
  new Response(`<!doctype html><meta charset="utf-8"><title>Not allowed</title><p>${escapeHtml(text)}</p>`, { status: 403, headers: ADMIN_HEADERS });
export const back = (location) => new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });

function problemPage(request, identity, text, status, id) {
  return html(request, layout('That didn’t work', identity, `<p class="problem" role="alert">${escapeHtml(text)}</p>
<p><a href="${id ? `/commission/admin/${id}` : '/commission/admin'}">Go back</a></p>`), status);
}

// ---- Shared pieces --------------------------------------------------------------------------

const text = (value) => String(value ?? '').split(/\n{2,}/).filter(Boolean)
  .map((part) => `<p>${escapeHtml(part).replaceAll('\n', '<br>')}</p>`).join('');

function deadlineTag(request, today) {
  if (!request.deadline) return '';
  const days = daysBetween(today, request.deadline);
  if (days < 0) return ` · <span class="tag passed">DEADLINE ${escapeHtml(shortDate(request.deadline))} (passed)</span>`;
  const soon = days <= 7 ? ' soon' : '';
  return ` · <span class="tag${soon}">DEADLINE ${escapeHtml(shortDate(request.deadline))} (${days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'}`})</span>`;
}

const STATUS_WORDS = { held: 'held', requested: 'in line', writing: 'being written', delivered: 'delivered', cancelled: 'cancelled' };
// The button that tells the buyer (and takes away their Cancel), named so it isn't mistaken for
// Write, which tells nobody.
const START_WRITING = 'Start writing (emails them)';
const SPAM = 'Spam (no email)';

// When a request marked as spam is deleted for good.
const spamGoes = (request) => new Date(Date.parse(request.cancelled_at) + SPAM_KEEP_DAYS * 86_400_000).toISOString();

// Spam and Not spam from a list go back to a list (back=list), the one the request was or is in.
const listButton = (request, action, label) => `<form method="post" action="/commission/admin/${request.id}?again">${hidden('action', action)}${hidden('back', 'list')}<button type="submit" class="quiet">${label}</button></form>`;

// Every answer, in full, so Jonathan can write from the card. Links in answers stay plain text.
// "Request 57" is its number here (buyers never see it); "#12 in line" is its place.
function card(request, { position = null, today, now, full = false }) {
  const where = `Request ${request.id} · ${position ? `#${position} in line` : request.spam_from ? 'spam' : STATUS_WORDS[request.status]}`;
  const meta = [
    `<strong>${escapeHtml(where)}</strong>`,
    `received ${escapeHtml(shortDate(request.requested_at, now))}`,
    `<span class="tag">${request.kind === 'business' ? 'BUSINESS' : 'PERSONAL'}</span>`,
    `<span class="tag">${request.may_publish ? 'PUBLIC OK' : 'PRIVATE'}</span>`,
    request.wants_video ? '<span class="tag">VIDEO WANTED</span>' : '',
    request.status === 'writing' ? '<span class="tag">WRITING</span>' : '',
    request.paid_at ? '<span class="tag">PAID</span>' : '',
    request.deleted_at ? '<span class="tag">DELETED</span>' : request.archived_at ? 'archived' : ''
  ].filter(Boolean).join(' · ') + deadlineTag(request, today);
  const memo = request.memo_key
    ? `<p>Voice memo:</p><audio controls preload="none" src="/commission/admin/${request.id}/memo"></audio>` : '';
  const rows = [
    ['For', escapeHtml(request.recipient + (request.relationship ? `, ${request.relationship}` : ''))],
    ['Occasion', escapeHtml(request.occasion)],
    ['Names', text(request.names) + memo],
    ['The story', text(request.story)],
    ['Leave out', text(request.leave_out)],
    ['Deadline', request.deadline ? escapeHtml(shortDate(request.deadline, now)) : ''],
    ['From', [escapeHtml(request.buyer_name), request.buyer_email ? `<a href="mailto:${escapeHtml(request.buyer_email)}">${escapeHtml(request.buyer_email)}</a>` : ''].filter(Boolean).join(' · ')],
    ['Least to pay', escapeHtml(dollars(request.floor_cents))],
    ['Song', request.title ? `“${escapeHtml(request.title)}”` : ''],
    ['My note', text(request.admin_note)]
  ].filter(([, value]) => value);
  const actions = full ? '' : `<div class="actions">
    ${request.status === 'held' ? `<form method="post" action="/commission/admin/${request.id}?again"><input type="hidden" name="action" value="let-in"><button type="submit" class="quiet">Let in</button></form>` : ''}
    ${request.status === 'requested' ? `<form method="post" action="/commission/admin/${request.id}?again"><input type="hidden" name="action" value="writing"><input type="hidden" name="back" value="line"><button type="submit" class="quiet">${START_WRITING}</button></form>` : ''}
    ${['requested', 'writing'].includes(request.status) ? `<a class="button quiet" href="/commission/admin/${request.id}/write">Write</a>` : ''}
    <a class="button" href="/commission/admin/${request.id}">${request.spam_from ? 'Open' : 'Open &amp; deliver'} →</a>
    ${transitionProblem(request, 'spam') ? '' : listButton(request, 'spam', SPAM)}
    ${request.spam_from && !request.deleted_at ? listButton(request, 'not-spam', 'Not spam') : ''}
  </div>`;
  return `<article class="card" id="r${request.id}">
  <p class="meta">${meta}</p>
  <dl>
${rows.map(([label, value]) => `    <dt>${label}</dt><dd>${value}</dd>`).join('\n')}
  </dl>
  ${actions}
</article>`;
}

// Held shows only while something is held (requests past the day's alarm), and Spam while
// something is marked as spam.
const TABS = [
  ['held', 'Held'], ['line', 'In line'], ['delivered', 'Delivered'], ['paid', 'Paid'], ['plans', 'Monthly plans'],
  ['cancelled', 'Cancelled'], ['spam', 'Spam'], ['archived', 'Archived']
];

const LISTS = {
  held: { where: "status = 'held'", order: 'id' },
  line: { where: IN_LINE, order: 'id' },
  delivered: { where: "status = 'delivered' AND paid_at IS NULL AND archived_at IS NULL", order: 'delivered_at' },
  paid: { where: 'paid_at IS NOT NULL AND archived_at IS NULL', order: 'paid_at DESC' },
  cancelled: { where: "status = 'cancelled' AND spam_from IS NULL AND archived_at IS NULL", order: 'cancelled_at DESC' },
  spam: { where: "status = 'cancelled' AND spam_from IS NOT NULL", order: 'cancelled_at DESC' },
  archived: { where: 'archived_at IS NOT NULL', order: 'archived_at DESC' }
};

async function stats(db, now) {
  const month = newYorkDate(now).slice(0, 7);
  const [line, delivered, paid, waiting, failed] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(status = 'writing'), 0) AS writing FROM requests WHERE ${IN_LINE}`).first(),
    db.prepare("SELECT COUNT(*) AS count FROM requests WHERE status = 'delivered' AND paid_at IS NULL AND archived_at IS NULL").first('count'),
    // A month in New York, near enough: payments are stored in UTC.
    db.prepare('SELECT COALESCE(SUM(amount_cents), 0) AS cents, COUNT(DISTINCT request_id) AS songs FROM payments WHERE substr(paid_at, 1, 7) = ?').bind(month).first(),
    db.prepare('SELECT COUNT(*) AS count FROM outbox WHERE sent_at IS NULL AND failed_at IS NULL').first('count'),
    db.prepare('SELECT COUNT(*) AS count FROM outbox WHERE failed_at IS NOT NULL').first('count')
  ]);
  return { line, delivered, paid, waiting, failed };
}

async function top(db, now, current, q = '') {
  const s = await stats(db, now);
  const counts = await Promise.all(TABS.map(([name]) => name === 'plans'
    ? db.prepare('SELECT COUNT(*) AS count FROM plans').first('count')
    : db.prepare(`SELECT COUNT(*) AS count FROM requests WHERE ${LISTS[name].where}`).first('count')));
  const emails = s.waiting + s.failed;
  return `<ul class="stats">
  <li>In line ${s.line.total} (${s.line.writing} being written)</li>
  <li>Delivered, not paid ${s.delivered}</li>
  <li>Paid this month ${escapeHtml(dollars(s.paid.cents))} across ${s.paid.songs} song${s.paid.songs === 1 ? '' : 's'}</li>
  <li${emails ? ' class="alert"' : ''}><a href="/commission/admin/emails">Emails waiting ${s.waiting}${s.failed ? `, failed ${s.failed}` : ''}</a></li>
</ul>
<nav class="tabs" aria-label="Lists">
${TABS.map(([name, label], index) => ['held', 'spam'].includes(name) && !counts[index] && current !== name ? ''
    : `  <a href="/commission/admin${name === 'line' ? '' : `?show=${name}`}"${current === name ? ' aria-current="page"' : ''}${name === 'held' ? ' class="alert"' : ''}>${label} ${counts[index]}</a>`).filter(Boolean).join('\n')}
  <a href="/commission/admin/store">Store orders</a>
  <a href="/commission/admin/monthly">Monthly giving</a>
  <a href="/commission/admin/emails"${current === 'emails' ? ' aria-current="page"' : ''}>Emails</a>
  <a href="/commission/admin/newsletter">Newsletter</a>
</nav>
<form class="search" method="get" action="/commission/admin"><label>Find a request <span>A request number, or part of an email, a name, or who it’s for.</span><input type="text" name="q" value="${escapeHtml(q)}" maxlength="254"></label><button type="submit" class="quiet">Find</button></form>`;
}

// ---- Pages ----------------------------------------------------------------------------------

// A reply to a buyer email comes from the buyer's address, which finds the request in any
// state; so does its number, which the admin shows (the emails don't).
async function searchPage(request, env, url, identity, now, q) {
  const db = env.COMMISSIONS_DB;
  const number = /^#?(?:request\s*)?(\d{1,10})$/i.exec(q)?.[1];
  const needle = q.toLowerCase();
  const { results } = await db.prepare(`SELECT * FROM requests WHERE id = ? OR instr(lower(buyer_email), ?) > 0
      OR instr(lower(buyer_name), ?) > 0 OR instr(lower(recipient), ?) > 0 ORDER BY id DESC LIMIT 50`)
    .bind(number ? Number(number) : null, needle, needle, needle).all();
  const today = newYorkDate(now);
  const cards = await Promise.all(results.map(async (row) =>
    card(row, { position: ['requested', 'writing'].includes(row.status) ? await placeInLine(db, row.id) : null, today, now })));
  return html(request, layout('Find', identity, `${await top(db, now, 'search', q)}
<h1>Requests matching “${escapeHtml(q)}”</h1>
${cards.join('\n') || '<p>Nothing matches.</p>'}`));
}

async function queuePage(request, env, url, identity, now) {
  const db = env.COMMISSIONS_DB;
  const q = String(url.searchParams.get('q') ?? '').trim().slice(0, 254);
  if (q) return searchPage(request, env, url, identity, now, q);
  const show = TABS.some(([name]) => name === url.searchParams.get('show')) ? url.searchParams.get('show') : 'line';
  const pageNumber = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get('page'), 10) || 1));
  const offset = (pageNumber - 1) * ADMIN_PAGE_SIZE;
  const today = newYorkDate(now);
  let list;
  let more;
  if (show === 'plans') {
    const { results } = await db.prepare(`SELECT p.*, r.title, r.recipient, r.buyer_name,
        (SELECT COUNT(*) FROM payments WHERE subscription_id = p.subscription_id) AS paid_count
      FROM plans p JOIN requests r ON r.id = p.request_id ORDER BY p.started_at DESC LIMIT ? OFFSET ?`)
      .bind(ADMIN_PAGE_SIZE + 1, offset).all();
    more = results.length > ADMIN_PAGE_SIZE;
    list = results.slice(0, ADMIN_PAGE_SIZE).map((plan) => `<article class="card">
  <p class="meta"><strong>${plan.paid_count} of ${plan.months} paid</strong> · ${escapeHtml(plan.status)}${plan.status === 'active' && !plan.schedule_id ? ' · <span class="tag soon">NO END SET</span>' : ''} · ${escapeHtml(dollars(plan.monthly_cents))} a month · started ${escapeHtml(shortDate(plan.started_at, now))}</p>
  <p><a href="/commission/admin/${plan.request_id}">#${plan.request_id} “${escapeHtml(plan.title ?? '')}” for ${escapeHtml(plan.recipient)}</a> · ${escapeHtml(plan.buyer_name)}</p>
</article>`).join('\n') || '<p>No monthly plans.</p>';
  } else {
    const { where, order } = LISTS[show];
    const { results } = await db.prepare(`SELECT *,
        (SELECT COALESCE(SUM(amount_cents), 0) FROM payments WHERE request_id = requests.id) AS paid_cents,
        (SELECT group_concat(DISTINCT method) FROM payments WHERE request_id = requests.id) AS methods,
        (SELECT COUNT(*) FROM payments WHERE request_id = requests.id AND kind = 'extra') AS extras
      FROM requests WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(ADMIN_PAGE_SIZE + 1, offset).all();
    more = results.length > ADMIN_PAGE_SIZE;
    list = results.slice(0, ADMIN_PAGE_SIZE).map((row, index) => {
      const extra = show === 'delivered'
        ? `<p class="meta">Delivered ${daysBetween(newYorkDate(row.delivered_at), today)} days ago · ${row.reminded_at ? 'reminder sent' : 'no reminder yet'}</p>`
        : show === 'paid'
          ? `<p class="meta">Paid ${escapeHtml(dollars(row.paid_cents))} by ${escapeHtml(row.methods ?? '')}${row.extras ? ` · ${row.extras} extra` : ''}</p>`
          : show === 'spam'
            ? `<p class="meta">Marked as spam ${escapeHtml(shortDate(row.cancelled_at, now))} · deleted for good ${escapeHtml(shortDate(spamGoes(row), now))}</p>`
            : '';
      return extra + card(row, { position: show === 'line' ? offset + index + 1 : null, today, now });
    }).join('\n') || `<p>${show === 'line' ? 'Nobody’s in line.' : 'Nothing here.'}</p>`;
  }
  // What's due soon, or likely to miss its date at this place in line, above the line itself.
  let watch = '';
  if (show === 'line' && pageNumber === 1) {
    const rows = await deadlineWatch(db, today);
    watch = rows.length ? `<section class="watch" aria-labelledby="watch-title"><h2 id="watch-title">Deadlines in the next 7 days, or at risk</h2><ul>
${rows.map((row) => `  <li><a href="/commission/admin/${row.id}">#${row.position} in line · request ${row.id} · for ${escapeHtml(row.recipient)}</a> · ${escapeHtml(shortDate(row.deadline, now))} (${row.days === 0 ? 'today' : `${row.days} day${row.days === 1 ? '' : 's'}`})${row.risk ? ' · <strong>at risk</strong>' : ''}</li>`).join('\n')}
</ul></section>` : '';
  }
  const bulk = show === 'held' && list.includes('<article') ? `<p>These came in past ${INTAKE_ALARM_PER_DAY} requests in 24 hours, so they’re not in line yet and their buyers haven’t been told a place.</p>
<div class="actions">
  <form method="post" action="/commission/admin/held?again">${hidden('action', 'let-in-all')}<button type="submit">Let the oldest ${HELD_BATCH} in</button></form>
</div>
<details><summary>Cancel every held request</summary>
<form class="panel" method="post" action="/commission/admin/held?again">
  ${hidden('action', 'cancel-all')}
  <p>For a flood of fakes. No email goes out, and they’re deleted after ${CANCELLED_KEEP_DAYS} days.</p>
  <label class="check"><input type="checkbox" name="confirm" value="yes" required> Yes, cancel them all</label>
  <button type="submit" class="danger">Cancel them all</button>
</form></details>` : '';
  const spamNote = show === 'spam' ? `<p>No email has gone to any of these since they were marked, and none will. Each is deleted for good ${SPAM_KEEP_DAYS} days after it was marked. Not spam puts one back where it was, held, in line or being written, without emailing them.</p>` : '';
  const pager = `<p class="pager">${pageNumber > 1 ? `<a href="?show=${show}&amp;page=${pageNumber - 1}">← Earlier</a>` : '<span></span>'}${more ? `<a href="?show=${show}&amp;page=${pageNumber + 1}">Later →</a>` : ''}</p>`;
  const label = TABS.find(([name]) => name === show)[1];
  const doneAction = url.searchParams.get('done');
  const done = DONE[doneAction];
  // Spam from a list comes back here with the request's number, for Undo.
  const undo = doneAction === 'spam' && /^\d{1,12}$/.test(url.searchParams.get('r') ?? '') ? url.searchParams.get('r') : null;
  return html(request, layout(label, identity, `${await top(db, now, show)}
${undo ? `<div class="done" role="status">${escapeHtml(done)} It’s deleted for good in ${SPAM_KEEP_DAYS} days.<form method="post" action="/commission/admin/${undo}?again">${hidden('action', 'not-spam')}${hidden('back', 'list')}<button type="submit" class="quiet">Undo</button></form></div>`
    : done ? `<p class="done" role="status">${escapeHtml(done)}</p>` : ''}
<h1>${label}</h1>
${watch}
${bulk}
${spamNote}
${list}
${pager}`));
}

const DONE = {
  writing: 'Marked as being written. The buyer gets an email saying so.', deliver: 'Delivered.', undeliver: 'Delivery undone. It’s back in line, being written.',
  paid: 'Payment recorded.', cancel: 'Cancelled.', restore: 'Back in line, in its old place.', archive: 'Archived.',
  unarchive: 'Unarchived.', edit: 'Saved.', send: 'Sent, or queued to send.', delete: 'Deleted for good.',
  'let-in': 'Let in. They’ve been emailed their place.', 'let-in-all': 'Let in, and emailed their places.',
  'cancel-all': 'Every held request is cancelled.',
  spam: 'Marked as spam, and out of the line. No email went out.',
  'not-spam': 'Not spam: it’s back where it was. No email went out.'
};

function timeline(request, now) {
  const events = [
    ['Received', request.requested_at], ['Writing', request.writing_at], ['Final lyrics', request.final_at], ['Delivered', request.delivered_at],
    ['Paid', request.paid_at], ['Reminder sent', request.reminded_at],
    [request.spam_from ? 'Marked as spam' : 'Cancelled' + (request.cancelled_by ? ` by ${request.cancelled_by}` : ''), request.cancelled_at],
    ['Archived', request.archived_at]
  ].filter(([, at]) => at);
  return `<ul>${events.map(([label, at]) => `<li>${escapeHtml(label)} ${escapeHtml(shortDate(at, now))}</li>`).join('')}</ul>`;
}

// Every form here posts to an address ending in ?again. A button press that meets Access's
// sign-in instead of the admin comes back as a plain GET of the form's address, the form itself
// lost; the marker lets handleAdmin say so (see `again` there).
export const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
const button = (action, label, className = '', fields = '') => `<form method="post" action="?again">${hidden('action', action)}${fields}<button type="submit"${className ? ` class="${className}"` : ''}>${label}</button></form>`;

async function detailPage(request, env, url, identity, now, id) {
  const db = env.COMMISSIONS_DB;
  const r = await loadRequest(db, id);
  if (!r) return problemPage(request, identity, 'There’s no request with that number.', 404);
  const today = newYorkDate(now);
  const position = ['requested', 'writing'].includes(r.status) ? await placeInLine(db, r.id) : null;
  const [{ results: payments }, { results: emails }, { results: plans }, uploads, checkin] = await Promise.all([
    db.prepare('SELECT * FROM payments WHERE request_id = ? ORDER BY id').bind(id).all(),
    db.prepare('SELECT id, kind, subject, created_at, sent_at, failed_at, attempts, last_error FROM outbox WHERE request_id = ? ORDER BY id DESC').bind(id).all(),
    db.prepare('SELECT * FROM plans WHERE request_id = ? ORDER BY started_at').bind(id).all(),
    allUploads(db, id),
    lastCheckin(db)
  ]);
  const doneAction = url.searchParams.get('done');
  const done = DONE[doneAction];
  // After Deliver or Start writing, the way on to the next song: the next one waiting after
  // this one, or the first one waiting.
  const next = ['deliver', 'writing'].includes(doneAction)
    ? await db.prepare(`SELECT id FROM requests WHERE status = 'requested' AND id != ? ORDER BY id > ? DESC, id LIMIT 1`).bind(r.id, r.id).first('id')
    : null;
  const allowed = (action) => !transitionProblem(r, action);
  const delivered = r.status === 'delivered';

  const deliver = allowed('deliver') ? `<h2 id="deliver">${delivered ? 'The song' : 'Deliver'}</h2>
${delivered ? `<p>Now playing for them: “${escapeHtml(r.title)}”</p>
<audio controls preload="none" src="/commission/admin/${r.id}/audio"></audio>
${allowed('undeliver') ? `<details><summary>Undo delivery</summary><p>For a song delivered to the wrong request: deletes the file and puts this one back in line, being written. No email goes out; if they already got the link, write to them yourself.</p>${button('undeliver', 'Undo delivery', 'danger')}</details>` : ''}` : ''}
<form class="panel" method="post" action="?again" enctype="multipart/form-data">
  ${hidden('action', 'deliver')}${hidden('form_id', randomHex(16))}
  <label>Title<input type="text" name="title" maxlength="${LIMITS.title}" required value="${escapeHtml(r.title ?? '')}"></label>
  <label>Song file <span>MP3, M4A or WAV, up to ${SONG_MAX_BYTES / 1024 / 1024} MB${delivered ? '. Leave it empty to keep the current one.' : '.'}</span><input type="file" name="song" accept="audio/*"${delivered ? '' : ' required'}></label>
  <label>Lyrics${!delivered && r.final_lyrics ? ' <span>The final lyrics from Write.</span>' : ''}<textarea name="lyrics" maxlength="${LIMITS.lyrics}" rows="10">\n${escapeHtml(r.lyrics ?? r.final_lyrics ?? '')}</textarea></label>
  <label>Video link <span>Optional, https only (an unlisted YouTube link, say).</span><input type="url" name="video_url" maxlength="${LIMITS.video_url}" value="${escapeHtml(r.video_url ?? '')}"></label>
  <label class="check"><input type="checkbox" name="email_them" value="yes"${delivered ? '' : ' checked'}> Email them${delivered ? ' that I updated it' : ''}</label>
  <label>The email <span>${escapeHtml(sentAs(env, delivered ? 'updated' : 'delivered', r))} Change it or add to it. [title] becomes the title; [Listen to your song], [Your page] and [Link to share], each on a line of its own, become their buttons.</span><textarea name="message" maxlength="${LIMITS.delivery_email}" rows="18">\n${escapeHtml(draftText(delivered ? 'updated' : 'delivered', r))}</textarea></label>
  <button type="submit">${delivered ? 'Save changes' : 'Deliver'}</button>
</form>` : '';

  const writing = r.deleted_at ? '' : `<h2>Writing</h2>
<p class="actions"><a class="button" href="/commission/admin/${r.id}/write">Write</a> Just for you: nothing there emails them.${r.work_saved_at ? ` Last saved ${escapeHtml(savedWhen(r.work_saved_at, now))}.` : ''}</p>
${r.final_lyrics !== null ? `<h3>Final lyrics, kept ${escapeHtml(savedWhen(r.final_at, now))}</h3>
<pre class="lyrics">${escapeHtml(r.final_lyrics)}</pre>` : ''}`;

  const markPaid = allowed('paid') ? `<h2>Mark paid</h2>
<form class="panel" method="post" action="?again">
  ${hidden('action', 'paid')}${hidden('form_id', randomHex(16))}
  <label>Amount in dollars<input type="text" name="amount" inputmode="numeric" required></label>
  <label>How<select name="method"><option value="venmo">Venmo</option><option value="paypal">PayPal</option><option value="other">Other</option></select></label>
  <label>Note<input type="text" name="note" maxlength="${LIMITS.note}"></label>
  <label class="check"><input type="checkbox" name="email_them" value="yes" checked> Email them a thank-you</label>
  <button type="submit">Mark paid</button>
</form>` : '';

  const paymentRows = payments.map((payment) => `<tr><td>${escapeHtml(shortDate(payment.paid_at, now))}</td><td>${escapeHtml(payment.kind)}</td><td>${escapeHtml(dollars(payment.amount_cents))}</td><td>${escapeHtml(payment.method)}</td><td>${escapeHtml(payment.note)}</td></tr>`).join('');
  const planLines = plans.map((plan) => `<li>${payments.filter((payment) => payment.subscription_id === plan.subscription_id).length} of ${plan.months} monthly payments of ${escapeHtml(dollars(plan.monthly_cents))} · ${escapeHtml(plan.status)}</li>`).join('');

  const edit = `<h2>Edit</h2>
<form class="panel" method="post" action="?again">
  ${hidden('action', 'edit')}
  <label>The least they can pay, in dollars<input type="text" name="floor" inputmode="numeric" required value="${r.floor_cents / 100}"></label>
  <label>OK to be that day’s Song A Day?<select name="may_publish"><option value="yes"${r.may_publish ? ' selected' : ''}>Yes</option><option value="no"${r.may_publish ? '' : ' selected'}>No, private</option></select></label>
  <label class="check"><input type="checkbox" name="wants_video" value="yes"${r.wants_video ? ' checked' : ''}> Video wanted</label>
  <label>My note <span>They never see this.</span><textarea name="admin_note" maxlength="${LIMITS.note}" rows="3">${escapeHtml(r.admin_note)}</textarea></label>
  <button type="submit" class="quiet">Save</button>
</form>`;

  const moves = [
    allowed('let-in') ? button('let-in', 'Let in', 'quiet') : '',
    allowed('writing') ? button('writing', START_WRITING, 'quiet') : '',
    allowed('restore') ? button('restore', 'Put back in line', 'quiet', hidden('form_id', randomHex(16))) : '',
    allowed('not-spam') ? button('not-spam', 'Not spam', 'quiet') : '',
    allowed('archive') ? button('archive', 'Archive', 'quiet') : '',
    allowed('unarchive') ? button('unarchive', 'Unarchive', 'quiet') : '',
    allowed('spam') ? button('spam', SPAM, 'quiet') : ''
  ].filter(Boolean).join('\n');
  const spam = r.spam_from && !r.deleted_at ? `<p>Marked as spam ${escapeHtml(shortDate(r.cancelled_at, now))}. Nothing more goes to their address, and it’s deleted for good ${escapeHtml(shortDate(spamGoes(r), now))} unless you click Not spam, which puts it back ${r.spam_from === 'held' ? 'with the held requests' : r.spam_from === 'writing' ? 'in line, being written' : 'in line, in its old place'}, without emailing them.</p>` : '';
  const forget = allowed('delete') ? `<details><summary>Delete for good</summary>
<form class="panel" method="post" action="?again">
  ${hidden('action', 'delete')}
  <p>For someone who asks to be forgotten. This deletes everything they told me, the voice memo, the song file, their photos and videos (here now, on your Mac when it next checks in) and every email, and their links stop working. Payments stay as money records, with no name or note. It can’t be undone.</p>
  <label class="check"><input type="checkbox" name="confirm" value="yes" required> Yes, delete everything about this request</label>
  <button type="submit" class="danger">Delete for good</button>
</form></details>` : '';
  const cancel = allowed('cancel') ? `<details><summary>Cancel this request</summary>
<form class="panel" method="post" action="?again">
  ${hidden('action', 'cancel')}
  <label>Message to them <span>Optional. It goes into the email.</span><textarea name="message" maxlength="${LIMITS.message}" rows="3"></textarea></label>
  <button type="submit" class="danger">Cancel it</button>
</form></details>` : '';

  const emailRows = emails.map((email) => `<tr><td>${escapeHtml(email.kind)}</td><td>${escapeHtml(email.subject)}</td><td>${emailStatus(email, now)}</td><td><a href="/commission/admin/emails/${email.id}">View</a></td><td><form method="post" action="/commission/admin/emails/${email.id}?again">${hidden('action', 'send')}<button type="submit" class="quiet">${email.sent_at || email.failed_at ? 'Resend' : 'Send now'}</button></form></td></tr>`).join('');

  return html(request, layout(`Request ${r.id}`, identity, `<p><a href="/commission/admin">← The line</a></p>
${done ? `<p class="done" role="status">${escapeHtml(done)}${next ? ` <a href="/commission/admin/${next}">Next in line →</a>` : ''}</p>` : ''}
<h1>Request ${r.id}${r.recipient ? ` for ${escapeHtml(r.recipient)}` : ''}</h1>
${card(r, { position, today, now, full: true })}
${photosSection(env, r, uploads, checkin, now)}
${writing}
${deliver}
${markPaid}
${payments.length || plans.length ? `<h2>Payments</h2>${planLines ? `<ul>${planLines}</ul>` : ''}${paymentRows ? `<div class="table"><table><thead><tr><th>Date</th><th>Kind</th><th>Amount</th><th>How</th><th>Note</th></tr></thead><tbody>${paymentRows}</tbody></table></div>` : ''}` : ''}
<h2>Timeline</h2>
${timeline(r, now)}
<p>Their page:</p>
<p class="link">${escapeHtml(pageUrl(env, r))}</p>
${r.status === 'delivered' ? `<p>The link they can pass on (the song and lyrics only):</p>
<p class="link">${escapeHtml(shareUrl(env, r))}</p>` : ''}
${spam}
${moves ? `<div class="actions">${moves}</div>` : ''}
${cancel}
${r.deleted_at ? '' : edit}
${forget}
<h2>Emails</h2>
${emailRows ? `<div class="table"><table><thead><tr><th>Kind</th><th>Subject</th><th>Status</th><th></th><th></th></tr></thead><tbody>${emailRows}</tbody></table></div>` : '<p>None yet.</p>'}`));
}

// Photos and videos for the music video: what they've sent, where each one is, the song's Dropbox
// folder and when the Mac last checked in (commission-uploads.mjs, commission-sync.mjs). Shown
// when they asked for a video or have sent anything.
function photosSection(env, r, uploads, checkin, now) {
  if (r.deleted_at || (!r.wants_video && !uploads.length)) return '';
  const when = (at) => escapeHtml(shortDate(at, now));
  const deleteAfter = macDeleteAfter(r);
  const where = (file) => ({
    uploading: `being sent (started ${when(file.created_at)})`,
    ready: `waiting for your Mac (since ${when(file.uploaded_at)})`,
    pulled: file.cleared_at ? `deleted from your Mac ${when(file.cleared_at)}`
      : `on your Mac since ${when(file.pulled_at)}${deleteAfter ? `, until ${when(deleteAfter)}` : ''}`,
    refused: 'not a photo or video: deleted',
    erase: 'being deleted from your Mac'
  })[file.state];
  const rows = uploads.map((file) => `<tr><td>${escapeHtml(file.name)}</td><td>${fileSize(file.size)}</td><td>${where(file)}</td></tr>`).join('');
  const open = uploadsOpen(r);
  const state = open ? 'They can send them from their page. To ask for them in your own email, this goes straight to that part of the page:'
    : r.video_url ? 'Their page stopped taking them once the video link was saved.'
      : !r.wants_video ? 'They don’t want a video now (Video wanted is unticked), so their page doesn’t ask for any.'
        : 'Their page isn’t taking them now.';
  const mac = checkin ? `Your Mac last checked in ${escapeHtml(savedWhen(checkin, now))}.`
    : 'Your Mac hasn’t checked in yet: run <code>node commission-sync.mjs setup</code> on it (README, “Your Mac’s sync”).';
  return `<h2 id="photos">Photos and videos</h2>
<p>${escapeHtml(state)}</p>
${open ? `<p class="link">${escapeHtml(pageUrl(env, r))}#photos</p>` : ''}
${rows ? `<div class="table"><table><thead><tr><th>File</th><th>Size</th><th>Where</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p>Nothing yet.</p>'}
<p>${r.folder ? `Folder: ${escapeHtml(r.folder)}. ` : ''}${mac}</p>`;
}

// Where Deliver's email goes from, and its subject: "Subject: Re: Your song for Minnie, from your
// Gmail, in the conversation their first email started."
function sentAs(env, kind, r) {
  const { subject } = emailParts(env, kind, r);
  const from = gmailReady(env) && GMAIL_KINDS.has(kind) ? 'from your Gmail' : `from ${env.COMMISSION_FROM_EMAIL || 'songs@songaday.studio'}`;
  return `Subject: “${subject}”, ${from}${r.thread_message_id ? ', in the conversation their first email started' : ''}.`;
}

// What an error code means, when it's one he can do something about.
const WHY = {
  E_GMAIL_SIGN_IN: 'Gmail needs connecting again: run node connect-gmail.mjs',
  E_GMAIL_NOT_ALLOWED: 'Gmail refused it; if it lasts, run node connect-gmail.mjs',
  E_GMAIL_RATE_LIMIT: 'Gmail says to slow down; it tries again later'
};
const why = (code) => escapeHtml(WHY[code] ?? code ?? '');

function emailStatus(email, now) {
  if (email.sent_at) return `sent ${escapeHtml(shortDate(email.sent_at, now))}`;
  if (email.failed_at) return `<strong>failed</strong> (${why(email.last_error)})`;
  if (email.attempts) return `<strong>waiting</strong> (${email.attempts} tries, ${why(email.last_error)})`;
  return `<strong>waiting</strong>${email.last_error ? ` (${why(email.last_error)})` : ''}`;
}

async function emailsPage(request, env, url, identity, now) {
  const db = env.COMMISSIONS_DB;
  const pageNumber = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get('page'), 10) || 1));
  const { results } = await db.prepare(`SELECT id, request_id, kind, to_email, subject, created_at, sent_at, failed_at, attempts, last_error
    FROM outbox ORDER BY (sent_at IS NOT NULL), id DESC LIMIT ? OFFSET ?`).bind(51, (pageNumber - 1) * 50).all();
  const rows = results.slice(0, 50).map((email) => `<tr><td>${escapeHtml(email.to_email)}</td><td>${escapeHtml(email.subject)}</td><td>${escapeHtml(email.kind)}</td><td>${email.request_id ? `<a href="/commission/admin/${email.request_id}">#${email.request_id}</a>` : ''}</td><td>${emailStatus(email, now)}</td><td><a href="/commission/admin/emails/${email.id}">View</a></td><td><form method="post" action="/commission/admin/emails/${email.id}?again">${hidden('action', 'send')}<button type="submit" class="quiet">${email.sent_at || email.failed_at ? 'Resend' : 'Send now'}</button></form></td></tr>`).join('');
  const sending = env.COMMISSION_EMAIL && env.COMMISSION_FROM_EMAIL ? '' : '<p class="problem">Email isn’t set up here, so every email waits. Open one to read it and follow its link.</p>';
  return html(request, layout('Emails', identity, `${await top(db, now, 'emails')}
<h1>Emails</h1>
${url.searchParams.has('done') ? `<p class="done" role="status">${DONE.send}</p>` : ''}
${sending}
${rows ? `<div class="table"><table><thead><tr><th>To</th><th>Subject</th><th>Kind</th><th>Request</th><th>Status</th><th></th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p>No emails yet.</p>'}
<p class="pager">${pageNumber > 1 ? `<a href="?page=${pageNumber - 1}">← Newer</a>` : '<span></span>'}${results.length > 50 ? `<a href="?page=${pageNumber + 1}">Older →</a>` : ''}</p>`));
}

async function emailPage(request, env, identity, now, id) {
  const email = await env.COMMISSIONS_DB.prepare('SELECT * FROM outbox WHERE id = ?').bind(id).first();
  if (!email) return problemPage(request, identity, 'There’s no email with that number.', 404);
  return html(request, layout(email.subject, identity, `<p><a href="/commission/admin/emails">← Emails</a></p>
<h1>${escapeHtml(email.subject)}</h1>
<p>To ${escapeHtml(email.to_email)} · ${escapeHtml(email.kind)} · ${emailStatus(email, now)}${email.request_id ? ` · <a href="/commission/admin/${email.request_id}">#${email.request_id}</a>` : ''}</p>
<pre>${escapeHtml(email.text)}</pre>
<form method="post" action="/commission/admin/emails/${email.id}?again">${hidden('action', 'send')}<button type="submit">${email.sent_at || email.failed_at ? 'Resend' : 'Send now'}</button></form>`));
}

// ---- Write ----------------------------------------------------------------------------------

// Writing the song, the way Jonathan does it in TextEdit: everything they told him on the left,
// which he deletes from as he uses it, and the lyrics on the right, starting blank. It changes
// nothing for the buyer and emails nobody (Start writing is the button that tells them). The
// page saves as he types; "Final lyrics" keeps a copy of the right side, which Deliver starts
// from. Both are his alone: the buyer's pages never read these columns.

// "Dec 1, 2:14 PM", New York time.
const savedWhen = (at, now) => `${shortDate(at, now)}, ${new Date(at).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })}`;

// The left side before he's touched it: their answers, as plain text, the way he'd paste them.
export function theirWords(r) {
  const line = (label, value) => value ? `${label}: ${value}` : '';
  const block = (label, value) => value ? `${label}:\n${value}` : '';
  return [
    [line('For', [r.recipient, r.relationship].filter(Boolean).join(', ')), line('Occasion', r.occasion), line('From', r.buyer_name)].filter(Boolean).join('\n'),
    block('Names', r.names), block('The story', r.story), block('Leave out', r.leave_out)
  ].filter(Boolean).join('\n\n');
}

// What he typed, as he typed it: blank lines and spaces kept, only control characters dropped.
const asTyped = (value) => String(value ?? '').normalize('NFC').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');

// Room for two full documents, sent as a form.
const WRITE_MAX_BYTES = 1024 * 1024;
const WRITE_ACTIONS = new Set(['save', 'final']);

// The page's one script. It saves a second and a half after he stops typing (and on ⌘S or Save),
// and keeps a copy in this browser until the save lands, so nothing typed is lost to a closed
// tab or a sign-in that ran out: Access answers a save then with a redirect, the page says so
// and links to a sign-in in a new tab, and the saves pick up again once he's back. The copy is
// put back on the next visit only if nothing was saved since it was made.
const WRITE_SCRIPT = `(() => {
  const form = document.getElementById('desk');
  const notes = form.elements.notes, lyrics = form.elements.lyrics, shown = document.getElementById('saved');
  const key = 'commission-write-' + form.dataset.id;
  let base = form.dataset.saved, dirty = false, busy = false, leaving = false, timer = 0;
  const say = (text, link) => {
    shown.textContent = text;
    if (link) {
      const a = document.createElement('a');
      a.href = location.pathname; a.target = '_blank'; a.textContent = link;
      shown.append(' ', a);
    }
  };
  const keep = () => { try { localStorage.setItem(key, JSON.stringify({ base, notes: notes.value, lyrics: lyrics.value })); } catch {} };
  const forget = () => { try { localStorage.removeItem(key); } catch {} };
  const soon = (ms) => { clearTimeout(timer); timer = setTimeout(save, ms); };
  async function save() {
    clearTimeout(timer);
    if (busy) return soon(500);
    busy = true;
    const sent = { notes: notes.value, lyrics: lyrics.value };
    let retry = 0;
    try {
      const response = await fetch(location.pathname, {
        method: 'POST', redirect: 'manual', headers: { Accept: 'application/json' },
        body: new URLSearchParams({ action: 'save', ...sent })
      });
      const data = (response.headers.get('Content-Type') || '').includes('json') ? await response.json().catch(() => null) : null;
      if (response.ok && data && data.saved_at) {
        base = data.saved_at;
        if (notes.value === sent.notes && lyrics.value === sent.lyrics) {
          dirty = false;
          forget();
          say('Saved ' + new Date(base).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
        } else {
          keep();
          retry = 1500;
        }
      } else if (response.type === 'opaqueredirect' || response.status === 401 || response.status === 403) {
        say('Not saved: your sign-in ran out.', 'Sign in again');
        retry = 10000;
      } else if (data && data.error) {
        say('Not saved: ' + data.error);
      } else {
        say('Not saved. Trying again…');
        retry = 10000;
      }
    } catch {
      say('Not saved: no connection. Trying again…');
      retry = 10000;
    }
    busy = false;
    if (retry) soon(retry);
  }
  try {
    const kept = JSON.parse(localStorage.getItem(key) || 'null');
    if (kept && kept.base === base && (kept.notes !== notes.value || kept.lyrics !== lyrics.value)) {
      notes.value = kept.notes;
      lyrics.value = kept.lyrics;
      dirty = true;
      say('Put back what you typed here last time. Saving…');
      soon(0);
    } else {
      forget();
    }
  } catch {}
  // Side by side, the cursor starts in the lyrics; on a phone that would scroll past their answers.
  if (matchMedia('(min-width: 761px)').matches) lyrics.focus({ preventScroll: true });
  form.addEventListener('input', () => { dirty = true; keep(); say('Edited'); soon(1500); });
  form.addEventListener('submit', (event) => {
    if (event.submitter && event.submitter.value === 'save') {
      event.preventDefault();
      save();
    } else {
      leaving = true;
    }
  });
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      save();
    }
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && dirty) save(); });
  addEventListener('beforeunload', (event) => {
    if ((dirty || busy) && !leaving) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
})();`;

async function writePage(request, env, identity, now, id) {
  const r = await loadRequest(env.COMMISSIONS_DB, id);
  if (!r) return problemPage(request, identity, 'There’s no request with that number.', 404);
  if (r.deleted_at) return problemPage(request, identity, 'That request was deleted for good, so there’s nothing to write from.', 410, id);
  const nonce = randomHex(16);
  const memo = r.memo_key ? `<audio controls preload="none" src="/commission/admin/${r.id}/memo" aria-label="Their voice memo"></audio>` : '';
  const final = r.final_lyrics !== null
    ? `<span>Final lyrics kept ${escapeHtml(savedWhen(r.final_at, now))} · <a href="/commission/admin/${r.id}#deliver">Deliver →</a></span>` : '';
  // A textarea drops one newline straight after its tag, so each starts with one of its own.
  return html(request, layout(`Writing request ${r.id}`, identity, `<form id="desk" method="post" action="?again" data-id="${r.id}" data-saved="${escapeHtml(r.work_saved_at ?? '')}">
  <div class="desk-bar">
    <a href="/commission/admin/${r.id}">← Request ${r.id}${r.recipient ? ` for ${escapeHtml(r.recipient)}` : ''}</a>
    <span id="saved" role="status">${r.work_saved_at ? `Saved ${escapeHtml(savedWhen(r.work_saved_at, now))}` : 'Just for you: nothing here emails them.'}</span>
    ${final}
    <span class="grow"></span>
    <button type="submit" name="action" value="save" class="quiet">Save</button>
    <button type="submit" name="action" value="final">Final lyrics</button>
  </div>
  <div class="desk">
    <div class="sheet">
      <label for="notes">What they told me</label>
      ${memo}
      <textarea id="notes" name="notes" maxlength="${LIMITS.work}" autocomplete="off">\n${escapeHtml(r.work_notes ?? theirWords(r))}</textarea>
    </div>
    <div class="sheet">
      <label for="lyrics">Working lyrics</label>
      <textarea id="lyrics" name="lyrics" maxlength="${LIMITS.work}" autocomplete="off">\n${escapeHtml(r.work_lyrics ?? '')}</textarea>
    </div>
  </div>
</form>`, { page: 'write', script: `\n<script nonce="${nonce}">${WRITE_SCRIPT}</script>` }), 200, nonce);
}

// Save (as he types, or the Save button) and Final lyrics. The script asks for JSON; without
// it, the page posts and comes back.
async function saveWriting(request, env, identity, now, id) {
  const db = env.COMMISSIONS_DB;
  const wantsJson = request.headers.get('Accept')?.includes('application/json');
  const refuse = (status, error) => wantsJson
    ? Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } })
    : problemPage(request, identity, error, status, id);
  const r = await loadRequest(db, id);
  if (!r) return refuse(404, 'There’s no request with that number.');
  if (r.deleted_at) return refuse(410, 'That request was deleted for good.');
  const { form, status, error } = await readForm(request, WRITE_MAX_BYTES);
  if (!form) return refuse(status, error);
  const action = String(form.get('action') ?? '');
  // Both sides, always: a save missing one would blank it.
  if (!WRITE_ACTIONS.has(action) || !form.has('notes') || !form.has('lyrics')) return refuse(400, 'That didn’t come through. Reload the page and try again.');
  const notes = asTyped(form.get('notes'));
  const lyrics = asTyped(form.get('lyrics'));
  if (notes.length > LIMITS.work || lyrics.length > LIMITS.work) return refuse(413, `Each side can be up to ${LIMITS.work.toLocaleString('en-US')} characters.`);
  const final = action === 'final' ? cleanText(lyrics) : null;
  if (action === 'final' && !final) return refuse(400, 'The working lyrics are empty.');
  const at = now.toISOString();
  await db.prepare(`UPDATE requests SET work_notes = ?, work_lyrics = ?, work_saved_at = ?${final ? ', final_lyrics = ?, final_at = ?' : ''}
    WHERE id = ? AND deleted_at IS NULL`).bind(notes, lyrics, at, ...(final ? [final, at] : []), id).run();
  if (wantsJson) return Response.json({ ok: true, saved_at: at }, { headers: { 'Cache-Control': 'no-store' } });
  return back(`/commission/admin/${id}/write`);
}

// ---- Actions --------------------------------------------------------------------------------

const FORM_ID = /^[0-9a-f]{16,64}$/;

// Validates and stores a song upload. Returns { key, type } or { status, error }.
async function storeSong(env, request, file) {
  if (file.size > SONG_MAX_BYTES) return { status: 413, error: `That file is over ${SONG_MAX_BYTES / 1024 / 1024} MB. Send it as an MP3.` };
  const sniffed = sniffAudio(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  if (!sniffed) return { status: 400, error: 'That doesn’t look like an audio file (MP3, M4A or WAV).' };
  const key = `songs/${request.id}/${randomHex(8)}.${sniffed.ext}`;
  await env.COMMISSION_FILES.put(key, file, { httpMetadata: { contentType: sniffed.type } });
  return { key };
}

async function act(request, env, url, ctx, identity, now, id) {
  const db = env.COMMISSIONS_DB;
  const r = await loadRequest(db, id);
  if (!r) return problemPage(request, identity, 'There’s no request with that number.', 404);
  const { form, status, error } = await readForm(request, DELIVER_MAX_BYTES);
  if (!form) return problemPage(request, identity, status === 413 ? `That’s over ${SONG_MAX_BYTES / 1024 / 1024} MB. Send the song as an MP3.` : error, status, id);
  const action = String(form.get('action') ?? '');
  const problem = transitionProblem(r, action);
  if (problem) return problemPage(request, identity, problem, action in DONE ? 409 : 400, id);
  const at = now.toISOString();
  const formId = String(form.get('form_id') ?? '');
  const refuse = (text, code = 400) => problemPage(request, identity, text, code, id);
  const done = (list) => {
    later(ctx, flushOutbox(env, { requestId: r.id }));
    // Start writing from the line goes back to the line, at this card; Spam and Not spam from a
    // list go back to a list.
    if (list && form.get('back') === 'list') return back(list);
    return back(form.get('back') === 'line' ? `/commission/admin#r${r.id}` : `/commission/admin/${r.id}?done=${action}`);
  };
  const listOf = (status) => status === 'held' ? '/commission/admin?show=held&' : '/commission/admin?';

  switch (action) {
    case 'let-in':
      await letIn(env, r, now);
      return done();

    case 'writing':
      // The email goes in only if this batch's update did (writing_at is this moment).
      await db.batch([
        db.prepare("UPDATE requests SET status = 'writing', writing_at = ? WHERE id = ? AND status = 'requested'").bind(at, r.id),
        queueEmail(env, 'writing', r, { now, when: 'EXISTS (SELECT 1 FROM requests WHERE id = ? AND writing_at = ?)', whenArgs: [r.id, at] })
      ]);
      return done();

    case 'deliver': {
      if (!FORM_ID.test(formId)) return refuse('That form is missing its id. Reload the page and try again.');
      const title = cleanLine(form.get('title'));
      const lyrics = cleanText(form.get('lyrics'));
      const videoUrl = cleanLine(form.get('video_url'));
      if (!title) return refuse('Give the song a title.');
      if (title.length > LIMITS.title) return refuse(`Keep the title under ${LIMITS.title} characters.`);
      if (lyrics.length > LIMITS.lyrics) return refuse(`The lyrics can be up to ${LIMITS.lyrics.toLocaleString('en-US')} characters.`);
      if (videoUrl && (videoUrl.length > LIMITS.video_url || !/^https:\/\/[^\s<>"]+$/.test(videoUrl) || !URL.canParse(videoUrl))) return refuse('The video link must be an https address.');
      // The email as he wrote it, when it goes out. Without the box (an older page), the template's.
      const emailing = form.get('email_them') === 'yes';
      const message = emailing && form.has('message') ? cleanText(form.get('message')) : null;
      if (message !== null) {
        if (!message) return refuse('Write the email, or untick Email them.');
        if (message.length > LIMITS.delivery_email) return refuse(`Keep the email under ${LIMITS.delivery_email.toLocaleString('en-US')} characters.`);
        if (!linksTheirPage(message)) return refuse(`Keep ${r.status === 'delivered' ? '[Your page]' : '[Listen to your song]'} in the email, on a line of its own: it becomes the button to their page.`);
      }
      const file = form.get('song');
      const hasFile = file && typeof file === 'object' && file.size > 0;
      if (!hasFile && !r.audio_key) return refuse('Add the song file.');
      if (hasFile && !env.COMMISSION_FILES) return refuse('The song bucket isn’t set up (COMMISSION_FILES).', 503);
      let key = r.audio_key;
      if (hasFile) {
        const stored = await storeSong(env, r, file);
        if (!stored.key) return refuse(stored.error, stored.status);
        key = stored.key;
      }
      const first = r.status !== 'delivered';
      const updated = { ...r, status: 'delivered', title, lyrics, audio_key: key, video_url: videoUrl || null };
      // video_at: when the video first went out. Its photos and videos are deleted from the Mac
      // UPLOAD_KEEP_DAYS after the later of that and the deadline (commission-sync.mjs).
      const statements = [db.prepare(`UPDATE requests SET status = 'delivered', title = ?, lyrics = ?, audio_key = ?, video_url = ?,
          video_at = CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(video_at, ?) END,
          delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND status IN ('requested', 'writing', 'delivered')`)
        .bind(title, lyrics, key, videoUrl || null, videoUrl || null, at, at, r.id)];
      if (emailing) {
        // Keyed by the form, so a double click sends one email; and only if the song really went
        // out, not when the buyer cancelled in the meantime.
        statements.push(queueEmail(env, first ? 'delivered' : 'updated', updated, {
          now, message, onceKey: `deliver:${r.id}:${formId}`, when: "(SELECT status FROM requests WHERE id = ?) = 'delivered'", whenArgs: [r.id]
        }));
      }
      const [result] = await db.batch(statements);
      if (!result.meta.changes) {
        if (hasFile) await env.COMMISSION_FILES.delete(key);
        return refuse('That request changed while you were delivering it (they may have cancelled). Look at it again.', 409);
      }
      if (hasFile && r.audio_key && r.audio_key !== key) await env.COMMISSION_FILES.delete(r.audio_key);
      return done();
    }

    case 'undeliver': {
      const result = await db.prepare(`UPDATE requests SET status = 'writing', title = NULL, lyrics = NULL, audio_key = NULL,
          video_url = NULL, video_at = NULL, delivered_at = NULL, reminded_at = NULL, writing_at = COALESCE(writing_at, ?)
        WHERE id = ? AND status = 'delivered' AND paid_at IS NULL`).bind(at, r.id).run();
      if (result.meta.changes && r.audio_key && env.COMMISSION_FILES) await env.COMMISSION_FILES.delete(r.audio_key);
      return done();
    }

    case 'paid': {
      if (!FORM_ID.test(formId)) return refuse('That form is missing its id. Reload the page and try again.');
      const amount = parseMoney(form.get('amount'));
      if (!amount || amount > AMOUNT_MAX_CENTS) return refuse('Type the amount in dollars, like 250 or 250.50.');
      const method = ['venmo', 'paypal', 'other'].includes(form.get('method')) ? form.get('method') : 'other';
      const note = cleanLine(form.get('note')).slice(0, LIMITS.note);
      await db.batch(recordPayment(env, r, {
        kind: 'manual', method, ref: `manual:${formId}`, amount, note, email: form.get('email_them') === 'yes', now
      }));
      return done();
    }

    case 'cancel': {
      const message = cleanText(form.get('message')).slice(0, LIMITS.message);
      // The email goes in only if this batch's update did (cancelled_at is this moment).
      await db.batch([
        db.prepare(`UPDATE requests SET status = 'cancelled', cancelled_at = ?, cancelled_by = 'jonathan'
          WHERE id = ? AND status IN ('requested', 'writing', 'delivered') AND paid_at IS NULL`).bind(at, r.id),
        queueEmail(env, 'cancelled', r, { now, by: 'jonathan', message, when: 'EXISTS (SELECT 1 FROM requests WHERE id = ? AND cancelled_at = ?)', whenArgs: [r.id, at] })
      ]);
      return done();
    }

    case 'restore': {
      if (!FORM_ID.test(formId)) return refuse('That form is missing its id. Reload the page and try again.');
      // It keeps its id, so it's back in its old place, and everyone behind it moves down one.
      const position = await placeInLine(db, r.id);
      await db.batch([
        db.prepare(`UPDATE requests SET status = 'requested', cancelled_at = NULL, cancelled_by = NULL, archived_at = NULL
          WHERE id = ? AND status = 'cancelled' AND delivered_at IS NULL`).bind(r.id),
        queueEmail(env, 'restored', r, { now, position, onceKey: `restored:${r.id}:${formId}`,
          when: "(SELECT status FROM requests WHERE id = ?) = 'requested'", whenArgs: [r.id] })
      ]);
      return done();
    }

    // Out of the line, and nothing more to the address that sent it: any email still waiting is
    // dropped when it comes up to send (outOfDate). spam_from keeps where it was, for Not spam.
    case 'spam':
      await db.prepare(`UPDATE requests SET spam_from = status, status = 'cancelled', cancelled_at = ?, cancelled_by = 'jonathan',
          archived_at = NULL WHERE id = ? AND status IN ('held', 'requested', 'writing') AND paid_at IS NULL`).bind(at, r.id).run();
      return done(`${listOf(r.status)}done=spam&r=${r.id}`);

    // Back where it was, in its old place (its id), with no email.
    case 'not-spam':
      await db.prepare(`UPDATE requests SET status = spam_from, spam_from = NULL, cancelled_at = NULL, cancelled_by = NULL
        WHERE id = ? AND status = 'cancelled' AND spam_from IS NOT NULL`).bind(r.id).run();
      return done(`${listOf(r.spam_from)}done=not-spam#r${r.id}`);

    case 'archive':
      await db.prepare("UPDATE requests SET archived_at = ? WHERE id = ? AND status IN ('delivered', 'cancelled') AND archived_at IS NULL").bind(at, r.id).run();
      return done();

    case 'unarchive':
      await db.prepare('UPDATE requests SET archived_at = NULL WHERE id = ?').bind(r.id).run();
      return done();

    case 'delete': {
      if (form.get('confirm') !== 'yes') return refuse('Tick the box to say you mean it, then try again.');
      if (await db.prepare("SELECT 1 FROM plans WHERE request_id = ? AND status = 'active'").bind(r.id).first()) {
        return refuse('Their monthly payments are still going. Stop them first (in Stripe, or from their page), then delete.', 409);
      }
      const keys = [r.memo_key, r.audio_key].filter(Boolean);
      if (keys.length && env.COMMISSION_FILES) await env.COMMISSION_FILES.delete(keys);
      const money = await db.prepare(`SELECT (SELECT COUNT(*) FROM payments WHERE request_id = ?)
        + (SELECT COUNT(*) FROM plans WHERE request_id = ?) AS count`).bind(r.id, r.id).first('count');
      // Their photos and videos go from storage now, and from the Mac at its next check-in.
      const statements = [db.prepare('DELETE FROM outbox WHERE request_id = ?').bind(r.id), ...await eraseUploads(env, r.id)];
      if (money) {
        // Payments are money records, so they and the request's number stay, with nothing about
        // the buyer. New tokens nobody has, so the old links are dead.
        statements.push(db.prepare(`UPDATE requests SET token = ?, share_token = ?, status = 'cancelled',
            buyer_name = '', buyer_email = '', email_key = '', recipient = '', relationship = '', occasion = '', names = '', story = '',
            leave_out = '', deadline = NULL, title = NULL, lyrics = NULL, memo_key = NULL, audio_key = NULL, video_url = NULL,
            video_at = NULL, folder = NULL, spam_from = NULL, admin_note = '', work_notes = NULL, work_lyrics = '', work_saved_at = NULL, final_lyrics = NULL, final_at = NULL, thread_subject = NULL, thread_message_id = NULL, cancelled_at = COALESCE(cancelled_at, ?), cancelled_by = COALESCE(cancelled_by, 'jonathan'),
            archived_at = COALESCE(archived_at, ?), deleted_at = ? WHERE id = ?`).bind(randomHex(16), randomHex(16), at, at, at, r.id),
          db.prepare("UPDATE payments SET note = '' WHERE request_id = ?").bind(r.id));
      } else {
        statements.push(db.prepare('DELETE FROM requests WHERE id = ?').bind(r.id));
      }
      await db.batch(statements);
      console.log('commission deleted', r.id);
      return back('/commission/admin?done=delete');
    }

    case 'edit': {
      const floor = parseDollars(form.get('floor'));
      if (!floor || floor > AMOUNT_MAX_CENTS) return refuse('Type the least they can pay in whole dollars.');
      const note = cleanText(form.get('admin_note')).slice(0, LIMITS.note);
      await db.prepare('UPDATE requests SET floor_cents = ?, may_publish = ?, wants_video = ?, admin_note = ? WHERE id = ?')
        .bind(floor, form.get('may_publish') === 'no' ? 0 : 1, form.get('wants_video') === 'yes' ? 1 : 0, note, r.id).run();
      return done();
    }
  }
  return refuse('That isn’t something I can do.');
}

// A held request goes in line, in its own place (its id), and hears its number.
async function letIn(env, r, now) {
  const db = env.COMMISSIONS_DB;
  const position = await placeInLine(db, r.id);
  await db.batch([
    db.prepare("UPDATE requests SET status = 'requested' WHERE id = ? AND status = 'held'").bind(r.id),
    queueEmail(env, 'received', r, { now, position, onceKey: `received:${r.token}`,
      when: "(SELECT status FROM requests WHERE id = ?) = 'requested'", whenArgs: [r.id] })
  ]);
}

const HELD_BATCH = 50;

// The Held tab's two buttons: let the oldest in, or cancel them all with no email (a flood of
// fakes would otherwise mail every stranger whose address was used).
async function heldAction(request, env, ctx, identity, now) {
  const db = env.COMMISSIONS_DB;
  const { form, status, error } = await readForm(request, 16 * 1024);
  if (!form) return problemPage(request, identity, error, status);
  const action = form.get('action');
  if (action === 'let-in-all') {
    const { results } = await db.prepare("SELECT * FROM requests WHERE status = 'held' ORDER BY id LIMIT ?").bind(HELD_BATCH).all();
    for (const r of results) await letIn(env, r, now);
    later(ctx, flushOutbox(env, { now }));
  } else if (action === 'cancel-all') {
    if (form.get('confirm') !== 'yes') return problemPage(request, identity, 'Tick the box to say you mean it, then try again.', 400);
    await db.prepare("UPDATE requests SET status = 'cancelled', cancelled_at = ?, cancelled_by = 'jonathan' WHERE status = 'held'")
      .bind(now.toISOString()).run();
  } else {
    return problemPage(request, identity, 'That isn’t something I can do.', 400);
  }
  return back(`/commission/admin?show=held&done=${action}`);
}

async function sendEmail(request, env, url, ctx, identity, now, id) {
  const db = env.COMMISSIONS_DB;
  const email = await db.prepare('SELECT * FROM outbox WHERE id = ?').bind(id).first();
  if (!email) return problemPage(request, identity, 'There’s no email with that number.', 404);
  const { form, status, error } = await readForm(request, 16 * 1024);
  if (!form) return problemPage(request, identity, error, status);
  if (form.get('action') !== 'send') return problemPage(request, identity, 'That isn’t something I can do.', 400);
  let target = email.id;
  if (email.sent_at || email.failed_at) {
    // A resend is a new copy, so the record of the first one stays as it was. It carries no
    // position: an old place in line sent again isn't news, and the daily run reads what
    // someone was last told from the newest email with one.
    const copy = await db.prepare(`INSERT INTO outbox (request_id, kind, position, to_email, subject, text, html, unsubscribe_url, created_at)
      SELECT request_id, kind, NULL, to_email, subject, text, html, unsubscribe_url, ? FROM outbox WHERE id = ?`)
      .bind(now.toISOString(), email.id).run();
    target = copy.meta.last_row_id;
  }
  await flushOutbox(env, { ids: [target], now });
  return back(`/commission/admin/emails/${target}?done=send`);
}

// Everything under /commission/admin, any spelling. Only exact lowercase paths reach the
// admin, and only after the Access check, so a spelling Access doesn't cover can only lock
// Jonathan out, never let someone in.
export async function handleAdmin(request, env, url, ctx) {
  const response = await admin(request, env, url, ctx);
  // Let a form post follow Access to its sign-in (adminPolicy says why).
  const signIn = signInOrigin(env);
  const policy = response.headers.get('Content-Security-Policy');
  if (signIn && policy?.startsWith("default-src 'none'; style-src") && policy.includes(FORM_ACTION)) {
    response.headers.set('Content-Security-Policy', policy.replace(FORM_ACTION, `form-action 'self' ${signIn};`));
  }
  return response;
}

async function admin(request, env, url, ctx) {
  const identity = await accessIdentity(request, env, url);
  if (!identity) return forbidden();
  if (!env.COMMISSIONS_DB) return problemPage(request, identity, 'The commissions database isn’t set up (COMMISSIONS_DB).', 503);
  const now = new Date();
  const method = request.method;
  const path = url.pathname;
  const read = method === 'GET' || method === 'HEAD';
  // CSRF: Access's cookie could otherwise ride along on a POST from another site.
  if (method === 'POST' && request.headers.get('Origin') !== url.origin) return forbidden('That came from somewhere else.');
  // A button press that went to Access's sign-in and came back without its form.
  if (read && url.searchParams.has('again')) {
    // Two forms post to addresses that are only for posting; their pages are elsewhere.
    const where = { '/commission/admin/held': '/commission/admin?show=held', '/commission/admin/newsletter/unsubscribe': '/commission/admin/newsletter' }[path] ?? path;
    return html(request, layout('That didn’t go through', identity, `<p class="problem" role="alert">Your sign-in had run out, so that didn’t go through. You’re signed in again now.</p>
<p><a href="${escapeHtml(where)}">Go back and do it again</a></p>`));
  }

  // Sign out: Access's own logout ends the session on every Access app on the team, then comes
  // back to the admin, which is its sign-in page again. Access refuses a returnTo without the
  // host, so the header links here rather than to the logout itself.
  if (path === '/commission/admin/sign-out' && read) {
    return back(`/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${url.origin}/commission/admin`)}`);
  }

  // The newsletter's pages, behind the same two checks.
  if (path === '/commission/admin/newsletter' || path.startsWith('/commission/admin/newsletter/')) {
    return newsletterAdmin(request, env, url, ctx, identity, now);
  }
  if (path === '/commission/admin' || path === '/commission/admin/') {
    if (read) return queuePage(request, env, url, identity, now);
  } else if (path === '/commission/admin/emails') {
    if (read) return emailsPage(request, env, url, identity, now);
  } else if (path === '/commission/admin/held') {
    if (method === 'POST') return heldAction(request, env, ctx, identity, now);
  } else {
    const email = /^\/commission\/admin\/emails\/([1-9]\d{0,9})$/.exec(path);
    const write = /^\/commission\/admin\/([1-9]\d{0,9})\/write$/.exec(path);
    const one = /^\/commission\/admin\/([1-9]\d{0,9})(?:\/(memo|audio))?$/.exec(path);
    if (write) {
      if (read) return writePage(request, env, identity, now, Number(write[1]));
      if (method === 'POST') return saveWriting(request, env, identity, now, Number(write[1]));
    } else if (email) {
      if (read) return emailPage(request, env, identity, now, Number(email[1]));
      if (method === 'POST') return sendEmail(request, env, url, ctx, identity, now, Number(email[1]));
    } else if (one?.[2]) {
      if (read) {
        const r = await loadRequest(env.COMMISSIONS_DB, Number(one[1]));
        const key = one[2] === 'memo' ? r?.memo_key : r?.audio_key;
        const media = key && env.COMMISSION_FILES && await serveMedia(request, env.COMMISSION_FILES, key, PRIVATE_MEDIA);
        return media || new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
    } else if (one) {
      if (read) return detailPage(request, env, url, identity, now, Number(one[1]));
      if (method === 'POST') return act(request, env, url, ctx, identity, now, Number(one[1]));
    } else {
      return problemPage(request, identity, 'There’s nothing here.', 404);
    }
  }
  return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD, POST' } });
}
