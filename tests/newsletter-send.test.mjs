// The newsletter's admin (/commission/admin/newsletter), sending an issue through a fake Amazon
// SES on the */5 cron, and SES's bounce and complaint reports through a fake SNS. Offline.
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import worker from '../worker.mjs';
import { LOCAL, SITE, accessKeys, accessToken, call, commissionEnv, fakeFetch, urlencoded } from './fake-cloudflare.mjs';
import { NEWSLETTER_MAX_ATTEMPTS, NEWSLETTER_SLUG } from '../newsletter-config.mjs';
import { queueIssue, runNewsletterSending } from '../newsletter-send.mjs';
import { clearSnsCertCache } from '../sns.mjs';

const SES_URL = 'https://email.us-east-1.amazonaws.com/v2/email/outbound-emails';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:songaday-newsletter-ses';
const READY = {
  AWS_SES_REGION: 'us-east-1', AWS_SES_ACCESS_KEY_ID: 'AKIDTEST', AWS_SES_SECRET_ACCESS_KEY: 'secret',
  NEWSLETTER_FROM_EMAIL: 'jonathan@news.songaday.studio', NEWSLETTER_FROM_NAME: 'Jonathan Mann',
  NEWSLETTER_POSTAL_ADDRESS: 'PO Box 1\nSomewhere, CT 06000', NEWSLETTER_SNS_TOPIC_ARN: TOPIC, NEWSLETTER_SIGNUPS: 'open'
};

const newsletterEnv = (overrides = {}) => commissionEnv({ email: true, ...READY, ...overrides });
const FAST = { perSecond: Infinity };

let ids = 0;
// An address straight into the table, in any state.
function addSubscriber(env, email, status = 'subscribed') {
  const token = `t${String(++ids).padStart(42, '0')}`;
  env.COMMISSIONS_DB.exec(`INSERT INTO newsletter_subscribers (email, status, token, source, created_at, confirmed_at)
    VALUES (?, ?, ?, 'web', '2026-11-30T12:00:00.000Z', ?)`, email, status, token, status === 'subscribed' ? '2026-11-30T12:05:00.000Z' : null);
  return token;
}

const admin = (env, path, init = {}) => call(env, path, init, null, LOCAL);
const adminPost = (env, path, fields) => admin(env, path, urlencoded(fields, { Origin: LOCAL }));

// A draft made through the admin's own form. Returns its id.
async function draft(env, { subject = 'December news', body = 'Hi,\n\nA new song: https://songaday.studio/today.', slug = '' } = {}) {
  const response = await adminPost(env, '/commission/admin/newsletter/new', { action: 'save', subject, body, slug });
  assert.equal(response.status, 303);
  return Number(/\/newsletter\/(\d+)\?done=created$/.exec(response.headers.get('Location'))[1]);
}

// SES that answers by address: `answer(to, call)` returns a Response, or nothing for success.
function fakeSes(answer = () => null) {
  let n = 0;
  return fakeFetch([[SES_URL, (request) => {
    const body = JSON.parse(request.body);
    return answer(body.Destination.ToAddresses[0], request) ?? Response.json({ MessageId: `ses-${++n}` });
  }]]);
}
const sesError = (status, type) => new Response(JSON.stringify({ message: 'nope for someone@example.com' }), { status, headers: { 'x-amzn-ErrorType': `${type}:http://internal.amazon.com/` } });
const recipients = (stub) => stub.calls.filter((entry) => entry.url === SES_URL).map((entry) => JSON.parse(entry.body).Destination.ToAddresses[0]);
const delivery = (env, email) => env.COMMISSIONS_DB.one(`SELECT d.* FROM newsletter_deliveries d JOIN newsletter_subscribers s ON s.id = d.subscriber_id WHERE s.email = ?`, email);
const issueRow = (env, id) => env.COMMISSIONS_DB.one('SELECT * FROM newsletter_issues WHERE id = ?', id);

// ---- The admin ------------------------------------------------------------------------------

test('the newsletter admin needs the same Access sign-in as the commission admin, and posts from its own origin', async () => {
  const team = 'https://newsletter-team.cloudflareaccess.com';
  const keys = await accessKeys();
  const env = await newsletterEnv({ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: 'aud-tag', ADMIN_EMAILS: 'jonathan@example.com', COMMISSION_ADMIN_LOCAL: '' });
  const certs = fakeFetch([[`${team}/cdn-cgi/access/certs`, () => ({ keys: [keys.jwk] })]]);
  for (const path of ['/commission/admin/newsletter', '/commission/admin/newsletter/subscribers.csv', '/commission/admin/newsletter/new']) {
    assert.equal((await call(env, path, {}, certs)).status, 403, path);
  }
  const stranger = await accessToken(keys, { aud: ['aud-tag'], iss: team, email: 'someone@example.com' });
  assert.equal((await call(env, '/commission/admin/newsletter', { headers: { 'Cf-Access-Jwt-Assertion': stranger } }, certs)).status, 403);
  const good = await accessToken(keys, { aud: ['aud-tag'], iss: team });
  const page = await call(env, '/commission/admin/newsletter', { headers: { 'Cf-Access-Jwt-Assertion': good } }, certs);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<h1>Newsletter<\/h1>/);
  // A POST from another site, even with the sign-in, is refused before it touches anything.
  const forged = await call(env, '/commission/admin/newsletter/new', urlencoded({ action: 'save', subject: 'x' }, { 'Cf-Access-Jwt-Assertion': good, Origin: 'https://evil.example' }), certs);
  assert.equal(forged.status, 403);
  assert.equal(env.COMMISSIONS_DB.rows('newsletter_issues').length, 0);

  // Without Access, localhost needs the dev-only var, as the commission admin does.
  const local = await newsletterEnv({ COMMISSION_ADMIN_LOCAL: '' });
  assert.equal((await admin(local, '/commission/admin/newsletter')).status, 403);
});

test('the overview counts addresses by status and lists emails; the commission admin links to it', async () => {
  const env = await newsletterEnv({ NEWSLETTER_POSTAL_ADDRESS: '', AWS_SES_SECRET_ACCESS_KEY: '' });
  addSubscriber(env, 'a@example.com');
  addSubscriber(env, 'b@example.com');
  addSubscriber(env, 'c@example.com', 'pending');
  addSubscriber(env, 'd@example.com', 'bounced');
  await draft(env, { subject: 'Hello <there>' });
  const html = await (await admin(env, '/commission/admin/newsletter')).text();
  assert.match(html, /<li>Subscribed 2<\/li>/);
  assert.match(html, /<li>Pending 1<\/li>/);
  assert.match(html, /<li>Bounced 1<\/li>/);
  assert.match(html, /<li>Complained 0<\/li>/);
  assert.match(html, /Hello &lt;there&gt;<\/a> · draft/);
  assert.match(html, /Set NEWSLETTER_POSTAL_ADDRESS/);
  assert.match(html, /Amazon SES isn’t set up/);
  assert.match(await (await admin(env, '/commission/admin')).text(), /href="\/commission\/admin\/newsletter">Newsletter</);
});

test('a draft saves, previews as it will arrive, and gets a free web address', async () => {
  const env = await newsletterEnv();
  const first = await draft(env, { subject: 'Hello, December!' });
  assert.equal(issueRow(env, first).slug, 'hello-december');
  const second = await draft(env, { subject: 'Hello December' });
  assert.equal(issueRow(env, second).slug, 'hello-december-2');
  // A reserved word, a bad address, and no subject are all refused.
  assert.equal((await adminPost(env, '/commission/admin/newsletter/new', { action: 'save', subject: 'x', slug: 'unsubscribe' })).status, 400);
  assert.equal((await adminPost(env, '/commission/admin/newsletter/new', { action: 'save', subject: 'x', slug: 'Bad Slug' })).status, 400);
  assert.equal((await adminPost(env, '/commission/admin/newsletter/new', { action: 'save', subject: '\r\n' })).status, 400);
  // Taking another email's address is refused.
  assert.equal((await adminPost(env, `/commission/admin/newsletter/${second}`, { action: 'save', subject: 'x', slug: 'hello-december' })).status, 409);

  const saved = await adminPost(env, `/commission/admin/newsletter/${first}`, { action: 'save', subject: 'New\r\nBcc: x@example.com', body: '**Big** <b>news</b>', slug: 'big-news' });
  assert.equal(saved.headers.get('Location'), `/commission/admin/newsletter/${first}?done=saved`);
  const row = issueRow(env, first);
  assert.equal(row.subject, 'New Bcc: x@example.com');
  assert.equal(row.slug, 'big-news');

  const preview = await admin(env, `/commission/admin/newsletter/${first}/preview`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('Cache-Control'), 'no-store');
  const html = await preview.text();
  assert.match(html, /<strong>Big<\/strong> &lt;b&gt;news&lt;\/b&gt;/);
  assert.match(html, /PO Box 1<br>Somewhere, CT 06000/);
  assert.match(html, /Unsubscribe<\/a>/);
  // Drafts aren't on the web.
  assert.equal((await call(env, '/newsletter/big-news')).status, 404);
  const page = await (await admin(env, `/commission/admin/newsletter/${first}`)).text();
  assert.match(page, /Send to the list \(0 subscribers\)/);

  assert.equal((await adminPost(env, `/commission/admin/newsletter/${second}`, { action: 'delete' })).status, 303);
  assert.equal(issueRow(env, second), undefined);
});

test('a long web address that’s taken gets a number without two hyphens, so its page is reachable', async () => {
  const env = await newsletterEnv();
  // 80 characters, with a hyphen where the cut for "-2" falls.
  const slug = `${'a'.repeat(74)}-${'b'.repeat(5)}`;
  const first = await draft(env, { subject: 'One', slug });
  const second = await draft(env, { subject: 'Two', slug });
  assert.equal(issueRow(env, first).slug, slug);
  const free = issueRow(env, second).slug;
  assert.equal(free, `${'a'.repeat(74)}-2`);
  assert.ok(NEWSLETTER_SLUG.test(free));
  env.COMMISSIONS_DB.exec("UPDATE newsletter_issues SET status = 'sent', send_started_at = '2026-12-01T15:00:00Z' WHERE id = ?", second);
  assert.equal((await call(env, `/newsletter/${free}`)).status, 200);
});

test('a test goes to Jonathan through SES when it’s set up, and through the Email Service when it isn’t', async () => {
  const env = await newsletterEnv();
  const id = await draft(env);
  const ses = fakeSes();
  const response = await call(env, `/commission/admin/newsletter/${id}`, urlencoded({ action: 'test', subject: 'December news', body: 'Hi' }, { Origin: LOCAL }), ses, LOCAL);
  assert.equal(response.headers.get('Location'), `/commission/admin/newsletter/${id}?done=test`);
  assert.deepEqual(recipients(ses), ['notify@songaday.studio']);
  const body = JSON.parse(ses.calls[0].body);
  assert.equal(body.Content.Simple.Subject.Data, '[Test] December news');
  assert.equal(body.FromEmailAddress, '"Jonathan Mann" <jonathan@news.songaday.studio>');
  // Nobody on the list got anything, and the draft is still a draft.
  assert.equal(issueRow(env, id).status, 'draft');
  assert.equal(env.COMMISSIONS_DB.rows('newsletter_deliveries').length, 0);

  const noSes = await newsletterEnv({ AWS_SES_ACCESS_KEY_ID: '', NEWSLETTER_POSTAL_ADDRESS: '' });
  const other = await draft(noSes);
  await adminPost(noSes, `/commission/admin/newsletter/${other}`, { action: 'test', subject: 'December news', body: 'Hi' });
  assert.equal(noSes.COMMISSION_EMAIL.sent.length, 1);
  assert.equal(noSes.COMMISSION_EMAIL.sent[0].to, 'notify@songaday.studio');
  assert.match(noSes.COMMISSION_EMAIL.sent[0].text, /No postal address yet/);
});

test('sending to the list needs a postal address (and SES), and the confirm step names the count', async () => {
  const env = await newsletterEnv({ NEWSLETTER_POSTAL_ADDRESS: '' });
  addSubscriber(env, 'a@example.com');
  const id = await draft(env);
  const confirm = await (await admin(env, `/commission/admin/newsletter/${id}/send`)).text();
  assert.match(confirm, /Set NEWSLETTER_POSTAL_ADDRESS/);
  assert.doesNotMatch(confirm, /name="action" value="send"/);
  const refused = await adminPost(env, `/commission/admin/newsletter/${id}`, { action: 'send', count: '1' });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /postal address/);
  assert.equal(issueRow(env, id).status, 'draft');
  assert.equal(env.COMMISSIONS_DB.rows('newsletter_deliveries').length, 0);
  assert.ok((await queueIssue(env, id)).problem);
  // Even with an issue already going out (the address removed after Send), the cron sends nothing.
  env.COMMISSIONS_DB.exec(`INSERT INTO newsletter_deliveries (issue_id, subscriber_id) SELECT ?, id FROM newsletter_subscribers`, id);
  env.COMMISSIONS_DB.exec("UPDATE newsletter_issues SET status = 'sending', send_started_at = ?", new Date().toISOString());
  const ses = fakeSes();
  assert.match((await runNewsletterSending(env, { ...FAST, fetch: ses.fetch })).stopped, /NEWSLETTER_POSTAL_ADDRESS/);
  assert.equal(ses.calls.length, 0);
  assert.equal(env.COMMISSIONS_DB.rows('newsletter_deliveries')[0].status, 'queued');

  const ready = await newsletterEnv();
  addSubscriber(ready, 'a@example.com');
  addSubscriber(ready, 'b@example.com');
  const issue = await draft(ready);
  const page = await (await admin(ready, `/commission/admin/newsletter/${issue}/send`)).text();
  assert.match(page, /Send to 2 subscribers<\/button>/);
  assert.match(page, /name="count" value="2"/);
  // Someone confirmed between the page and the press: it asks again.
  addSubscriber(ready, 'c@example.com');
  const changed = await adminPost(ready, `/commission/admin/newsletter/${issue}`, { action: 'send', count: '2' });
  assert.equal(changed.status, 409);
  assert.match(await changed.text(), /3 subscribers now/);
  assert.equal(issueRow(ready, issue).status, 'draft');
});

test('Send queues every subscribed address once; the cron sends with List-Unsubscribe headers and marks it sent', async () => {
  const env = await newsletterEnv();
  const tokens = {
    'a@example.com': addSubscriber(env, 'a@example.com'),
    'b@example.com': addSubscriber(env, 'b@example.com'),
    'c@example.com': addSubscriber(env, 'c@example.com')
  };
  addSubscriber(env, 'pending@example.com', 'pending');
  addSubscriber(env, 'gone@example.com', 'unsubscribed');
  addSubscriber(env, 'bounced@example.com', 'bounced');
  const id = await draft(env, { subject: 'December news', slug: 'december' });

  const sent = await adminPost(env, `/commission/admin/newsletter/${id}`, { action: 'send', count: '3' });
  assert.equal(sent.headers.get('Location'), `/commission/admin/newsletter/${id}?done=sending`);
  assert.equal(issueRow(env, id).status, 'sending');
  assert.equal(issueRow(env, id).recipient_count, 3);
  assert.equal(env.COMMISSIONS_DB.rows('newsletter_deliveries').length, 3);
  // A second press changes nothing.
  assert.equal((await adminPost(env, `/commission/admin/newsletter/${id}`, { action: 'send', count: '3' })).status, 409);
  assert.equal(env.COMMISSIONS_DB.rows('newsletter_deliveries').length, 3);
  // Its web page is up once sending starts, and the sign-up page lists it.
  assert.equal((await call(env, '/newsletter/december')).status, 200);
  assert.match(await (await call(env, '/newsletter')).text(), /href="\/newsletter\/december">December news</);

  // Someone leaves between Send and the cron: skipped.
  env.COMMISSIONS_DB.exec("UPDATE newsletter_subscribers SET status = 'unsubscribed' WHERE email = 'c@example.com'");
  const ses = fakeSes();
  const summary = await runNewsletterSending(env, { ...FAST, fetch: ses.fetch });
  assert.deepEqual({ sent: summary.sent, skipped: summary.skipped, finished: summary.finished }, { sent: 2, skipped: 1, finished: [id] });
  assert.deepEqual(recipients(ses).sort(), ['a@example.com', 'b@example.com']);

  for (const entry of ses.calls) {
    const body = JSON.parse(entry.body);
    const to = body.Destination.ToAddresses[0];
    const headers = Object.fromEntries(body.Content.Simple.Headers.map((header) => [header.Name, header.Value]));
    assert.equal(headers['List-Unsubscribe'], `<${SITE}/newsletter/unsubscribe?t=${tokens[to]}>`);
    assert.equal(headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.equal(body.FromEmailAddress, '"Jonathan Mann" <jonathan@news.songaday.studio>');
    assert.deepEqual(body.ReplyToAddresses, ['jonathan@songaday.studio']);
    assert.equal(body.Content.Simple.Subject.Data, 'December news');
    assert.match(body.Content.Simple.Body.Text.Data, new RegExp(`Unsubscribe: ${SITE}/newsletter/unsubscribe\\?t=${tokens[to]}`));
    assert.match(body.Content.Simple.Body.Text.Data, /PO Box 1\nSomewhere, CT 06000/);
    assert.match(body.Content.Simple.Body.Html.Data, /Read it on the web/);
    assert.match(entry.headers.get('authorization'), /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/us-east-1\/ses\/aws4_request/);
  }
  assert.equal(delivery(env, 'a@example.com').status, 'sent');
  assert.match(delivery(env, 'a@example.com').ses_message_id, /^ses-/);
  assert.equal(delivery(env, 'c@example.com').status, 'skipped');
  assert.equal(issueRow(env, id).status, 'sent');
  assert.ok(issueRow(env, id).sent_at);

  // The one-click unsubscribe in the header works.
  const oneClick = await call(env, `/newsletter/unsubscribe?t=${tokens['a@example.com']}`, urlencoded({ 'List-Unsubscribe': 'One-Click' }));
  assert.equal(oneClick.status, 200);
  assert.equal(env.COMMISSIONS_DB.one("SELECT status FROM newsletter_subscribers WHERE email = 'a@example.com'").status, 'unsubscribed');

  // Nothing left: the next run sends nothing.
  const again = fakeSes();
  assert.equal((await runNewsletterSending(env, { ...FAST, fetch: again.fetch })).claimed, 0);
  assert.equal(again.calls.length, 0);
  const overview = await (await admin(env, '/commission/admin/newsletter')).text();
  assert.match(overview, /December news<\/a> · sent [A-Z][a-z]{2} \d+ to 2 · 1 skipped/);
});

test('a big list goes out in batches, one run at a time', async () => {
  const env = await newsletterEnv();
  for (let n = 0; n < 7; n++) addSubscriber(env, `fan${n}@example.com`);
  const id = await draft(env);
  assert.equal((await queueIssue(env, id)).count, 7);
  const ses = fakeSes();
  assert.equal((await runNewsletterSending(env, { ...FAST, fetch: ses.fetch, batch: 3 })).sent, 3);
  assert.equal(issueRow(env, id).status, 'sending');
  await runNewsletterSending(env, { ...FAST, fetch: ses.fetch, batch: 3 });
  const last = await runNewsletterSending(env, { ...FAST, fetch: ses.fetch, batch: 3 });
  assert.deepEqual(last.finished, [id]);
  assert.equal(recipients(ses).length, 7);
  assert.equal(new Set(recipients(ses)).size, 7);
});

test('throttling is retried on later runs up to the limit; a rejected address fails; a paused account stops the run', async () => {
  const env = await newsletterEnv();
  addSubscriber(env, 'slow@example.com');
  addSubscriber(env, 'bad@example.com');
  addSubscriber(env, 'fine@example.com');
  const id = await draft(env);
  await queueIssue(env, id);
  const ses = fakeSes((to) => to === 'slow@example.com' ? sesError(429, 'TooManyRequestsException')
    : to === 'bad@example.com' ? sesError(400, 'MessageRejected') : null);

  const first = await runNewsletterSending(env, { ...FAST, fetch: ses.fetch });
  assert.deepEqual({ sent: first.sent, failed: first.failed, retry: first.retry }, { sent: 1, failed: 1, retry: 1 });
  assert.equal(delivery(env, 'slow@example.com').status, 'queued');
  assert.equal(delivery(env, 'slow@example.com').last_error, '429 TooManyRequestsException');
  // Only the error's name is kept, never SES's message, which can quote an address.
  assert.equal(delivery(env, 'bad@example.com').last_error, '400 MessageRejected');
  assert.equal(delivery(env, 'bad@example.com').status, 'failed');
  assert.equal(issueRow(env, id).status, 'sending');

  for (let run = 2; run <= NEWSLETTER_MAX_ATTEMPTS; run++) await runNewsletterSending(env, { ...FAST, fetch: ses.fetch });
  assert.equal(delivery(env, 'slow@example.com').status, 'failed');
  assert.equal(delivery(env, 'slow@example.com').attempts, NEWSLETTER_MAX_ATTEMPTS);
  assert.equal(recipients(ses).filter((to) => to === 'slow@example.com').length, NEWSLETTER_MAX_ATTEMPTS);
  assert.equal(issueRow(env, id).status, 'sent');
  assert.match(await (await admin(env, `/commission/admin/newsletter/${id}`)).text(), /Failed 2/);

  // A paused account: the run stops at the first answer, and nothing uses up a try.
  const paused = await newsletterEnv();
  for (let n = 0; n < 4; n++) addSubscriber(paused, `fan${n}@example.com`);
  const issue = await draft(paused);
  await queueIssue(paused, issue);
  const stopped = fakeSes(() => sesError(400, 'SendingPausedException'));
  const run = await runNewsletterSending(paused, { ...FAST, fetch: stopped.fetch, concurrency: 1 });
  assert.equal(run.stopped, '400 SendingPausedException');
  assert.equal(stopped.calls.length, 1);
  for (const row of paused.COMMISSIONS_DB.rows('newsletter_deliveries')) {
    assert.equal(row.status, 'queued');
    assert.equal(row.attempts, 0);
    assert.equal(row.claim_id, null);
  }
  const resumed = fakeSes();
  assert.equal((await runNewsletterSending(paused, { ...FAST, fetch: resumed.fetch })).sent, 4);
});

test('when every address fails (the SES sandbox), the failed ones can be sent again once it’s fixed', async () => {
  const env = await newsletterEnv();
  for (let n = 0; n < 3; n++) addSubscriber(env, `fan${n}@example.com`);
  addSubscriber(env, 'leaver@example.com');
  const id = await draft(env);
  await queueIssue(env, id);
  const sandbox = fakeSes(() => sesError(400, 'MessageRejected'));
  await runNewsletterSending(env, { ...FAST, fetch: sandbox.fetch });
  assert.equal(issueRow(env, id).status, 'sent');
  env.COMMISSIONS_DB.exec("UPDATE newsletter_subscribers SET status = 'unsubscribed' WHERE email = 'leaver@example.com'");

  const page = await (await admin(env, `/commission/admin/newsletter/${id}`)).text();
  assert.match(page, /Failed 4/);
  // Only the three still on the list can go again.
  assert.match(page, /<input type="hidden" name="action" value="retry-failed"><button type="submit" class="quiet">Send again to the 3 that failed<\/button>/);

  const again = await adminPost(env, `/commission/admin/newsletter/${id}`, { action: 'retry-failed' });
  assert.equal(again.headers.get('Location'), `/commission/admin/newsletter/${id}?done=again`);
  assert.equal(issueRow(env, id).status, 'sending');
  assert.equal(issueRow(env, id).sent_at, null);
  assert.equal(delivery(env, 'fan0@example.com').status, 'queued');
  assert.equal(delivery(env, 'fan0@example.com').attempts, 0);
  assert.equal(delivery(env, 'leaver@example.com').status, 'failed');

  const fixed = fakeSes();
  const run = await runNewsletterSending(env, { ...FAST, fetch: fixed.fetch });
  assert.equal(run.sent, 3);
  assert.deepEqual(run.finished, [id]);
  assert.deepEqual(recipients(fixed).sort(), ['fan0@example.com', 'fan1@example.com', 'fan2@example.com']);
  // Nothing left to send again; a draft can't be "sent again".
  const none = await adminPost(env, `/commission/admin/newsletter/${id}`, { action: 'retry-failed' });
  assert.equal(none.headers.get('Location'), `/commission/admin/newsletter/${id}?done=none-failed`);
  assert.equal(issueRow(env, id).status, 'sent');
});

test('a configuration set that doesn’t exist stops the run, and the email’s page says why it waits', async () => {
  const env = await newsletterEnv({ AWS_SES_CONFIGURATION_SET: 'typo' });
  for (let n = 0; n < 3; n++) addSubscriber(env, `fan${n}@example.com`);
  const id = await draft(env);
  await queueIssue(env, id);
  const missing = fakeSes(() => sesError(404, 'NotFoundException'));
  const run = await runNewsletterSending(env, { ...FAST, fetch: missing.fetch, concurrency: 1 });
  assert.equal(run.stopped, '404 NotFoundException');
  assert.equal(missing.calls.length, 1);
  assert.equal(issueRow(env, id).status, 'sending');
  for (const row of env.COMMISSIONS_DB.rows('newsletter_deliveries')) assert.deepEqual([row.status, row.attempts], ['queued', 0]);
  assert.match(await (await admin(env, `/commission/admin/newsletter/${id}`)).text(), /Waiting because Amazon SES said 404 NotFoundException\./);
});

test('two runs at once never send the same email twice, and a dead run’s rows come back after the lease', async () => {
  const env = await newsletterEnv();
  for (let n = 0; n < 10; n++) addSubscriber(env, `fan${n}@example.com`);
  const id = await draft(env);
  await queueIssue(env, id);
  // SES takes a moment, so the two runs are in flight together.
  const slow = fakeFetch([[SES_URL, async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return Response.json({ MessageId: `ses-${JSON.parse(request.body).Destination.ToAddresses[0]}` });
  }]]);
  const [one, two] = await Promise.all([
    runNewsletterSending(env, { ...FAST, fetch: slow.fetch, batch: 6 }),
    runNewsletterSending(env, { ...FAST, fetch: slow.fetch, batch: 6 })
  ]);
  assert.equal(one.sent + two.sent, 10);
  assert.equal(recipients(slow).length, 10);
  assert.equal(new Set(recipients(slow)).size, 10);
  assert.equal(issueRow(env, id).status, 'sent');

  // A run that died: its row is left 'sending'. Inside the lease nobody takes it; after, one does.
  const dead = await newsletterEnv();
  addSubscriber(dead, 'stuck@example.com');
  const issue = await draft(dead);
  await queueIssue(dead, issue);
  const start = new Date('2026-12-01T15:00:00Z');
  dead.COMMISSIONS_DB.exec("UPDATE newsletter_deliveries SET status = 'sending', claimed_at = ?, claim_id = 'dead', attempts = 1", start.toISOString());
  const ses = fakeSes();
  assert.equal((await runNewsletterSending(dead, { ...FAST, fetch: ses.fetch, now: new Date(start.getTime() + 60_000) })).claimed, 0);
  const later = await runNewsletterSending(dead, { ...FAST, fetch: ses.fetch, now: new Date(start.getTime() + 11 * 60_000) });
  assert.equal(later.sent, 1);
  assert.equal(delivery(dead, 'stuck@example.com').attempts, 2);
  assert.equal(issueRow(dead, issue).status, 'sent');
});

test('the */5 cron runs the sender', async () => {
  const env = await newsletterEnv();
  addSubscriber(env, 'a@example.com');
  const id = await draft(env);
  await queueIssue(env, id);
  const ses = fakeSes();
  const waits = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ses.fetch;
  try {
    await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.now() }, env, { waitUntil: (promise) => waits.push(promise) });
    await Promise.allSettled(waits);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(recipients(ses), ['a@example.com']);
  assert.equal(issueRow(env, id).status, 'sent');
});

test('the CSV has every address, and an address can be taken off by hand', async () => {
  const env = await newsletterEnv();
  addSubscriber(env, 'a@example.com');
  addSubscriber(env, '=cmd@example.com', 'pending');
  const csv = await admin(env, '/commission/admin/newsletter/subscribers.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('Content-Type'), /^text\/csv/);
  assert.match(csv.headers.get('Content-Disposition'), /^attachment; filename="newsletter-\d{4}-\d{2}-\d{2}\.csv"$/);
  const lines = (await csv.text()).trim().split('\r\n');
  assert.equal(lines[0], 'email,status,created_at,confirmed_at,unsubscribed_at');
  assert.equal(lines[1], 'a@example.com,subscribed,2026-11-30T12:00:00.000Z,2026-11-30T12:05:00.000Z,');
  // A spreadsheet won't read it as a formula.
  assert.match(lines[2], /^'=cmd@example\.com,pending,/);

  const off = await adminPost(env, '/commission/admin/newsletter/unsubscribe', { email: ' A@Example.com ' });
  assert.equal(off.headers.get('Location'), '/commission/admin/newsletter?done=unsubscribed');
  const row = env.COMMISSIONS_DB.one("SELECT * FROM newsletter_subscribers WHERE email = 'a@example.com'");
  assert.equal(row.status, 'unsubscribed');
  assert.ok(row.unsubscribed_at);
  const missing = await adminPost(env, '/commission/admin/newsletter/unsubscribe', { email: 'nobody@example.com' });
  assert.equal(missing.headers.get('Location'), '/commission/admin/newsletter?done=not-found');

  // Back from Access's sign-in, the browser comes with a GET, and "do it again" leads to the
  // newsletter's page, not to the address that only takes a POST.
  const lost = await admin(env, '/commission/admin/newsletter/unsubscribe?again');
  assert.equal(lost.status, 200);
  assert.match(await lost.text(), /<a href="\/commission\/admin\/newsletter">Go back and do it again<\/a>/);
});

// ---- Bounces and complaints -----------------------------------------------------------------

const CERT_URL = 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0123456789abcdef.pem';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' });

function snsSign(message, privateKey = keys.privateKey) {
  const fields = message.Type === 'Notification'
    ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
    : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  const text = fields.filter((field) => message[field] != null).map((field) => `${field}\n${message[field]}\n`).join('');
  const signer = createSign('RSA-SHA256');
  signer.update(text);
  return { ...message, SignatureVersion: '2', Signature: signer.sign(privateKey, 'base64') };
}

const notification = (report) => snsSign({
  Type: 'Notification', MessageId: crypto.randomUUID(), TopicArn: TOPIC, Message: JSON.stringify(report),
  Timestamp: new Date().toISOString(), SigningCertURL: CERT_URL
});
const bounce = (type, emails) => ({ notificationType: 'Bounce', mail: { messageId: 'ses-1' }, bounce: { bounceType: type, bounceSubType: 'General', bouncedRecipients: emails.map((emailAddress) => ({ emailAddress })) } });
const complaint = (emails, feedback = 'abuse') => ({ notificationType: 'Complaint', mail: { messageId: 'ses-2' }, complaint: { complaintFeedbackType: feedback, complainedRecipients: emails.map((emailAddress) => ({ emailAddress })) } });

function postSns(env, message, extraRoutes = []) {
  const stub = fakeFetch([[CERT_URL, () => new Response(publicPem)], ...extraRoutes]);
  const body = JSON.stringify(message);
  return { stub, response: call(env, '/newsletter/ses-events', { method: 'POST', body, headers: { 'Content-Type': 'text/plain; charset=UTF-8', 'x-amz-sns-message-type': message.Type } }, stub) };
}
const statusOf = (env, email) => env.COMMISSIONS_DB.one('SELECT status, stopped_at FROM newsletter_subscribers WHERE email = ?', email);

test('a hard bounce or a complaint takes an address off for good; a soft bounce changes nothing', async () => {
  clearSnsCertCache();
  const env = await newsletterEnv();
  addSubscriber(env, 'gone@example.com');
  addSubscriber(env, 'full@example.com');
  addSubscriber(env, 'angry@example.com');

  assert.equal((await postSns(env, notification(bounce('Permanent', ['"Gone" <Gone@Example.com>']))).response).status, 200);
  assert.equal(statusOf(env, 'gone@example.com').status, 'bounced');
  assert.ok(statusOf(env, 'gone@example.com').stopped_at);
  assert.equal((await postSns(env, notification(bounce('Transient', ['full@example.com']))).response).status, 200);
  assert.equal(statusOf(env, 'full@example.com').status, 'subscribed');
  assert.equal((await postSns(env, notification(complaint(['angry@example.com']))).response).status, 200);
  assert.equal(statusOf(env, 'angry@example.com').status, 'complained');
  // A later bounce doesn't turn a complaint back into a bounce.
  await postSns(env, notification(bounce('Permanent', ['angry@example.com']))).response;
  assert.equal(statusOf(env, 'angry@example.com').status, 'complained');

  // Signing up again doesn't put a bounced address back, and the answer looks the same.
  const stub = fakeFetch([['https://challenges.cloudflare.com/turnstile/v0/siteverify', () => ({ success: true, action: 'newsletter' })]]);
  const again = await call(env, '/newsletter/subscribe', urlencoded({ email: 'gone@example.com', 'cf-turnstile-response': 'x' }), stub);
  assert.equal(again.headers.get('Location'), '/newsletter?sent');
  assert.equal(statusOf(env, 'gone@example.com').status, 'bounced');

  // And a bounced address queued for an issue is skipped, not mailed.
  addSubscriber(env, 'ok@example.com');
  const id = await draft(env);
  await queueIssue(env, id);
  const ses = fakeSes();
  await runNewsletterSending(env, { ...FAST, fetch: ses.fetch });
  assert.deepEqual(recipients(ses).sort(), ['full@example.com', 'ok@example.com']);
});

test('SNS messages that aren’t signed by SNS, or are for another topic, change nothing', async () => {
  clearSnsCertCache();
  const env = await newsletterEnv();
  addSubscriber(env, 'gone@example.com');
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const forged = snsSign({ ...notification(bounce('Permanent', ['gone@example.com'])), Signature: undefined }, other.privateKey);
  assert.equal((await postSns(env, forged).response).status, 403);
  const tampered = { ...notification(bounce('Permanent', ['someone@example.com'])), Message: JSON.stringify(bounce('Permanent', ['gone@example.com'])) };
  assert.equal((await postSns(env, tampered).response).status, 403);
  const elsewhere = { ...notification(bounce('Permanent', ['gone@example.com'])), SigningCertURL: 'https://evil.example/SimpleNotificationService-1.pem' };
  assert.equal((await postSns(env, elsewhere).response).status, 403);
  const noTopic = await newsletterEnv({ NEWSLETTER_SNS_TOPIC_ARN: '' });
  addSubscriber(noTopic, 'gone@example.com');
  assert.equal((await postSns(noTopic, notification(bounce('Permanent', ['gone@example.com']))).response).status, 403);
  assert.equal(statusOf(env, 'gone@example.com').status, 'subscribed');
  assert.equal((await call(env, '/newsletter/ses-events', { method: 'POST', body: 'not json' })).status, 400);
});

test('when SNS’s certificate can’t be fetched, the answer is a 503, so SNS sends the message again', async () => {
  clearSnsCertCache();
  const env = await newsletterEnv();
  addSubscriber(env, 'gone@example.com');
  const message = notification(bounce('Permanent', ['gone@example.com']));
  const down = fakeFetch([[CERT_URL, () => new Response('busy', { status: 503 })]]);
  const failed = await call(env, '/newsletter/ses-events', { method: 'POST', body: JSON.stringify(message) }, down);
  assert.equal(failed.status, 503);
  assert.equal(statusOf(env, 'gone@example.com').status, 'subscribed');
  // SNS's retry, once the host answers, goes through.
  assert.equal((await postSns(env, message).response).status, 200);
  assert.equal(statusOf(env, 'gone@example.com').status, 'bounced');
});

test('the topic’s subscription is confirmed by visiting SNS’s own SubscribeURL', async () => {
  clearSnsCertCache();
  const env = await newsletterEnv();
  const subscribeUrl = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(TOPIC)}&Token=abc`;
  const message = snsSign({
    Type: 'SubscriptionConfirmation', MessageId: 'm-1', TopicArn: TOPIC, Token: 'abc', Message: 'You have chosen to subscribe',
    SubscribeURL: subscribeUrl, Timestamp: new Date().toISOString(), SigningCertURL: CERT_URL
  });
  const { stub, response } = postSns(env, message, [[subscribeUrl, () => new Response('<ConfirmSubscriptionResponse/>')]]);
  assert.equal((await response).status, 200);
  assert.ok(stub.calls.some((entry) => entry.url === subscribeUrl));
});
