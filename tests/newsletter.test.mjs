// songaday.studio/newsletter: signing up, confirming, unsubscribing (both ways), past issues on
// the web, and the email renderer every issue goes through.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { LOCAL, SITE, call, commissionEnv, fakeD1, fakeFetch, fakeRateLimit, form, turnstileRoute, urlencoded } from './fake-cloudflare.mjs';
import { NEWSLETTER_CONFIRM_DAILY_MAX } from '../newsletter-config.mjs';
import { runNewsletterSending } from '../newsletter-send.mjs';
import { SUBSCRIBER_TOKEN, newSubscriberToken, normalizeEmail } from '../newsletter.mjs';
import {
  NewsletterConfigError, cleanSubject, listUnsubscribeHeaders, newsletterSendProblem, renderIssueBody, renderIssueEmail
} from '../newsletter-email.mjs';

const HUMAN = { success: true, action: 'newsletter' };

async function newsletterEnv(overrides = {}) {
  return commissionEnv({ email: true, NEWSLETTER_SIGNUPS: 'open', NEWSLETTER_LIMIT: fakeRateLimit(true), ...overrides });
}

async function signUp(env, email, { outcome = HUMAN, fields = {}, ip = '203.0.113.7' } = {}) {
  const stub = fakeFetch([turnstileRoute(outcome)]);
  const response = await call(env, '/newsletter/subscribe',
    urlencoded({ email, 'cf-turnstile-response': 'token', ...fields }, { 'CF-Connecting-IP': ip }), stub);
  return { response, turnstile: stub.calls.filter((entry) => entry.url.includes('siteverify')) };
}

const subscriber = (env, email) => env.COMMISSIONS_DB.one('SELECT * FROM newsletter_subscribers WHERE email = ?', email);
const sent = (env) => env.COMMISSION_EMAIL.sent;
const tokenIn = (message) => /\/newsletter\/confirm\?t=([A-Za-z0-9_-]{43})/.exec(message.text)[1];
const post = (path, fields, headers = { Origin: SITE }) => urlencoded(fields, headers);

test('the sign-up page has the form with its Turnstile widget, and says so when sign-ups are closed', async () => {
  const env = await newsletterEnv();
  const response = await call(env, '/newsletter');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<form class="commission-form" method="post" action="\/newsletter\/subscribe" data-newsletter>/);
  assert.match(html, /data-sitekey="site-key" data-action="newsletter"/);
  // The form waits for Turnstile's token (newsletter-page.js), so a quick press isn't refused.
  assert.match(html, /data-callback="newsletterChecked" data-expired-callback="newsletterExpired" data-error-callback="newsletterError"/);
  assert.match(html, /<p class="commission-status" data-status role="status" aria-live="polite"><\/p>/);
  const inline = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  assert.match(inline, /window\.newsletterChecked = /);
  const hash = createHash('sha256').update(inline, 'utf8').digest('base64');
  assert.ok(html.includes(`'sha256-${hash}'`), 'the inline script runs by its hash');
  // A shared link shows the sign-up page's card.
  assert.match(html, /<meta property="og:image" content="https:\/\/songaday\.studio\/assets\/images\/share\/newsletter\.png">/);
  assert.match(html, /<meta property="og:url" content="https:\/\/songaday\.studio\/newsletter">/);
  assert.match(html, /<script src="https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js" async defer><\/script>/);
  assert.match(html, /<title>Mailing list · Song A Day Studio<\/title>/);
  // The built shell, with the site's menu and the commission pages' look.
  assert.match(html, /class="labs-page text-page commission-page newsletter-page"/);
  // 'self' is for the Donate test's script, which the Worker adds to this page.
  assert.match(html, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+' https:\/\/challenges\.cloudflare\.com;/);
  assert.doesNotMatch(html, /Past emails|<!--newsletter:main-->/);

  const closed = await newsletterEnv({ NEWSLETTER_SIGNUPS: '' });
  const closedHtml = await (await call(closed, '/newsletter')).text();
  assert.match(closedHtml, /Sign-ups open soon\./);
  assert.doesNotMatch(closedHtml, /action="\/newsletter\/subscribe"/);
  const refused = await signUp(closed, 'pat@example.com');
  assert.equal(refused.response.status, 503);
  assert.equal(refused.turnstile.length, 0);
  assert.equal(closed.COMMISSIONS_DB.rows('newsletter_subscribers').length, 0);
});

test('signing up makes a pending address and emails a link to a confirm page', async () => {
  const env = await newsletterEnv();
  const { response, turnstile } = await signUp(env, '  Pat@Example.com ', { fields: { source: 'links' } });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), '/newsletter?sent');
  assert.equal(turnstile.length, 1);

  const row = subscriber(env, 'pat@example.com');
  assert.equal(row.status, 'pending');
  assert.match(row.token, SUBSCRIBER_TOKEN);
  assert.equal(row.source, 'links');
  assert.equal(row.confirm_sends, 1);
  assert.ok(row.confirm_sent_at);
  // No IP address is kept anywhere in the row.
  assert.ok(!Object.values(row).some((value) => String(value).includes('203.0.113.7')));

  assert.equal(sent(env).length, 1);
  const [message] = sent(env);
  assert.equal(message.to, 'pat@example.com');
  assert.equal(message.from.email, 'songs@songaday.studio');
  assert.equal(message.replyTo, 'jonathan@songaday.studio');
  assert.equal(tokenIn(message), row.token);
  assert.match(message.html, new RegExp(`href="https://songaday\\.studio/newsletter/confirm\\?t=${row.token}"`));
  assert.equal(message.headers, undefined);

  const page = await (await call(env, '/newsletter?sent')).text();
  assert.match(page, /Check your email to confirm\./);
});

test('bio link sign-ups send the same confirmation and return to the bio link', async () => {
  const env = await newsletterEnv();
  const stub = fakeFetch([turnstileRoute(HUMAN)]);
  const response = await call(env, '/newsletter/subscribe?from=links',
    urlencoded({ email: 'pat@example.com', 'cf-turnstile-response': 'token' }), stub);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), '/links/?newsletter=sent#mailing-list');
  const row = subscriber(env, 'pat@example.com');
  assert.equal(row.source, 'links');
  assert.equal(row.status, 'pending');
  assert.equal(tokenIn(sent(env)[0]), row.token);
});

test('every sign-up answers the same, whatever the address’s state, and only some get an email', async () => {
  const env = await newsletterEnv();
  const answers = [];
  const answer = async (email) => {
    const { response } = await signUp(env, email);
    answers.push([response.status, response.headers.get('Location'), await response.text()]);
  };
  await answer('new@example.com');
  await answer('new@example.com'); // pending, emailed a moment ago
  env.COMMISSIONS_DB.exec("INSERT INTO newsletter_subscribers (email, status, token, created_at) VALUES ('in@example.com', 'subscribed', ?, '2026-11-01T00:00:00Z')", newSubscriberToken());
  env.COMMISSIONS_DB.exec("INSERT INTO newsletter_subscribers (email, status, token, created_at) VALUES ('gone@example.com', 'bounced', ?, '2026-11-01T00:00:00Z')", newSubscriberToken());
  env.COMMISSIONS_DB.exec("INSERT INTO newsletter_subscribers (email, status, token, created_at) VALUES ('angry@example.com', 'complained', ?, '2026-11-01T00:00:00Z')", newSubscriberToken());
  await answer('in@example.com');
  await answer('gone@example.com');
  await answer('angry@example.com');
  for (const each of answers) assert.deepEqual(each, answers[0]);
  assert.deepEqual(sent(env).map((message) => message.to), ['new@example.com']);
  assert.equal(subscriber(env, 'in@example.com').status, 'subscribed');
  assert.equal(subscriber(env, 'gone@example.com').status, 'bounced');
  assert.equal(subscriber(env, 'angry@example.com').status, 'complained');
});

test('a pending address is emailed again only after ten minutes, with the same link, and at most five times', async () => {
  const env = await newsletterEnv();
  await signUp(env, 'pat@example.com');
  const { token } = subscriber(env, 'pat@example.com');
  const age = (minutes) => env.COMMISSIONS_DB.exec('UPDATE newsletter_subscribers SET confirm_sent_at = ?',
    new Date(Date.now() - minutes * 60_000).toISOString());
  age(9);
  await signUp(env, 'pat@example.com');
  assert.equal(sent(env).length, 1);
  for (let round = 0; round < 6; round++) {
    age(11);
    await signUp(env, 'pat@example.com');
  }
  assert.equal(sent(env).length, 5);
  assert.ok(sent(env).every((message) => tokenIn(message) === token));
  assert.equal(subscriber(env, 'pat@example.com').confirm_sends, 5);
});

test('a confirmation email that doesn’t go out is tried again on the next sign-up', async () => {
  const env = await newsletterEnv();
  env.COMMISSION_EMAIL.fail = 'E_INTERNAL_SERVER_ERROR';
  const { response } = await signUp(env, 'pat@example.com');
  assert.equal(response.status, 303);
  let row = subscriber(env, 'pat@example.com');
  assert.equal(row.confirm_sent_at, null);
  assert.equal(row.confirm_sends, 0);
  env.COMMISSION_EMAIL.fail = null;
  await signUp(env, 'pat@example.com');
  row = subscriber(env, 'pat@example.com');
  assert.equal(sent(env).length, 1);
  assert.equal(row.confirm_sends, 1);

  // Without the binding (tests, wrangler dev without one) nothing is sent and nothing is lost.
  const bare = await newsletterEnv({ email: false });
  assert.equal((await signUp(bare, 'sam@example.com')).response.status, 303);
  assert.equal(subscriber(bare, 'sam@example.com').status, 'pending');
  assert.equal(subscriber(bare, 'sam@example.com').confirm_sent_at, null);
});

test('confirmation emails stop for the day past the cap across the whole list, and plus-addresses count', async () => {
  const env = await newsletterEnv();
  // The cap's worth of addresses already emailed in the last 24 hours, as a flood would leave it.
  const recent = new Date(Date.now() - 60 * 60_000).toISOString();
  for (let n = 0; n < NEWSLETTER_CONFIRM_DAILY_MAX - 1; n++) {
    env.COMMISSIONS_DB.exec(`INSERT INTO newsletter_subscribers (email, status, token, created_at, confirm_sent_at, confirm_sends)
      VALUES (?, 'pending', ?, ?, ?, 1)`, `victim+${n}@example.com`, newSubscriberToken(), recent, recent);
  }
  // One left under the cap: this one is emailed, and the next isn't, though it answers the same.
  const last = await signUp(env, 'victim+last@example.com');
  assert.equal(sent(env).length, 1);
  const over = await signUp(env, 'pat@example.com');
  assert.deepEqual([over.response.status, over.response.headers.get('Location')], [last.response.status, last.response.headers.get('Location')]);
  assert.equal(sent(env).length, 1);
  assert.equal(subscriber(env, 'pat@example.com').status, 'pending');
  assert.equal(subscriber(env, 'pat@example.com').confirm_sent_at, null);
  // The admin says so.
  const overview = await (await call(env, '/commission/admin/newsletter', {}, null, LOCAL)).text();
  assert.match(overview, new RegExp(`${NEWSLETTER_CONFIRM_DAILY_MAX} confirmation emails in the last 24 hours`));

  // A day on, the flood's emails have aged out, and signing up again sends it.
  env.COMMISSIONS_DB.exec('UPDATE newsletter_subscribers SET confirm_sent_at = ? WHERE confirm_sent_at IS NOT NULL',
    new Date(Date.now() - 25 * 60 * 60_000).toISOString());
  await signUp(env, 'pat@example.com');
  assert.deepEqual(sent(env).map((message) => message.to), ['victim+last@example.com', 'pat@example.com']);
});

test('a failed human check, a bad address, the rate limit and the hidden field all stop a sign-up', async () => {
  const env = await newsletterEnv();
  const failed = await signUp(env, 'pat@example.com', { outcome: { success: false } });
  assert.equal(failed.response.status, 403);
  assert.match(await failed.response.text(), /The human check didn’t go through\./);
  const elsewhere = await signUp(env, 'pat@example.com', { outcome: { success: true, action: 'commission' } });
  assert.equal(elsewhere.response.status, 403);

  for (const bad of ['not an address', 'a@b.com, c@d.com', '<pat@example.com>', 'pat@example', '']) {
    const { response, turnstile } = await signUp(env, bad);
    assert.equal(response.status, 400, bad);
    assert.equal(turnstile.length, 0, bad);
  }

  const bot = await signUp(env, 'bot@example.com', { fields: { website: 'spam' } });
  assert.equal(bot.response.status, 303);
  assert.equal(bot.turnstile.length, 0);

  const limited = await newsletterEnv({ NEWSLETTER_LIMIT: fakeRateLimit(false) });
  const over = await signUp(limited, 'pat@example.com', { ip: '2001:db8:1:2:3:4:5:6' });
  assert.equal(over.response.status, 429);
  assert.equal(over.turnstile.length, 0);
  assert.deepEqual(limited.NEWSLETTER_LIMIT.calls, [{ key: '2001:db8:1:2::/64' }]);

  assert.equal(env.COMMISSIONS_DB.rows('newsletter_subscribers').length, 0);
  assert.equal(limited.COMMISSIONS_DB.rows('newsletter_subscribers').length, 0);
  assert.equal(sent(env).length, 0);
});

test('confirming takes a press of the button: the link only shows it', async () => {
  const env = await newsletterEnv();
  await signUp(env, 'pat@example.com');
  const token = tokenIn(sent(env)[0]);

  const shown = await call(env, `/newsletter/confirm?t=${token}`);
  assert.equal(shown.status, 200);
  assert.equal(shown.headers.get('Cache-Control'), 'no-store');
  assert.equal(shown.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal(shown.headers.get('Referrer-Policy'), 'same-origin');
  const html = await shown.text();
  assert.match(html, /<form class="commission-form" method="post" action="\/newsletter\/confirm">/);
  assert.match(html, new RegExp(`<input type="hidden" name="t" value="${token}">`));
  assert.equal(subscriber(env, 'pat@example.com').status, 'pending');

  // From somewhere else: refused.
  const forged = await call(env, '/newsletter/confirm', post('/newsletter/confirm', { t: token }, { Origin: 'https://evil.example' }));
  assert.equal(forged.status, 403);
  assert.equal(subscriber(env, 'pat@example.com').status, 'pending');

  const pressed = await call(env, '/newsletter/confirm', post('/newsletter/confirm', { t: token }));
  assert.equal(pressed.status, 200);
  assert.match(await pressed.text(), /You’re signed up\./);
  const row = subscriber(env, 'pat@example.com');
  assert.equal(row.status, 'subscribed');
  assert.ok(row.confirmed_at);

  // A second press, and the link again: still signed up.
  assert.match(await (await call(env, '/newsletter/confirm', post('/newsletter/confirm', { t: token }))).text(), /You’re signed up\./);
  assert.match(await (await call(env, `/newsletter/confirm?t=${token}`)).text(), /You’re signed up\./);

  // A token that isn't one.
  assert.equal((await call(env, '/newsletter/confirm?t=nope')).status, 404);
  assert.equal((await call(env, `/newsletter/confirm?t=${newSubscriberToken()}`)).status, 404);
});

test('a confirmation link expires after seven days, and signing up again brings it back', async () => {
  const env = await newsletterEnv();
  await signUp(env, 'pat@example.com');
  const old = tokenIn(sent(env)[0]);
  env.COMMISSIONS_DB.exec('UPDATE newsletter_subscribers SET confirm_sent_at = ?', new Date(Date.now() - 8 * 86_400_000).toISOString());

  assert.equal((await call(env, `/newsletter/confirm?t=${old}`)).status, 404);
  const late = await call(env, '/newsletter/confirm', post('/newsletter/confirm', { t: old }));
  assert.equal(late.status, 404);
  assert.match(await late.text(), /That link has expired/);
  assert.equal(subscriber(env, 'pat@example.com').status, 'pending');

  await signUp(env, 'pat@example.com');
  assert.equal(sent(env).length, 2);
  // The same token: an address keeps it for good (see subscribeAddress).
  const fresh = tokenIn(sent(env)[1]);
  assert.equal(fresh, old);
  assert.equal(subscriber(env, 'pat@example.com').confirm_sends, 1);
  assert.equal((await call(env, '/newsletter/confirm', post('/newsletter/confirm', { t: fresh }))).status, 200);
  assert.equal(subscriber(env, 'pat@example.com').status, 'subscribed');
});

async function subscribed(env, email = 'pat@example.com') {
  await signUp(env, email);
  const token = tokenIn(sent(env).at(-1));
  await call(env, '/newsletter/confirm', post('/newsletter/confirm', { t: token }));
  assert.equal(subscriber(env, email).status, 'subscribed');
  return token;
}

test('unsubscribing from the page takes a press of its button', async () => {
  const env = await newsletterEnv();
  const token = await subscribed(env);
  const shown = await call(env, `/newsletter/unsubscribe?t=${token}`);
  assert.equal(shown.status, 200);
  assert.equal(shown.headers.get('Cache-Control'), 'no-store');
  const html = await shown.text();
  assert.match(html, /Stop my emails to pat@example\.com\?/);
  assert.match(html, /action="\/newsletter\/unsubscribe"/);
  assert.equal(subscriber(env, 'pat@example.com').status, 'subscribed');

  const forged = await call(env, '/newsletter/unsubscribe', post('', { t: token }, { Origin: 'https://evil.example' }));
  assert.equal(forged.status, 403);
  assert.equal(subscriber(env, 'pat@example.com').status, 'subscribed');

  const pressed = await call(env, '/newsletter/unsubscribe', post('', { t: token }));
  assert.equal(pressed.status, 200);
  assert.match(await pressed.text(), /You’re unsubscribed\./);
  const row = subscriber(env, 'pat@example.com');
  assert.equal(row.status, 'unsubscribed');
  assert.ok(row.unsubscribed_at);
  // The link afterwards just says so.
  assert.match(await (await call(env, `/newsletter/unsubscribe?t=${token}`)).text(), /You’re unsubscribed\./);
  assert.equal((await call(env, `/newsletter/unsubscribe?t=${newSubscriberToken()}`)).status, 404);
});

test('a mail program’s one-click unsubscribe (RFC 8058) works with no Origin, however it encodes the body', async () => {
  const env = await newsletterEnv();
  const tokens = [await subscribed(env, 'a@example.com'), await subscribed(env, 'b@example.com'), await subscribed(env, 'c@example.com')];

  // urlencoded, with a length, as Gmail sends it.
  const first = await call(env, `/newsletter/unsubscribe?t=${tokens[0]}`, urlencoded({ 'List-Unsubscribe': 'One-Click' }));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.equal(subscriber(env, 'a@example.com').status, 'unsubscribed');

  // multipart/form-data.
  const second = await call(env, `/newsletter/unsubscribe?t=${tokens[1]}`, await form({ 'List-Unsubscribe': 'One-Click' }));
  assert.equal(second.status, 200);
  assert.equal(subscriber(env, 'b@example.com').status, 'unsubscribed');

  // No Content-Type and no Content-Length (a streamed body).
  const stream = new Blob(['List-Unsubscribe=One-Click']).stream();
  const third = await call(env, `/newsletter/unsubscribe?t=${tokens[2]}`, { method: 'POST', body: stream, duplex: 'half' });
  assert.equal(third.status, 200);
  assert.equal(subscriber(env, 'c@example.com').status, 'unsubscribed');

  // An unknown token, and a body too big to be one.
  assert.equal((await call(env, `/newsletter/unsubscribe?t=${newSubscriberToken()}`, urlencoded({ 'List-Unsubscribe': 'One-Click' }))).status, 404);
  const huge = await call(env, `/newsletter/unsubscribe?t=${tokens[0]}`, { method: 'POST', body: 'x'.repeat(20_000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(huge.status, 413);
});

test('signing up again after unsubscribing means confirming again, and old unsubscribe links still work', async () => {
  const env = await newsletterEnv();
  const old = await subscribed(env);
  await call(env, `/newsletter/unsubscribe?t=${old}`, urlencoded({ 'List-Unsubscribe': 'One-Click' }));
  // The link alone can't put them back on.
  assert.equal((await call(env, '/newsletter/confirm', post('', { t: old }))).status, 404);
  assert.equal(subscriber(env, 'pat@example.com').status, 'unsubscribed');
  const before = sent(env).length;

  const { response } = await signUp(env, 'pat@example.com');
  assert.equal(response.headers.get('Location'), '/newsletter?sent');
  const row = subscriber(env, 'pat@example.com');
  assert.equal(row.status, 'pending');
  assert.equal(row.unsubscribed_at, null);
  assert.equal(sent(env).length, before + 1);
  assert.equal((await call(env, '/newsletter/confirm', post('', { t: tokenIn(sent(env).at(-1)) }))).status, 200);
  assert.equal(subscriber(env, 'pat@example.com').status, 'subscribed');

  // Mail programs keep each email's List-Unsubscribe link. The one in an email from before they
  // left still takes them off with one press.
  const oneClick = await call(env, `/newsletter/unsubscribe?t=${old}`, urlencoded({ 'List-Unsubscribe': 'One-Click' }));
  assert.equal(oneClick.status, 200);
  assert.equal(subscriber(env, 'pat@example.com').status, 'unsubscribed');
});

test('a bounced or complained address stays that way when its unsubscribe link is used', async () => {
  const env = await newsletterEnv();
  const token = await subscribed(env);
  env.COMMISSIONS_DB.exec("UPDATE newsletter_subscribers SET status = 'complained'");
  const response = await call(env, `/newsletter/unsubscribe?t=${token}`, urlencoded({ 'List-Unsubscribe': 'One-Click' }));
  assert.equal(response.status, 200);
  assert.equal(subscriber(env, 'pat@example.com').status, 'complained');
});

test('an issue has a page once it’s going out, and the sign-up page lists it; drafts don’t', async () => {
  const env = await newsletterEnv();
  const add = (slug, subject, status, started) => env.COMMISSIONS_DB.exec(`INSERT INTO newsletter_issues
    (slug, subject, body_text, status, created_at, send_started_at) VALUES (?, ?, ?, ?, '2026-11-30T12:00:00Z', ?)`,
  slug, subject, 'Hello <b>there</b>.\n\nA [new song](https://songaday.studio/today) and **news**.', status, started);
  add('december', 'December & <more>', 'sent', '2026-12-01T15:00:00Z');
  add('secret-draft', 'Not yet', 'draft', null);

  const page = await call(env, '/newsletter/december');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<title>December &amp; &lt;more&gt; · Song A Day Studio<\/title>/);
  assert.match(html, /<h1>December &amp; &lt;more&gt;<\/h1>/);
  assert.match(html, /December 1, 2026/);
  assert.match(html, /<p>Hello &lt;b&gt;there&lt;\/b&gt;\.<\/p>/);
  assert.match(html, /<a href="https:\/\/songaday\.studio\/today">new song<\/a> and <strong>news<\/strong>\./);

  assert.equal((await call(env, '/newsletter/secret-draft')).status, 404);
  assert.equal((await call(env, '/newsletter/nothing-here')).status, 404);
  assert.equal((await call(env, '/newsletter/december', urlencoded({}))).status, 405);
  const list = await (await call(env, '/newsletter')).text();
  assert.match(list, /<h2 id="past-title">Past emails<\/h2>/);
  assert.match(list, /<a href="\/newsletter\/december">December &amp; &lt;more&gt;<\/a>, December 1, 2026/);
  assert.doesNotMatch(list, /secret-draft|Not yet/);
});

test('an issue’s page shares as itself, not as the sign-up page', async () => {
  const env = await newsletterEnv();
  env.COMMISSIONS_DB.exec(`INSERT INTO newsletter_issues (slug, subject, body_text, status, created_at, send_started_at)
    VALUES ('december', 'December news', 'Hi.', 'sent', '2026-11-30T12:00:00Z', '2026-12-01T15:00:00Z')`);
  const html = await (await call(env, '/newsletter/december')).text();
  assert.match(html, /<meta property="og:title" content="December news · Song A Day Studio">/);
  assert.match(html, /<meta property="og:url" content="https:\/\/songaday\.studio\/newsletter\/december">/);
  assert.match(html, /<meta property="og:image" content="https:\/\/songaday\.studio\/assets\/images\/share\/newsletter\.png">/);
});

test('deployed before migration 0007: the pages still answer, the admin says what to do, and the cron is quiet', async () => {
  const root = new URL('../commission-migrations/', import.meta.url);
  const older = (await Promise.all(['0001_commissions.sql', '0006_writing.sql'].map((name) => readFile(new URL(name, root), 'utf8')))).join('\n');
  const env = await newsletterEnv({ COMMISSIONS_DB: fakeD1(older), NEWSLETTER_SIGNUPS: '' });
  for (const path of ['/newsletter', '/subscribe']) {
    const response = await call(env, path);
    const final = response.status === 301 || response.status === 302 ? await call(env, response.headers.get('Location').replace(SITE, '')) : response;
    assert.equal(final.status, 200, path);
    assert.match(await final.text(), /Sign-ups open soon\./, path);
  }
  assert.equal((await call(env, '/newsletter/december')).status, 404);
  const admin = await call(env, '/commission/admin/newsletter', {}, null, LOCAL);
  assert.equal(admin.status, 503);
  assert.match(await admin.text(), /Apply migration 0007/);
  const summary = await runNewsletterSending({ ...env, AWS_SES_REGION: 'us-east-1' });
  assert.equal(summary.claimed, 0);
});

test('the routes: tidy addresses, other words for the page, and the SES endpoint refusing what isn’t from SNS', async () => {
  const env = await newsletterEnv();
  for (const [path, location] of [['/Newsletter', '/newsletter'], ['/NEWSLETTER/December/', '/newsletter/december']]) {
    const response = await call(env, path);
    assert.equal(response.status, 302, path);
    assert.equal(response.headers.get('Location'), location, path);
  }
  assert.equal((await call(env, '/newsletter/')).status, 200);
  for (const word of ['/subscribe', '/mailing-list']) {
    const response = await call(env, word);
    assert.equal(response.status, 302, word);
    assert.equal(response.headers.get('Location'), '/newsletter', word);
  }
  assert.equal((await call(env, '/newsletter/subscribe')).status, 303);
  assert.equal((await call(env, '/newsletter', urlencoded({}))).status, 405);
  assert.equal((await call(env, '/newsletter/ses-events', urlencoded({}))).status, 400);
  assert.equal((await call(env, '/newsletter/ses-events')).status, 405);
});

// ---- The renderer --------------------------------------------------------------------------

const ISSUE = {
  slug: 'december',
  subject: 'December\r\nBcc: everyone@example.com',
  body_text: 'Hi,\r\n\r\nNew song: https://songaday.studio/today.\nAnd [the store](https://songaday.studio/store/).\n\n'
    + '<script>alert(1)</script> [bad](javascript:alert(1)) http://plain.example **big news** '
    + '(see https://en.wikipedia.org/wiki/Song_(disambiguation))'
};
const ENV = { SITE_ORIGIN: 'https://songaday.studio', NEWSLETTER_POSTAL_ADDRESS: 'PO Box 1\nSomewhere, CT 06000' };
const TOKEN = 'A'.repeat(43);

test('an issue email has a text and an HTML part, the footer, and the List-Unsubscribe headers', () => {
  const email = renderIssueEmail(ENV, ISSUE, { token: TOKEN });
  const unsubscribe = `https://songaday.studio/newsletter/unsubscribe?t=${TOKEN}`;
  assert.equal(email.subject, 'December Bcc: everyone@example.com');
  assert.deepEqual(email.headers, { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
  assert.deepEqual(listUnsubscribeHeaders(ENV, TOKEN), email.headers);

  assert.match(email.text, /^Hi,\n\nNew song: https:\/\/songaday\.studio\/today\.\nAnd the store \(https:\/\/songaday\.studio\/store\/\)\./);
  assert.match(email.text, /big news/);
  assert.doesNotMatch(email.text, /\*\*/);
  assert.ok(email.text.includes(`Unsubscribe: ${unsubscribe}`));
  assert.ok(email.text.includes('Read it on the web: https://songaday.studio/newsletter/december'));
  assert.ok(email.text.includes('PO Box 1\nSomewhere, CT 06000'));

  assert.ok(email.html.includes('<a href="https://songaday.studio/today" style="color:#e6203f">https://songaday.studio/today</a>.<br>'));
  assert.ok(email.html.includes('<a href="https://songaday.studio/store/" style="color:#e6203f">the store</a>'));
  assert.ok(email.html.includes('&lt;script&gt;alert(1)&lt;/script&gt; [bad](javascript:alert(1)) http://plain.example <strong>big news</strong>'));
  assert.ok(email.html.includes('<a href="https://en.wikipedia.org/wiki/Song_(disambiguation)" style="color:#e6203f">https://en.wikipedia.org/wiki/Song_(disambiguation)</a>)'));
  assert.doesNotMatch(email.html, /<script|href="javascript|href="http:/);
  assert.ok(email.html.includes(`<a href="${unsubscribe}" style="color:#555555">Unsubscribe</a>`));
  assert.ok(email.html.includes('PO Box 1<br>Somewhere, CT 06000'));
});

test('no email to the list can be made without a postal address; the preview shows what’s missing', () => {
  const env = { SITE_ORIGIN: 'https://songaday.studio', NEWSLETTER_POSTAL_ADDRESS: '  ' };
  assert.match(newsletterSendProblem(env), /NEWSLETTER_POSTAL_ADDRESS/);
  assert.equal(newsletterSendProblem(ENV), null);
  assert.throws(() => renderIssueEmail(env, ISSUE, { token: TOKEN }), NewsletterConfigError);
  assert.match(renderIssueEmail(env, ISSUE, { token: TOKEN }, { preview: true }).text, /No postal address yet/);
});

test('the small helpers: addresses, tokens, subjects and paragraphs', () => {
  assert.equal(normalizeEmail(' Pat@Example.COM '), 'pat@example.com');
  for (const bad of ['pat', 'pat@example', 'a@b.com;c@d.com', 'pät@example.com', `${'a'.repeat(250)}@example.com`]) assert.equal(normalizeEmail(bad), null, bad);
  const token = newSubscriberToken();
  assert.match(token, SUBSCRIBER_TOKEN);
  assert.notEqual(token, newSubscriberToken());
  assert.equal(cleanSubject('  One\r\n\ttwo  '), 'One two');
  assert.equal(cleanSubject('x'.repeat(500)).length, 200);
  assert.deepEqual(renderIssueBody('One\n\n\n\nTwo\nlines'), { text: 'One\n\nTwo\nlines', html: '<p>One</p>\n<p>Two<br>lines</p>' });
});
