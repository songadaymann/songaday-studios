// Jonathan's admin at /commission/admin: the Access check, the queue, delivering, marking paid,
// every move a request can make, and the outbox.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { flushOutbox } from '../commission-email.mjs';
import {
  LOCAL, accessKeys, accessToken, audio, call, commissionEnv, deliver, fakeEmail, fakeFetch, form, makeRequest, markSent, urlencoded
} from './fake-cloudflare.mjs';

const ADMIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
let teams = 0;

// Access set up for a fresh team domain (the cert cache is per team), with its signing key.
async function withAccess(overrides = {}) {
  const team = `https://team${++teams}.cloudflareaccess.com`;
  const keys = await accessKeys();
  const env = await commissionEnv({ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: 'aud-tag', ADMIN_EMAILS: 'Jonathan@Example.com, other@example.com', ...overrides });
  const certs = fakeFetch([[`${team}/cdn-cgi/access/certs`, () => ({ keys: [keys.jwk], public_cert: { kid: keys.kid } })]]);
  const token = (claims = {}) => accessToken(keys, { aud: ['aud-tag'], iss: team, ...claims });
  return { env, team, keys, certs, token };
}

const asAdmin = (env, path, init = {}) => call(env, path, init, null, LOCAL);
const post = (env, id, fields) => asAdmin(env, `/commission/admin/${id}`, urlencoded({ form_id: crypto.randomUUID().replaceAll('-', ''), ...fields }, { Origin: LOCAL }));

test('without Access set up, the admin works only on localhost, and only with the dev-only var', async () => {
  const env = await commissionEnv();
  const remote = await call(env, '/commission/admin');
  assert.equal(remote.status, 403);
  assert.match(await remote.text(), /isn’t set up yet/);
  assert.equal((await call(env, '/commission/admin', {}, null, 'https://songaday-studios.example.workers.dev')).status, 403);
  const local = await asAdmin(env, '/commission/admin');
  assert.equal(local.status, 200);
  assert.match(await local.text(), /Signed in as local \(wrangler dev\)/);
  // wrangler dev shows every request as localhost, a phone on the Wi-Fi's included.
  const { COMMISSION_ADMIN_LOCAL, ...exposed } = env;
  assert.equal(COMMISSION_ADMIN_LOCAL, 'yes');
  assert.equal((await asAdmin(exposed, '/commission/admin')).status, 403);
  assert.equal((await asAdmin({ ...exposed, COMMISSION_ADMIN_LOCAL: 'true' }, '/commission/admin')).status, 403);
});

test('signed in through Access, the header has Sign out, which goes to Access’s logout and back to the admin', async () => {
  const { env, certs, token } = await withAccess();
  const headers = { 'Cf-Access-Jwt-Assertion': await token() };
  const page = await call(env, '/commission/admin', { headers }, certs);
  assert.match(await page.text(), /Signed in as jonathan@example\.com · <a href="\/commission\/admin\/sign-out">Sign out<\/a>/);
  const out = await call(env, '/commission/admin/sign-out', { headers }, certs);
  assert.equal(out.status, 303);
  const location = new URL(out.headers.get('Location'), 'https://songaday.studio');
  assert.equal(location.pathname, '/cdn-cgi/access/logout');
  // Access refuses a returnTo without the host (400), so it's the whole address.
  assert.equal(location.searchParams.get('returnTo'), 'https://songaday.studio/commission/admin');
  // Without a good token there's no way through, sign-out included.
  assert.equal((await call(env, '/commission/admin/sign-out', {}, certs)).status, 403);
  // wrangler dev has no Access session to end, so no link.
  const local = await asAdmin(await commissionEnv(), '/commission/admin');
  assert.doesNotMatch(await local.text(), /Sign out/);
});

test('a team domain pasted without https:// still works', async () => {
  const { env, team, certs, token } = await withAccess();
  const bare = { ...env, ACCESS_TEAM_DOMAIN: team.replace('https://', '') };
  const response = await call(bare, '/commission/admin', { headers: { 'Cf-Access-Jwt-Assertion': await token() } }, certs);
  assert.equal(response.status, 200);
});

test('with Access, only a good token for this app, from an allowed email, gets in', async () => {
  const { env, team, keys, certs, token } = await withAccess();
  const get = (headers) => call(env, '/commission/admin', { headers }, certs);
  assert.equal((await get({})).status, 403, 'no token');
  const good = await token();
  const response = await get({ 'Cf-Access-Jwt-Assertion': good });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Signed in as jonathan@example\.com/);

  const [header, payload] = good.split('.');
  const other = await accessKeys();
  const cases = {
    'bad signature': `${header}.${payload}.${good.split('.')[2].slice(0, -4)}AAAA`,
    'signed by another key': await accessToken(other, { aud: ['aud-tag'], iss: team, kid: keys.kid }),
    'wrong aud': await token({ aud: ['another-app'] }),
    'wrong iss': await token({ iss: 'https://evil.cloudflareaccess.com' }),
    expired: await token({ exp: Math.floor(Date.now() / 1000) - 120 }),
    'not yet valid': await token({ nbf: Math.floor(Date.now() / 1000) + 600 }),
    'alg none': `${Buffer.from(JSON.stringify({ alg: 'none', kid: keys.kid })).toString('base64url')}.${payload}.`,
    'not allowed': await token({ email: 'stranger@example.com' }),
    junk: 'not-a-token'
  };
  for (const [name, value] of Object.entries(cases)) {
    assert.equal((await get({ 'Cf-Access-Jwt-Assertion': value })).status, 403, name);
  }
  assert.equal((await get({ 'Cf-Access-Jwt-Assertion': await token({ aud: 'aud-tag', email: 'OTHER@example.com' }) })).status, 200, 'aud as a string, email in any case');

  const noList = { ...env };
  delete noList.ADMIN_EMAILS;
  assert.equal((await call(noList, '/commission/admin', { headers: { 'Cf-Access-Jwt-Assertion': good } }, certs)).status, 403);
});

test('with Access set up, localhost needs a token too, and odd spellings never reach the admin without one', async () => {
  const { env, certs, token } = await withAccess();
  assert.equal((await call(env, '/commission/admin', {}, certs, LOCAL)).status, 403);
  for (const path of ['/Commission/Admin', '/commission//admin', '/COMMISSION/ADMIN/1', '//commission/admin', '/commission/admin/emails/', '/commission/Admin/1/memo']) {
    const response = await call(env, path, {}, certs);
    assert.equal(response.status, 403, path);
  }
  // Signed in, an odd spelling is just not found.
  const signed = await call(env, '/Commission/Admin', { headers: { 'Cf-Access-Jwt-Assertion': await token() } }, certs);
  assert.equal(signed.status, 404);
});

test('certs are fetched once, and again once on an unknown key id, not more than once a minute', async () => {
  const { env, certs, token } = await withAccess();
  const good = await token();
  await call(env, '/commission/admin', { headers: { 'Cf-Access-Jwt-Assertion': good } }, certs);
  await call(env, '/commission/admin', { headers: { 'Cf-Access-Jwt-Assertion': good } }, certs);
  assert.equal(certs.calls.length, 1);
  const unknown = await token({ kid: 'rotated-key' });
  assert.equal((await call(env, '/commission/admin', { headers: { 'Cf-Access-Jwt-Assertion': unknown } }, certs)).status, 403);
  assert.equal((await call(env, '/commission/admin', { headers: { 'Cf-Access-Jwt-Assertion': unknown } }, certs)).status, 403);
  assert.equal(certs.calls.length, 2);
  assert.equal((await call(env, '/commission/admin', { headers: { 'Cf-Access-Jwt-Assertion': good } }, certs)).status, 200);
});

test('admin posts must come from the admin itself', async () => {
  const env = await commissionEnv();
  const { id } = await makeRequest(env);
  for (const headers of [{}, { Origin: 'https://evil.example' }, { Origin: 'null' }]) {
    const response = await asAdmin(env, `/commission/admin/${id}`, urlencoded({ action: 'writing' }, headers));
    assert.equal(response.status, 403, JSON.stringify(headers));
  }
  assert.equal(env.COMMISSIONS_DB.one('SELECT status FROM requests').status, 'requested');
  const page = await asAdmin(env, '/commission/admin');
  assert.equal(page.headers.get('Referrer-Policy'), 'same-origin');
});

test('the queue shows every answer, in order, escaped, with deadlines that are close marked', async () => {
  const env = await commissionEnv();
  // Three days after today in New York, which is how the admin counts (not UTC's date, a day
  // ahead from 8pm to midnight there).
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  const soon = new Date(Date.parse(`${today}T12:00:00Z`) + 3 * 86_400_000).toISOString().slice(0, 10);
  await makeRequest(env, { story: 'First in line.\n\nShe loves <b>bold</b> things & https://example.com links.', deadline: soon, video: 'yes' });
  await makeRequest(env, { email: 'b@example.com', kind: 'business', recipient: 'Acme Bees', story: 'A jingle for our honey, please.', may_publish: 'no' });
  const third = await makeRequest(env, { email: 'c@example.com', story: 'Third, with a voice memo.', memo: [audio.m4a(), 'names.m4a', 'audio/mp4'] });
  await deliver(env, 1);
  const response = await asAdmin(env, '/commission/admin');
  assert.equal(response.headers.get('Content-Security-Policy'), ADMIN_CSP);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  const html = await response.text();
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(html, /In line 2 \(0 being written\)/);
  assert.match(html, />In line 2<\/a>/);
  assert.match(html, />Delivered 1<\/a>/);
  const cards = [...html.matchAll(/<article class="card" id="r(\d+)">/g)].map((match) => Number(match[1]));
  assert.deepEqual(cards, [2, third.id]);
  assert.match(html, /<strong>Request 2 · #1 in line<\/strong> · received [A-Z][a-z]{2} \d+ · <span class="tag">BUSINESS<\/span> · <span class="tag">PRIVATE<\/span>/);
  assert.match(html, /<strong>Request 3 · #2 in line<\/strong>[^\n]*PERSONAL<\/span> · <span class="tag">PUBLIC OK<\/span>/);
  assert.match(html, /<dt>For<\/dt><dd>Acme Bees, My sister<\/dd>/);
  assert.match(html, /<dt>From<\/dt><dd>Pat Doe · <a href="mailto:b@example\.com">b@example\.com<\/a><\/dd>/);
  assert.match(html, /<form class="search" method="get" action="\/commission\/admin">/);
  assert.match(html, new RegExp(`<audio controls preload="none" src="/commission/admin/${third.id}/memo">`));

  const delivered = await (await asAdmin(env, '/commission/admin?show=delivered')).text();
  assert.match(delivered, /First in line\.<\/p><p>She loves &lt;b&gt;bold&lt;\/b&gt; things &amp; https:\/\/example\.com links\./);
  assert.doesNotMatch(delivered, /<a href="https:\/\/example\.com/);
  assert.match(delivered, /VIDEO WANTED/);

  env.COMMISSIONS_DB.exec("UPDATE requests SET status = 'requested', delivered_at = NULL WHERE id = 1");
  const marked = await (await asAdmin(env, '/commission/admin')).text();
  assert.match(marked, /<span class="tag soon">DEADLINE [A-Z][a-z]{2} \d+(, \d{4})? \(3 days\)<\/span>/);
  env.COMMISSIONS_DB.exec("UPDATE requests SET deadline = '2026-01-02' WHERE id = 1");
  // Its year shows once the real clock is past 2026.
  assert.match(await (await asAdmin(env, '/commission/admin')).text(), /DEADLINE Jan 2(, 2026)? \(passed\)/);
});

test('delivering stores the song, marks it delivered and emails them the title', async () => {
  const env = await commissionEnv();
  const { id, token } = await makeRequest(env);
  const response = await deliver(env, id, { title: 'Forty & Fabulous', lyrics: 'Verse <one>' });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), `/commission/admin/${id}?done=deliver`);
  const row = env.COMMISSIONS_DB.one('SELECT * FROM requests WHERE id = ?', id);
  assert.equal(row.status, 'delivered');
  assert.equal(row.title, 'Forty & Fabulous');
  assert.match(row.audio_key, new RegExp(`^songs/${id}/[0-9a-f]{16}\\.mp3$`));
  assert.equal(env.COMMISSION_FILES.objects.get(row.audio_key).httpMetadata.contentType, 'audio/mpeg');
  const [email] = env.COMMISSIONS_DB.rows('outbox', "kind = 'delivered'");
  assert.equal(email.subject, 'Your song for Siobhan, my sister', 'every email about one song has its one subject');
  assert.match(email.text, /I finished your song for Siobhan, my sister\. It's called "Forty & Fabulous"\./);
  assert.match(email.html, /Forty &amp; Fabulous/);
  assert.match(email.text, /spread it over 3, 6 or 12 months/);

  const detail = await (await asAdmin(env, `/commission/admin/${id}?done=deliver`)).text();
  assert.match(detail, /<p class="done" role="status">Delivered\.<\/p>/);
  assert.match(detail, /<button type="submit">Save changes<\/button>/);
  assert.match(detail, new RegExp(`<audio controls preload="none" src="/commission/admin/${id}/audio">`));
  assert.ok(detail.includes(`https://songaday.studio/commission/s/${token}`));

  // A redeliver replaces the file and deletes the old one; it emails only when ticked.
  const oldKey = row.audio_key;
  await deliver(env, id, { title: 'Forty & Fabulous (v2)', email: '' });
  const after = env.COMMISSIONS_DB.one('SELECT * FROM requests WHERE id = ?', id);
  assert.notEqual(after.audio_key, oldKey);
  assert.equal(env.COMMISSION_FILES.objects.has(oldKey), false);
  assert.equal(after.delivered_at, row.delivered_at, 'the first delivery time stays');
  assert.equal(env.COMMISSIONS_DB.rows('outbox', "kind = 'updated'").length, 0);
  await deliver(env, id, { title: 'Forty & Fabulous (v3)', file: null });
  assert.equal(env.COMMISSIONS_DB.one('SELECT audio_key FROM requests WHERE id = ?', id).audio_key, after.audio_key, 'no file keeps the song');
  const [updated] = env.COMMISSIONS_DB.rows('outbox', "kind = 'updated'");
  assert.match(updated.text, /I made changes to "Forty & Fabulous \(v3\)"\./);

  // The same form twice sends one email.
  const second = await makeRequest(env, { email: 'twice@example.com' });
  await deliver(env, second.id, { formId: 'f'.repeat(32) });
  await deliver(env, second.id, { formId: 'f'.repeat(32) });
  assert.equal(env.COMMISSIONS_DB.rows('outbox', `request_id = ${second.id} AND kind IN ('delivered', 'updated')`).length, 1);
});

test('a song that isn’t audio, or is over 30 MB, or has no title, is refused', async () => {
  const env = await commissionEnv();
  const { id } = await makeRequest(env);
  let response = await deliver(env, id, { file: audio.png() });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /doesn’t look like an audio file/);
  response = await deliver(env, id, { file: audio.heic() });
  assert.equal(response.status, 400);
  const big = new Uint8Array(30 * 1024 * 1024 + 1);
  big.set(audio.mp3());
  response = await deliver(env, id, { file: big });
  assert.equal(response.status, 413);
  response = await deliver(env, id, { title: '' });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /Give the song a title/);
  response = await deliver(env, id, { file: null });
  assert.match(await response.text(), /Add the song file/);
  response = await asAdmin(env, `/commission/admin/${id}`, await form({ action: 'deliver', form_id: 'a'.repeat(32), title: 'x', video_url: 'javascript:alert(1)', song: [audio.mp3(), 's.mp3'] }, { headers: { Origin: LOCAL } }));
  assert.match(await response.text(), /video link must be an https address/);
  assert.equal(env.COMMISSIONS_DB.one('SELECT status FROM requests').status, 'requested');
  assert.equal(env.COMMISSION_FILES.objects.size, 0);

  // With a video link, the email says there's a video too.
  await asAdmin(env, `/commission/admin/${id}`, await form({ action: 'deliver', form_id: 'b'.repeat(32), title: 'Forty', video_url: 'https://youtu.be/abc', email_them: 'yes', song: [audio.mp3(), 's.mp3'] }, { headers: { Origin: LOCAL } }));
  assert.match(env.COMMISSIONS_DB.one("SELECT text FROM outbox WHERE kind = 'delivered'").text, /It's called "Forty"\. There's a video too\./);
});

test('marking paid by hand records one payment per form and emails only when ticked', async () => {
  const env = await commissionEnv();
  const { id, token } = await makeRequest(env);
  await deliver(env, id);
  const fields = { action: 'paid', form_id: 'b'.repeat(32), amount: '250', method: 'venmo', note: 'Venmo @pat' };
  await post(env, id, fields);
  await post(env, id, fields);
  const [payment] = env.COMMISSIONS_DB.rows('payments');
  assert.deepEqual([payment.kind, payment.amount_cents, payment.method, payment.ref, payment.note], ['manual', 25000, 'venmo', `manual:${'b'.repeat(32)}`, 'Venmo @pat']);
  assert.equal(env.COMMISSIONS_DB.rows('payments').length, 1);
  assert.ok(env.COMMISSIONS_DB.one('SELECT paid_at FROM requests').paid_at);
  assert.equal(env.COMMISSIONS_DB.rows('outbox', "kind = 'paid'").length, 0, 'not ticked');
  await post(env, id, { ...fields, form_id: 'c'.repeat(32), amount: '50.50', method: 'paypal', email_them: 'yes' });
  assert.equal(env.COMMISSIONS_DB.rows('payments').length, 2);
  assert.match(env.COMMISSIONS_DB.one("SELECT text FROM outbox WHERE kind = 'paid'").text, /I got your payment of \$50\.50\./);
  assert.equal((await call(env, `/commission/s/${token}/download`)).status, 200);
  const refused = await post(env, id, { ...fields, form_id: 'd'.repeat(32), amount: 'lots' });
  assert.equal(refused.status, 400);
});

test('every move goes through the transition rules, and a refused one is a 409', async () => {
  const env = await commissionEnv();
  const { id, token } = await makeRequest(env);
  const status = () => env.COMMISSIONS_DB.one('SELECT * FROM requests WHERE id = ?', id);

  assert.equal((await post(env, id, { action: 'archive' })).status, 409, 'in line can’t be archived');
  assert.equal((await post(env, id, { action: 'undeliver' })).status, 409);
  assert.equal((await post(env, id, { action: 'paid', amount: '100' })).status, 409);
  assert.equal((await post(env, id, { action: 'restore' })).status, 409);
  assert.equal((await post(env, id, { action: 'fly' })).status, 400);

  await post(env, id, { action: 'writing' });
  assert.equal(status().status, 'writing');
  assert.ok(status().writing_at);
  // The buyer hears it, since their Cancel is gone from here on.
  const [started] = env.COMMISSIONS_DB.rows('outbox', "kind = 'writing'");
  assert.equal(started.subject, 'Your song for Siobhan, my sister');
  assert.match(started.text, /I've started writing your song for Siobhan, my sister\. I'll email you as soon as it's ready\./);
  assert.match(started.text, /it can't be cancelled from your page/);
  const again = await post(env, id, { action: 'writing' });
  assert.equal(again.status, 409);
  assert.match(await again.text(), /That song is being written\./);
  assert.equal(env.COMMISSIONS_DB.rows('outbox', "kind = 'writing'").length, 1);

  // Undo delivery: the file is deleted, the page goes back to the line, /listen is gone.
  await deliver(env, id);
  const key = status().audio_key;
  assert.equal((await call(env, `/commission/s/${token}/listen`)).status, 200);
  await post(env, id, { action: 'undeliver' });
  assert.equal(status().status, 'writing');
  assert.equal(status().audio_key, null);
  assert.equal(status().delivered_at, null);
  assert.equal(env.COMMISSION_FILES.objects.has(key), false);
  assert.equal((await call(env, `/commission/s/${token}/listen`)).status, 404);
  assert.match(await (await call(env, `/commission/s/${token}`)).text(), /I’m writing your song now\./);

  // Jonathan cancels with a message, then puts it back in its old place.
  const behind = await makeRequest(env, { email: 'behind@example.com' });
  await post(env, id, { action: 'cancel', message: 'Sorry, I double-booked.' });
  assert.equal(status().status, 'cancelled');
  assert.equal(status().cancelled_by, 'jonathan');
  assert.match(env.COMMISSIONS_DB.one("SELECT text FROM outbox WHERE kind = 'cancelled'").text, /I've cancelled your request for a song for Siobhan, my sister\.\n\nSorry, I double-booked\./);
  await post(env, id, { action: 'archive' });
  await post(env, id, { action: 'restore' });
  assert.equal(status().status, 'requested');
  assert.equal(status().archived_at, null);
  assert.equal(status().cancelled_at, null);
  assert.match(await (await call(env, `/commission/s/${token}`)).text(), /<h1>You’re next\.<\/h1>/);
  assert.match(await (await call(env, `/commission/s/${behind.token}`)).text(), /You’re #2 in line\./);

  // Paid requests can't be cancelled or undone.
  await deliver(env, id);
  await post(env, id, { action: 'paid', amount: '300', method: 'other' });
  for (const action of ['cancel', 'undeliver']) {
    const response = await post(env, id, { action });
    assert.equal(response.status, 409, action);
    assert.match(await response.text(), /paid for/);
  }
  // A song cancelled after delivery can't go back in line.
  const late = await makeRequest(env, { email: 'late@example.com' });
  await deliver(env, late.id);
  await post(env, late.id, { action: 'cancel' });
  assert.match(env.COMMISSIONS_DB.one("SELECT text FROM outbox WHERE kind = 'cancelled' AND request_id = ?", late.id).text,
    /I've cancelled your request for a song for Siobhan, my sister\.\n\nIf you have questions, just reply\./);
  assert.equal((await post(env, late.id, { action: 'restore' })).status, 409);
  assert.equal((await call(env, `/commission/s/${late.token}/listen`)).status, 404);
});

test('archiving changes nothing for the buyer', async () => {
  const env = await commissionEnv({ STRIPE_SECRET_KEY: 'rk_test_x' });
  const { id, token } = await makeRequest(env);
  await deliver(env, id);
  const snapshot = async () => {
    const page = (await (await call(env, `/commission/s/${token}`)).text()).replace(/value="[0-9a-f]{32}"/g, '');
    const stub = fakeFetch([['https://api.stripe.com/v1/checkout/sessions', () => ({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' })]]);
    const below = await call(env, `/commission/s/${token}/pay`, urlencoded({ plan: 'once', amount: '199' }), stub);
    return [page, (await call(env, `/commission/s/${token}/listen`)).status, (await call(env, `/commission/s/${token}/download`)).status, below.status];
  };
  const before = await snapshot();
  await post(env, id, { action: 'archive' });
  assert.ok(env.COMMISSIONS_DB.one('SELECT archived_at FROM requests').archived_at);
  assert.deepEqual(await snapshot(), before);
  assert.match(await (await asAdmin(env, '/commission/admin?show=archived')).text(), new RegExp(`id="r${id}"`));
  assert.doesNotMatch(await (await asAdmin(env, '/commission/admin?show=delivered')).text(), new RegExp(`id="r${id}"`));
  await post(env, id, { action: 'unarchive' });
  assert.equal(env.COMMISSIONS_DB.one('SELECT archived_at FROM requests').archived_at, null);
  assert.deepEqual(await snapshot(), before);
});

test('editing the floor changes what the buyer sees and what they can pay', async () => {
  const env = await commissionEnv({ STRIPE_SECRET_KEY: 'rk_test_x' });
  const { id, token } = await makeRequest(env);
  await deliver(env, id);
  await post(env, id, { action: 'edit', floor: '600', may_publish: 'no', wants_video: 'yes', admin_note: 'Agreed $600 with a video.' });
  const row = env.COMMISSIONS_DB.one('SELECT * FROM requests');
  assert.deepEqual([row.floor_cents, row.may_publish, row.wants_video, row.admin_note], [60000, 0, 1, 'Agreed $600 with a video.']);
  const html = await (await call(env, `/commission/s/${token}`)).text();
  assert.match(html, /Pay what you can, from \$600\./);
  assert.match(html, /name="amount" value="1000" checked/);
  assert.doesNotMatch(html, /value="300"|value="500"/);
  assert.doesNotMatch(html, /Agreed \$600/, 'the note is Jonathan’s alone');
  const stub = fakeFetch([]);
  const below = await call(env, `/commission/s/${token}/pay`, urlencoded({ plan: 'once', amount: '500' }), stub);
  assert.equal(below.status, 400);
  assert.match(await below.text(), /The least you can pay is \$600\./);
  assert.equal(stub.calls.length, 0);
  assert.equal((await post(env, id, { action: 'edit', floor: 'free' })).status, 400);
});

test('the emails page puts waiting and failed emails first, and resend sends a new copy', async () => {
  const env = await commissionEnv();
  await makeRequest(env);
  await makeRequest(env, { email: 'b@example.com', story: 'The second one, about a grandmother who fences.' });
  env.COMMISSIONS_DB.exec("UPDATE outbox SET sent_at = '2026-10-23T12:00:00Z', message_id = 'm1' WHERE id = 1");
  const page = await (await asAdmin(env, '/commission/admin/emails')).text();
  assert.match(page, /Email isn’t set up here, so every email waits/);
  const order = [...page.matchAll(/href="\/commission\/admin\/emails\/(\d+)">View/g)].map((match) => Number(match[1]));
  assert.deepEqual(order, [2, 1]);
  const view = await (await asAdmin(env, '/commission/admin/emails/2')).text();
  assert.match(view, /<pre>Hi Pat,\n\nThanks for asking me to write a song/);

  env.COMMISSION_EMAIL = fakeEmail();
  const resend = await asAdmin(env, '/commission/admin/emails/1', urlencoded({ action: 'send' }, { Origin: LOCAL }));
  assert.equal(resend.status, 303);
  const rows = env.COMMISSIONS_DB.rows('outbox');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].message_id, 'm1', 'the first stays as it was');
  assert.ok(rows[2].sent_at);
  assert.equal(rows[2].subject, rows[0].subject);
  assert.equal(rows[1].sent_at, null, 'only the one asked for is sent');
  await asAdmin(env, '/commission/admin/emails/2', urlencoded({ action: 'send' }, { Origin: LOCAL }));
  assert.ok(env.COMMISSIONS_DB.one('SELECT sent_at FROM outbox WHERE id = 2').sent_at);
  assert.equal(env.COMMISSION_EMAIL.sent.length, 2);
});

test('the voice memo and the song play in the admin, privately and sandboxed', async () => {
  const env = await commissionEnv();
  const { id } = await makeRequest(env, { memo: [audio.m4a(), 'names.m4a', 'audio/mp4'] });
  const memo = await asAdmin(env, `/commission/admin/${id}/memo`);
  assert.equal(memo.status, 200);
  assert.equal(memo.headers.get('Content-Type'), 'audio/mp4');
  assert.equal(memo.headers.get('Content-Security-Policy'), 'sandbox');
  assert.equal(memo.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(memo.headers.get('Cache-Control'), 'private, no-store');
  assert.equal((await asAdmin(env, `/commission/admin/${id}/audio`)).status, 404);
  assert.equal((await call(env, `/commission/admin/${id}/memo`)).status, 403);
  assert.equal((await asAdmin(env, '/commission/admin/999')).status, 404);
  assert.equal((await asAdmin(env, '/commission/admin/nothing')).status, 404);
});

test('the detail page offers only the moves that are allowed', async () => {
  const env = await commissionEnv();
  const { id } = await makeRequest(env);
  let html = await (await asAdmin(env, `/commission/admin/${id}`)).text();
  assert.match(html, /value="writing"/);
  assert.match(html, /Cancel this request/);
  assert.doesNotMatch(html, /value="restore"|value="archive"|Mark paid|Undo delivery/);
  assert.match(html, /<button type="submit">Deliver<\/button>/);
  await deliver(env, id);
  html = await (await asAdmin(env, `/commission/admin/${id}`)).text();
  assert.match(html, /Mark paid/);
  assert.match(html, /Undo delivery/);
  assert.match(html, /value="archive"/);
  assert.doesNotMatch(html, /value="writing"|value="restore"/);
});

test('a delivery that loses a race with the buyer cancelling sends nothing and keeps no file', async () => {
  const env = await commissionEnv();
  const { id } = await makeRequest(env);
  // The buyer cancels while the song uploads.
  const put = env.COMMISSION_FILES.put.bind(env.COMMISSION_FILES);
  env.COMMISSION_FILES.put = async (...args) => {
    env.COMMISSIONS_DB.exec("UPDATE requests SET status = 'cancelled', cancelled_at = '2026-10-23T00:00:00Z', cancelled_by = 'buyer' WHERE id = ?", id);
    return put(...args);
  };
  const response = await deliver(env, id);
  assert.equal(response.status, 409);
  assert.match(await response.text(), /changed while you were delivering it/);
  assert.equal(env.COMMISSIONS_DB.one('SELECT status FROM requests WHERE id = ?', id).status, 'cancelled');
  assert.equal(env.COMMISSIONS_DB.rows('outbox', "kind = 'delivered'").length, 0);
  assert.equal(env.COMMISSION_FILES.objects.size, 0);
});

test('Delete for good removes a request with no payments, and blanks one with payments', async () => {
  const env = await commissionEnv();
  const { id, token } = await makeRequest(env, { memo: [audio.m4a(), 'names.m4a', 'audio/mp4'] });
  await deliver(env, id);
  assert.equal(env.COMMISSION_FILES.objects.size, 2);
  let response = await post(env, id, { action: 'delete' });
  assert.equal(response.status, 400, 'the box must be ticked');
  assert.ok(env.COMMISSIONS_DB.one('SELECT id FROM requests WHERE id = ?', id));
  response = await post(env, id, { action: 'delete', confirm: 'yes' });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), '/commission/admin?done=delete');
  assert.match(await (await asAdmin(env, '/commission/admin?done=delete')).text(), /Deleted for good\./);
  assert.equal(env.COMMISSIONS_DB.one('SELECT id FROM requests WHERE id = ?', id), undefined);
  assert.equal(env.COMMISSIONS_DB.rows('outbox').length, 0);
  assert.equal(env.COMMISSION_FILES.objects.size, 0);
  assert.equal((await call(env, `/commission/s/${token}`)).status, 404);

  const paid = await makeRequest(env, { email: 'paid@example.com', story: 'Paid for, then asked to be forgotten.' });
  await deliver(env, paid.id);
  await post(env, paid.id, { action: 'paid', amount: '300', method: 'venmo', note: 'Venmo @paid-person' });
  // The Write page's two documents and the final lyrics hold their story too.
  await asAdmin(env, `/commission/admin/${paid.id}/write`, urlencoded({ action: 'final', notes: 'Paid for, then asked to be forgotten.', lyrics: 'Paid for, then forgotten' }, { Origin: LOCAL }));
  assert.ok(env.COMMISSIONS_DB.one('SELECT final_lyrics FROM requests WHERE id = ?', paid.id).final_lyrics);
  await post(env, paid.id, { action: 'delete', confirm: 'yes' });
  const row = env.COMMISSIONS_DB.one('SELECT * FROM requests WHERE id = ?', paid.id);
  assert.ok(row.deleted_at);
  assert.equal(row.status, 'cancelled');
  assert.deepEqual([row.buyer_name, row.buyer_email, row.email_key, row.recipient, row.story, row.title, row.audio_key], ['', '', '', '', '', null, null]);
  assert.deepEqual([row.work_notes, row.work_lyrics, row.work_saved_at, row.final_lyrics, row.final_at], [null, '', null, null, null]);
  assert.deepEqual([row.thread_subject, row.thread_message_id], [null, null], 'the subject names who the song was for');
  assert.equal((await asAdmin(env, `/commission/admin/${paid.id}/write`)).status, 410);
  // Every column that could name them is blank: nothing in the row still says paid@.
  assert.doesNotMatch(JSON.stringify(row), /paid@|Paid for, then/);
  assert.notEqual(row.token, paid.token);
  assert.equal((await call(env, `/commission/s/${paid.token}`)).status, 404);
  const [payment] = env.COMMISSIONS_DB.rows('payments');
  assert.deepEqual([payment.amount_cents, payment.note], [30000, '']);
  assert.equal(env.COMMISSIONS_DB.rows('outbox', `request_id = ${paid.id}`).length, 0);
  assert.equal((await post(env, paid.id, { action: 'restore' })).status, 409, 'nothing more can happen to it');

  const planned = await makeRequest(env, { email: 'plan@example.com', story: 'Paying monthly, still going.' });
  await deliver(env, planned.id);
  env.COMMISSIONS_DB.exec(`INSERT INTO plans (subscription_id, request_id, months, monthly_cents, started_at) VALUES ('sub_x', ?, 3, 10000, '2026-10-23T00:00:00Z')`, planned.id);
  response = await post(env, planned.id, { action: 'delete', confirm: 'yes' });
  assert.equal(response.status, 409);
  assert.match(await response.text(), /monthly payments are still going/);
});


test('Spam takes a request out of the line with no email, and Not spam puts it back where it was, with none', async () => {
  const env = await commissionEnv();
  const db = env.COMMISSIONS_DB;
  const spam = await makeRequest(env, { email: 'scam@example.com', story: 'I can get your music in front of millions of fans.' });
  const behind = await makeRequest(env, { email: 'behind@example.com' });
  markSent(db);
  const row = (id = spam.id) => db.one('SELECT * FROM requests WHERE id = ?', id);
  const spamButton = (id, label = 'Spam \\(no email\\)', action = 'spam') => new RegExp(`action="/commission/admin/${id}\\?again"><input type="hidden" name="action" value="${action}"><input type="hidden" name="back" value="list"><button type="submit" class="quiet">${label}</button>`);

  // Every card in line has it, and there's no Spam tab while nothing is spam.
  let line = await (await asAdmin(env, '/commission/admin')).text();
  assert.match(line, spamButton(spam.id));
  assert.match(line, spamButton(behind.id));
  assert.doesNotMatch(line, /show=spam/);

  const marked = await post(env, spam.id, { action: 'spam', back: 'list' });
  assert.equal(marked.status, 303);
  assert.equal(marked.headers.get('Location'), `/commission/admin?done=spam&r=${spam.id}`);
  assert.deepEqual([row().status, row().spam_from, row().cancelled_by], ['cancelled', 'requested', 'jonathan']);
  assert.ok(row().cancelled_at);
  assert.equal(db.rows('outbox', `request_id = ${spam.id} AND kind = 'cancelled'`).length, 0, 'no email to them');
  assert.match(await (await call(env, `/commission/s/${behind.token}`)).text(), /<h1>You’re next\.<\/h1>/);
  assert.match(await (await call(env, `/commission/s/${spam.token}`)).text(), /This request was cancelled\./);

  // Back on the line: the banner, with Undo. The Spam tab shows; Cancelled doesn't count it.
  line = await (await asAdmin(env, marked.headers.get('Location'))).text();
  assert.match(line, /Marked as spam, and out of the line\. No email went out\. It’s deleted for good in 10 days\./);
  assert.match(line, spamButton(spam.id, 'Undo', 'not-spam'));
  assert.match(line, /\?show=spam">Spam 1</);
  assert.match(line, /\?show=cancelled">Cancelled 0</);
  assert.doesNotMatch(line, new RegExp(`id="r${spam.id}"`));
  const tab = await (await asAdmin(env, '/commission/admin?show=spam')).text();
  assert.match(tab, new RegExp(`Request ${spam.id} · spam`));
  assert.match(tab, /Marked as spam [^·<]+ · deleted for good [^<]+</);
  assert.match(tab, spamButton(spam.id, 'Not spam', 'not-spam'));
  assert.doesNotMatch(tab, spamButton(spam.id));
  assert.doesNotMatch(await (await asAdmin(env, '/commission/admin?show=cancelled')).text(), new RegExp(`id="r${spam.id}"`));

  // An email that comes up for them while it's marked is dropped, not sent.
  db.exec(`INSERT INTO outbox (request_id, kind, to_email, subject, text, html, created_at) VALUES (?, 'writing', 'scam@example.com', 's', 't', 'h', ?)`, spam.id, new Date().toISOString());
  env.COMMISSION_EMAIL = fakeEmail();
  await flushOutbox(env, { requestId: spam.id });
  assert.deepEqual(env.COMMISSION_EMAIL.sent, []);
  assert.equal(db.rows('outbox', `request_id = ${spam.id} AND sent_at IS NULL`).length, 0);

  // Undo: back in its old place, with no email.
  const undone = await post(env, spam.id, { action: 'not-spam', back: 'list' });
  assert.equal(undone.headers.get('Location'), `/commission/admin?done=not-spam#r${spam.id}`);
  assert.deepEqual([row().status, row().spam_from, row().cancelled_at, row().cancelled_by], ['requested', null, null, null]);
  assert.match(await (await call(env, `/commission/s/${behind.token}`)).text(), /You’re #2 in line\./);
  assert.equal(db.rows('outbox', `request_id = ${spam.id} AND sent_at IS NULL`).length, 0);
  assert.match(await (await asAdmin(env, '/commission/admin?done=not-spam')).text(), /Not spam: it’s back where it was\. No email went out\./);
  assert.equal((await post(env, spam.id, { action: 'not-spam' })).status, 409);

  // Held goes back to held, from the Held tab.
  db.exec("UPDATE requests SET status = 'held' WHERE id = ?", behind.id);
  assert.equal((await post(env, behind.id, { action: 'spam', back: 'list' })).headers.get('Location'), `/commission/admin?show=held&done=spam&r=${behind.id}`);
  assert.equal(row(behind.id).spam_from, 'held');
  assert.equal((await post(env, behind.id, { action: 'not-spam', back: 'list' })).headers.get('Location'), `/commission/admin?show=held&done=not-spam#r${behind.id}`);
  assert.equal(row(behind.id).status, 'held');

  // Being written goes back to being written; from the request page it stays on the request page.
  await post(env, spam.id, { action: 'writing' });
  assert.equal((await post(env, spam.id, { action: 'spam' })).headers.get('Location'), `/commission/admin/${spam.id}?done=spam`);
  let detail = await (await asAdmin(env, `/commission/admin/${spam.id}?done=spam`)).text();
  assert.match(detail, /Marked as spam, and out of the line\. No email went out\./);
  assert.match(detail, /Marked as spam [^.]+\. Nothing more goes to their address, and it’s deleted for good [^<]+ unless you click Not spam, which puts it back in line, being written, without emailing them\./);
  assert.match(detail, /<li>Marked as spam /);
  assert.match(detail, /value="not-spam"/);
  assert.doesNotMatch(detail, /value="restore"|value="archive"|value="spam"|Cancel this request/);
  assert.equal((await post(env, spam.id, { action: 'restore' })).status, 409, 'Put back in line would email them');
  await post(env, spam.id, { action: 'not-spam' });
  assert.equal(row().status, 'writing');
  assert.ok(row().writing_at);
  detail = await (await asAdmin(env, `/commission/admin/${spam.id}`)).text();
  assert.match(detail, /value="spam"/);
  assert.doesNotMatch(detail, /value="not-spam"|Marked as spam/);

  // A delivered song isn't spam.
  await deliver(env, spam.id);
  assert.equal((await post(env, spam.id, { action: 'spam' })).status, 409);
  assert.doesNotMatch(await (await asAdmin(env, '/commission/admin?show=delivered')).text(), /value="spam"/);
});

test('the admin finds a request by number, email, name or who it’s for, in any state', async () => {
  const env = await commissionEnv();
  const one = await makeRequest(env, { email: 'pat.reply@example.com', name: 'Pat Reply', recipient: 'Grandma Jo' });
  const two = await makeRequest(env, { email: 'other@example.com', name: 'Someone Else', recipient: 'Uncle Bo', story: 'A different story entirely, about bowling.' });
  await post(env, two.id, { action: 'cancel' });
  const find = async (q) => [...(await (await asAdmin(env, `/commission/admin?q=${encodeURIComponent(q)}`)).text()).matchAll(/<article class="card" id="r(\d+)">/g)].map((match) => Number(match[1]));
  assert.deepEqual(await find('PAT.REPLY@'), [one.id]);
  assert.deepEqual(await find('grandma'), [one.id]);
  assert.deepEqual(await find(`request ${two.id}`), [two.id]);
  assert.deepEqual(await find(`#${two.id}`), [two.id]);
  assert.deepEqual(await find('example.com'), [two.id, one.id]);
  assert.deepEqual(await find('nobody'), []);
  assert.match(await (await asAdmin(env, '/commission/admin?q=%3Cb%3E')).text(), /matching “&lt;b&gt;”/);
});

test('the line opens with the deadlines that are close or at risk, linked', async () => {
  const env = await commissionEnv();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  const inDays = (days) => new Date(Date.parse(`${today}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const soon = await makeRequest(env, { deadline: inDays(3), recipient: 'Soon Person' });
  await makeRequest(env, { email: 'far@example.com', deadline: inDays(60), recipient: 'Far Person', story: 'Months away, no hurry at all.' });
  const html = await (await asAdmin(env, '/commission/admin')).text();
  assert.match(html, new RegExp(`<h2 id="watch-title">Deadlines in the next 7 days, or at risk</h2><ul>\\n  <li><a href="/commission/admin/${soon.id}">#1 in line · request ${soon.id} · for Soon Person</a> · [A-Z][a-z]{2} \\d+(, \\d{4})? \\(3 days\\)</li>`));
  assert.doesNotMatch(html.match(/<section class="watch"[\s\S]*?<\/section>/)[0], /Far Person/);
});

test('after delivering, the admin offers the next in line; Start writing on the line goes back to the line', async () => {
  const env = await commissionEnv();
  const first = await makeRequest(env);
  const second = await makeRequest(env, { email: 'second@example.com', story: 'The next one along, about a tandem bike.' });
  await deliver(env, first.id);
  const detail = await (await asAdmin(env, `/commission/admin/${first.id}?done=deliver`)).text();
  assert.match(detail, new RegExp(`Delivered\\. <a href="/commission/admin/${second.id}">Next in line →</a>`));
  // Fixing a typo in a delivered song doesn't email them unless asked.
  assert.match(detail, /<input type="checkbox" name="email_them" value="yes"> Email them that I updated it/);
  assert.match(detail, /The link they can pass on/);
  assert.match(await (await asAdmin(env, '/commission/admin')).text(), /name="back" value="line"/);
  const fromLine = await asAdmin(env, `/commission/admin/${second.id}`, urlencoded({ action: 'writing', back: 'line' }, { Origin: LOCAL }));
  assert.equal(fromLine.headers.get('Location'), `/commission/admin#r${second.id}`);
});

test('a button press can follow Access to its sign-in: form-action names the team domain beside the admin', async () => {
  const { env, team, certs, token } = await withAccess();
  const headers = { 'Cf-Access-Jwt-Assertion': await token() };
  const withSignIn = ADMIN_CSP.replace("form-action 'self'", `form-action 'self' ${team}`);
  assert.notEqual(withSignIn, ADMIN_CSP);
  const response = await call(env, '/commission/admin', { headers }, certs);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Security-Policy'), withSignIn);
  // However the team domain was pasted in, the policy gets its plain address.
  const pasted = { ...env, ACCESS_TEAM_DOMAIN: `${team.replace('https://', '')}/` };
  assert.equal((await call(pasted, '/commission/admin', { headers }, certs)).headers.get('Content-Security-Policy'), withSignIn);
  // The page that turns someone away carries it too, and nothing else is let in.
  const refused = await call(env, '/commission/admin', {}, certs);
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get('Content-Security-Policy'), withSignIn);
  // Without Access (localhost), forms go to the admin and nowhere else.
  assert.equal((await asAdmin(await commissionEnv(), '/commission/admin')).headers.get('Content-Security-Policy'), ADMIN_CSP);
});

test('a button press lost to a sign-in comes back to a page that says so, and changes nothing', async () => {
  // Every form posts to an address ending in ?again, which is how the admin can tell.
  const source = await readFile(new URL('../commission-admin.mjs', import.meta.url), 'utf8');
  const forms = source.match(/<form[^>]*method="post"[^>]*>/g);
  assert.ok(forms.length >= 10, `found ${forms.length} forms`);
  for (const tag of forms) assert.match(tag, /action="[^"]*\?again"/, tag);

  const env = await commissionEnv();
  const { id } = await makeRequest(env);
  const status = () => env.COMMISSIONS_DB.one('SELECT status FROM requests WHERE id = ?', id).status;
  const detail = await (await asAdmin(env, `/commission/admin/${id}`)).text();
  assert.match(detail, /<form method="post" action="\?again"><input type="hidden" name="action" value="writing"><button type="submit" class="quiet">Start writing \(emails them\)<\/button><\/form>/);
  assert.match(await (await asAdmin(env, '/commission/admin')).text(), new RegExp(`<form method="post" action="/commission/admin/${id}\\?again">`));

  // Access turns the press into a plain GET of the form's address once the sign-in is done.
  const lost = await asAdmin(env, `/commission/admin/${id}?again`);
  assert.equal(lost.status, 200);
  assert.equal(lost.headers.get('Cache-Control'), 'no-store');
  const page = await lost.text();
  assert.match(page, /<p class="problem" role="alert">Your sign-in had run out, so that didn’t go through\. You’re signed in again now\.<\/p>/);
  assert.match(page, new RegExp(`<a href="/commission/admin/${id}">Go back and do it again</a>`));
  assert.doesNotMatch(page, /<form/);
  assert.equal(status(), 'requested');
  // The held requests' buttons post to an address that isn't a page; going back is to the list.
  assert.match(await (await asAdmin(env, '/commission/admin/held?again')).text(), /<a href="\/commission\/admin\?show=held">Go back and do it again<\/a>/);
  assert.match(await (await asAdmin(env, '/commission/admin/emails/1?again')).text(), /<a href="\/commission\/admin\/emails\/1">Go back and do it again<\/a>/);

  // The same address, posted with its form, does what the button says.
  const pressed = await asAdmin(env, `/commission/admin/${id}?again`, urlencoded({ action: 'writing' }, { Origin: LOCAL }));
  assert.equal(pressed.status, 303);
  assert.equal(pressed.headers.get('Location'), `/commission/admin/${id}?done=writing`);
  assert.equal(status(), 'writing');
});

// ---- Write -----------------------------------------------------------------------------------

const write = (env, id, fields, headers = {}) => asAdmin(env, `/commission/admin/${id}/write`, urlencoded(fields, { Origin: LOCAL, ...headers }));
const saveJson = (env, id, fields) => write(env, id, { action: 'save', ...fields }, { Accept: 'application/json' });

test('Write puts everything they told me on the left and a blank page on the right, and tells nobody', async () => {
  const env = await commissionEnv();
  const { id } = await makeRequest(env, { story: 'She sings <b>Dolly</b> in the car.\n\nAnd hums at the stove.', memo: [audio.m4a(), 'names.m4a', 'audio/mp4'] });
  const emails = env.COMMISSIONS_DB.rows('outbox').length;
  const response = await asAdmin(env, `/commission/admin/${id}/write`);
  assert.equal(response.status, 200);
  const html = await response.text();
  // The left side, as plain text: escaped, with a newline after the tag that the parser drops.
  const left = html.match(/<textarea id="notes"[^>]*>\n([\s\S]*?)<\/textarea>/)[1];
  assert.equal(left, 'For: Siobhan, my sister, My sister\nOccasion: A 40th birthday\nFrom: Pat Doe\n\nNames:\nSiobhan (shi-VAWN), her dog Biscuit\n\nThe story:\nShe sings &lt;b&gt;Dolly&lt;/b&gt; in the car.\n\nAnd hums at the stove.\n\nLeave out:\nHer ex.');
  assert.match(html, /<textarea id="lyrics" name="lyrics" maxlength="50000" autocomplete="off">\n<\/textarea>/);
  assert.match(html, new RegExp(`<audio controls preload="none" src="/commission/admin/${id}/memo"`));
  assert.match(html, /font: 400 20px\/1\.45 Helvetica/);
  assert.match(html, /Just for you: nothing here emails them\./);
  // Its one script runs under a nonce, and may post back here.
  const nonce = /<script nonce="([0-9a-f]{32})">/.exec(html)[1];
  const policy = response.headers.get('Content-Security-Policy');
  assert.equal(policy, ADMIN_CSP.replace("style-src 'unsafe-inline'; ", `style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; `));
  assert.equal(html.match(/<script/g).length, 1);
  // Opening it changes nothing for the buyer.
  assert.equal(env.COMMISSIONS_DB.one('SELECT status FROM requests WHERE id = ?', id).status, 'requested');
  assert.equal(env.COMMISSIONS_DB.rows('outbox').length, emails);
  // The line and the request page both lead here; Start writing says what it does.
  const line = await (await asAdmin(env, '/commission/admin')).text();
  assert.match(line, new RegExp(`<a class="button quiet" href="/commission/admin/${id}/write">Write</a>`));
  assert.match(line, /Start writing \(emails them\)/);
  assert.match(await (await asAdmin(env, `/commission/admin/${id}`)).text(), new RegExp(`<a class="button" href="/commission/admin/${id}/write">Write</a> Just for you`));
});

test('Write saves both sides exactly as typed, and only both together', async () => {
  const env = await commissionEnv();
  const { id } = await makeRequest(env);
  const emails = env.COMMISSIONS_DB.rows('outbox').length;
  const notes = 'Galway, Boston\n\n\n\nDolly in the car   ';
  const lyrics = '\nVerse one\r\nline two\n\n\nChorus\u0007';
  const response = await saveJson(env, id, { notes, lyrics });
  assert.equal(response.status, 200);
  const { ok, saved_at } = await response.json();
  assert.ok(ok);
  const row = env.COMMISSIONS_DB.one('SELECT * FROM requests WHERE id = ?', id);
  // Blank lines and spaces kept; only Windows line endings and control characters changed.
  assert.deepEqual([row.work_notes, row.work_lyrics, row.work_saved_at], [notes, '\nVerse one\nline two\n\n\nChorus', saved_at]);
  assert.equal(row.final_lyrics, null);
  assert.equal(row.status, 'requested');
  assert.equal(env.COMMISSIONS_DB.rows('outbox').length, emails);

  // The page comes back with what was saved, a leading blank line and all, not their answers.
  const html = await (await asAdmin(env, `/commission/admin/${id}/write`)).text();
  assert.match(html, /<textarea id="notes"[^>]*>\nGalway, Boston\n\n\n\nDolly in the car   <\/textarea>/);
  assert.match(html, /<textarea id="lyrics"[^>]*>\n\nVerse one\nline two/);
  assert.match(html, new RegExp(`data-saved="${saved_at}"`));
  assert.match(html, /<span id="saved" role="status">Saved [A-Z][a-z]{2} \d+, \d+:\d\d [AP]M<\/span>/);
  // Everything deleted from the left is saved as empty, not put back.
  await saveJson(env, id, { notes: '', lyrics: 'Verse one' });
  assert.equal(env.COMMISSIONS_DB.one('SELECT work_notes FROM requests WHERE id = ?', id).work_notes, '');
  assert.match(await (await asAdmin(env, `/commission/admin/${id}/write`)).text(), /<textarea id="notes"[^>]*>\n<\/textarea>/);

  // A save missing a side would blank it, so it's refused; so is one over the limit.
  const missing = await saveJson(env, id, { lyrics: 'only the right side' });
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).error, /didn’t come through/);
  const long = await saveJson(env, id, { notes: '', lyrics: 'x'.repeat(50_001) });
  assert.equal(long.status, 413);
  assert.equal((await long.json()).error, 'Each side can be up to 50,000 characters.');
  assert.equal(env.COMMISSIONS_DB.one('SELECT work_lyrics FROM requests WHERE id = ?', id).work_lyrics, 'Verse one');
  // Posts from elsewhere are refused like every admin post.
  assert.equal((await write(env, id, { action: 'save', notes: '', lyrics: 'hijacked' }, { Origin: 'https://evil.example' })).status, 403);
  // Without the script, Save posts the page and comes back to it.
  const plain = await write(env, id, { action: 'save', notes: 'n', lyrics: 'Verse one, again' });
  assert.equal(plain.status, 303);
  assert.equal(plain.headers.get('Location'), `/commission/admin/${id}/write`);
  assert.equal((await asAdmin(env, `/commission/admin/${id + 1}/write`)).status, 404);
});

test('Final lyrics keeps a copy that Deliver starts from, and the buyer never sees any of it before delivery', async () => {
  const env = await commissionEnv();
  const { id, token } = await makeRequest(env);
  assert.equal((await write(env, id, { action: 'final', notes: 'left', lyrics: '   ' })).status, 400, 'nothing to keep');
  assert.equal(env.COMMISSIONS_DB.one('SELECT final_lyrics FROM requests WHERE id = ?', id).final_lyrics, null);

  const response = await write(env, id, { action: 'final', notes: 'Biscuit', lyrics: 'Siobhan, Siobhan\nsinging Dolly in the car\n\n\n\nBiscuit barks along  ' });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), `/commission/admin/${id}/write`);
  const row = env.COMMISSIONS_DB.one('SELECT * FROM requests WHERE id = ?', id);
  // The working copy stays as typed; the kept one is tidied for delivering.
  assert.equal(row.work_lyrics, 'Siobhan, Siobhan\nsinging Dolly in the car\n\n\n\nBiscuit barks along  ');
  assert.equal(row.final_lyrics, 'Siobhan, Siobhan\nsinging Dolly in the car\n\nBiscuit barks along');
  assert.equal(row.final_at, row.work_saved_at);
  assert.equal(row.lyrics, null);
  assert.equal(row.status, 'requested');

  assert.match(await (await asAdmin(env, `/commission/admin/${id}/write`)).text(), new RegExp(`Final lyrics kept [A-Z][a-z]{2} \\d+, [^·]+ · <a href="/commission/admin/${id}#deliver">Deliver →</a>`));
  const detail = await (await asAdmin(env, `/commission/admin/${id}`)).text();
  assert.match(detail, /<h3>Final lyrics, kept [^<]+<\/h3>\n<pre class="lyrics">Siobhan, Siobhan\nsinging Dolly in the car\n\nBiscuit barks along<\/pre>/);
  assert.match(detail, /<li>Final lyrics [A-Z][a-z]{2} \d+<\/li>/);
  assert.match(detail, /<label>Lyrics <span>The final lyrics from Write\.<\/span><textarea name="lyrics" maxlength="20000" rows="10">\nSiobhan, Siobhan\nsinging Dolly/);

  // Their page and the share link show nothing of it.
  const theirs = await (await call(env, `/commission/s/${token}`)).text();
  assert.doesNotMatch(theirs, /Siobhan, Siobhan|Biscuit barks/);
  // Once delivered, the delivered lyrics are what the form shows, and the kept copy stays.
  await deliver(env, id, { lyrics: 'What went out' });
  const after = await (await asAdmin(env, `/commission/admin/${id}`)).text();
  assert.match(after, /<textarea name="lyrics" maxlength="20000" rows="10">\nWhat went out<\/textarea>/);
  assert.match(after, /<pre class="lyrics">Siobhan, Siobhan/);
});

test('Write under Access: its policy names the sign-in too, and a save lost to the sign-in says so', async () => {
  const { env, team, certs, token } = await withAccess();
  const { id } = await makeRequest(env);
  const response = await call(env, `/commission/admin/${id}/write`, { headers: { 'Cf-Access-Jwt-Assertion': await token() } }, certs);
  assert.equal(response.status, 200);
  const policy = response.headers.get('Content-Security-Policy');
  assert.match(policy, /script-src 'nonce-[0-9a-f]{32}'; connect-src 'self';/);
  assert.match(policy, new RegExp(`form-action 'self' ${team};`));
  // Final lyrics posted after the sign-in ran out comes back as a GET with ?again.
  const local = await commissionEnv();
  const one = await makeRequest(local);
  const lost = await (await asAdmin(local, `/commission/admin/${one.id}/write?again`)).text();
  assert.match(lost, new RegExp(`<a href="/commission/admin/${one.id}/write">Go back and do it again</a>`));
});

// ---- The delivery email, as Jonathan writes it --------------------------------------------------

// The text a textarea on the page starts with, as the browser would read it.
const boxText = (html, name) => html.match(new RegExp(`<textarea name="${name}"[^>]*>\\n([\\s\\S]*?)</textarea>`))[1]
  .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');

test('Deliver shows the email it will send, and sent unchanged it is the email they always got', async () => {
  const env = await commissionEnv();
  const plain = await makeRequest(env);
  const page = await (await asAdmin(env, `/commission/admin/${plain.id}`)).text();
  const draft = boxText(page, 'message');
  assert.equal(draft.split('\n\n')[0], 'Hi Pat,');
  assert.match(draft, /I finished your song for Siobhan, my sister\. It's called "\[title\]"\.\n\nListen to it and read the lyrics on your page:\n\[Listen to your song\]\n\n/);
  assert.match(draft, /\n\[Link to share\]\n\nIf something isn't right, reply and tell me\.\n\nJonathan$/);
  assert.doesNotMatch(draft, /video/);

  // Unchanged, it makes the same email as the template did.
  await deliver(env, plain.id, { title: 'Forty & Fabulous', message: draft });
  const other = await makeRequest(env, { email: 'other@example.com' });
  await deliver(env, other.id, { title: 'Forty & Fabulous' });
  const [mine, template] = env.COMMISSIONS_DB.rows('outbox', "kind = 'delivered'");
  const tokens = (row) => env.COMMISSIONS_DB.one('SELECT token, share_token FROM requests WHERE id = ?', row.request_id);
  const neutral = (row, field) => row[field].replaceAll(tokens(row).token, 'PAGE').replaceAll(tokens(row).share_token, 'SHARE');
  assert.equal(neutral(mine, 'text'), neutral(template, 'text'));
  assert.equal(neutral(mine, 'html'), neutral(template, 'html'));
  assert.equal(mine.subject, template.subject.replace('Siobhan, my sister', mine.subject.slice('Your song for '.length)));

  // Someone who asked for a video sees the sentence about it, to keep or cut.
  const video = await makeRequest(env, { email: 'video@example.com', video: 'yes' });
  assert.match(boxText(await (await asAdmin(env, `/commission/admin/${video.id}`)).text(), 'message'), /It's called "\[title\]"\. There's a video too\./);
  // A delivered song offers the update email.
  const updatedDraft = boxText(await (await asAdmin(env, `/commission/admin/${plain.id}`)).text(), 'message');
  assert.equal(updatedDraft, 'Hi Pat,\n\nI made changes to "[title]". The new version is on your page:\n[Your page]\n\nJonathan');
});

test('the delivery email goes out as he wrote it, buttons and all', async () => {
  const env = await commissionEnv();
  const { id, token } = await makeRequest(env);
  const { share_token: shareToken } = env.COMMISSIONS_DB.one('SELECT share_token FROM requests WHERE id = ?', id);
  const message = [
    'Pat!',
    'Here is "[TITLE]". I loved the soda bread story, and the <beagle>.',
    'Have a listen:\n  [listen to your song]  ',
    'Pay what you can, whenever.',
    'Jonathan'
  ].join('\n\n');
  assert.equal((await deliver(env, id, { title: 'Siobhan & Biscuit', message })).status, 303);
  const [email] = env.COMMISSIONS_DB.rows('outbox', "kind = 'delivered'");
  const page = `https://songaday.studio/commission/s/${token}`;
  assert.equal(email.text, `Pat!\n\nHere is "Siobhan & Biscuit". I loved the soda bread story, and the <beagle>.\n\nHave a listen:\n${page}\n\nPay what you can, whenever.\n\nJonathan\n`);
  assert.match(email.html, /I loved the soda bread story, and the &lt;beagle&gt;\./);
  assert.ok(email.html.includes(`<a href="${page}" style="`) && email.html.includes('>Listen to your song</a>'));
  // The share link was taken out, so it isn't there.
  assert.ok(!email.text.includes(shareToken) && !email.html.includes(shareToken));

  // Updating with his own words, and [Link to share] where he wants it.
  await deliver(env, id, { title: 'Siobhan & Biscuit (louder)', file: null, message: 'Pat,\n\nI made Biscuit louder in "[title]".\n[Your page]\n\nPass it on with this:\n[Link to share]\n\nJ' });
  const [updated] = env.COMMISSIONS_DB.rows('outbox', "kind = 'updated'");
  assert.equal(updated.subject, 'Your song for Siobhan, my sister');
  assert.equal(updated.text, `Pat,\n\nI made Biscuit louder in "Siobhan & Biscuit (louder)".\n${page}\n\nPass it on with this:\nhttps://songaday.studio/commission/share/${shareToken}\n\nJ\n`);
});

test('a delivery email without the button to their page is refused, and nothing is delivered', async () => {
  const env = await commissionEnv();
  const { id } = await makeRequest(env);
  for (const [message, problem] of [
    ['Hi Pat,\n\nHere it is: [Listen to your song]\n\nJonathan', /Keep \[Listen to your song\] in the email, on a line of its own/],
    ['Hi Pat,\n\n[Link to share]', /Keep \[Listen to your song\]/],
    ['   ', /Write the email, or untick Email them\./],
    [`[Listen to your song]\n\n${'x'.repeat(5000)}`, /Keep the email under 5,000 characters\./]
  ]) {
    const response = await deliver(env, id, { message });
    assert.equal(response.status, 400, message.slice(0, 40));
    assert.match(await response.text(), problem);
  }
  assert.equal(env.COMMISSIONS_DB.one('SELECT status FROM requests WHERE id = ?', id).status, 'requested');
  assert.equal(env.COMMISSION_FILES.objects.size, 0);
  assert.equal(env.COMMISSIONS_DB.rows('outbox', "kind = 'delivered'").length, 0);
  // Not emailing them, the box doesn't matter.
  assert.equal((await deliver(env, id, { email: '', message: 'anything at all' })).status, 303);
  assert.equal(env.COMMISSIONS_DB.one('SELECT status FROM requests WHERE id = ?', id).status, 'delivered');
  assert.equal(env.COMMISSIONS_DB.rows('outbox', "kind IN ('delivered', 'updated')").length, 0);
});
