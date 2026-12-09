// Photos and videos, from the site's side of Jonathan's Mac: the sync key, what the list holds
// (and doesn't), downloads, pulled and cleared, Delete for good, the daily cleanup, the video
// date, the admin's section and the daily summary.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runCommissionDaily } from '../commission.mjs';
import { macDeleteAfter } from '../commission-uploads.mjs';
import { LOCAL, call, commissionEnv, deliver, fakeRateLimit, form, jpeg, makeRequest, mov, sendFile } from './fake-cloudflare.mjs';

export const SYNC_TOKEN = 'mac-sync-key-for-the-tests-0123456789abcdefABCDEF';
export const SYNC_HASH = createHash('sha256').update(SYNC_TOKEN).digest('hex');
const auth = (token = SYNC_TOKEN, init = {}) => ({ ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
const post = (body = {}) => {
  const text = JSON.stringify(body);
  return auth(SYNC_TOKEN, { method: 'POST', body: text, headers: { 'Content-Type': 'application/json', 'Content-Length': String(text.length) } });
};
const syncEnv = (overrides = {}) => commissionEnv({ COMMISSION_SYNC_KEY: SYNC_HASH, COMMISSION_FOLDERS_FROM: '2026-01-01', ...overrides });
const list = async (env) => (await call(env, '/commission/sync', auth())).json();
const admin = async (env, id, fields) => call(env, `/commission/admin/${id}`, await form(fields, { headers: { Origin: LOCAL } }), null, LOCAL);

test('the sync answers only the key whose SHA-256 is set, and nothing when none is', async () => {
  const unset = await commissionEnv();
  assert.equal((await call(unset, '/commission/sync', auth())).status, 503);

  const env = await syncEnv();
  assert.equal((await call(env, '/commission/sync')).status, 401);
  assert.equal((await call(env, '/commission/sync', auth('x'.repeat(43)))).status, 401);
  assert.equal((await call(env, '/commission/sync', auth(SYNC_HASH))).status, 401);
  assert.equal((await call(env, '/commission/sync', { headers: { Authorization: `Basic ${SYNC_TOKEN}` } })).status, 401);
  const ok = await call(env, '/commission/sync', auth());
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  assert.equal((await call(env, '/commission/sync', auth(SYNC_TOKEN, { method: 'POST' }))).status, 405);
  assert.equal((await call(env, '/commission/sync/uploads/1/folder', post({ folder: 'x' }))).status, 404);

  env.UPLOAD_LIMIT = fakeRateLimit(false);
  assert.equal((await call(env, '/commission/sync', auth())).status, 429);
});

test('the list has what the Mac needs and nothing a buyer wrote but who it’s for', async () => {
  const env = await syncEnv();
  const db = env.COMMISSIONS_DB;
  const now = await makeRequest(env, { video: 'yes', deadline: '2026-12-20' });
  const older = await makeRequest(env, { email: 'older@example.com' });
  db.exec("UPDATE requests SET requested_at = '2025-11-01T00:00:00Z' WHERE id = ?", older.id);
  const held = await makeRequest(env, { email: 'held@example.com' });
  db.exec("UPDATE requests SET status = 'held' WHERE id = ?", held.id);
  const business = await makeRequest(env, { kind: 'business', email: 'biz@example.com' });
  await sendFile(env, now.token, 'IMG_1.jpg', jpeg());

  const body = await list(env);
  assert.deepEqual(body.requests.map((r) => r.id), [now.id]);
  const [r] = body.requests;
  assert.deepEqual(Object.keys(r).sort(), ['cancelled_at', 'deadline', 'delete_after', 'delivered_at', 'folder', 'id', 'recipient',
    'requested_at', 'status', 'video_at', 'wants_video']);
  assert.equal(r.recipient, 'Siobhan, my sister');
  assert.equal(r.delete_after, null);
  assert.doesNotMatch(JSON.stringify(body), /pat@example\.com|Galway|Pat Doe|Biscuit|Her ex/);
  assert.deepEqual(body.uploads.map((upload) => [upload.request_id, upload.name, upload.state, upload.type]), [[now.id, 'IMG_1.jpg', 'ready', 'image/jpeg']]);
  assert.equal(db.one('SELECT at FROM sync_checkin').at, body.now);

  // An older request, or a business one, is listed once it has files.
  db.exec(`INSERT INTO uploads (request_id, r2_key, name, size, state, created_at) VALUES (?, 'uploads/x/1', 'a.jpg', 1, 'pulled', '2026-12-01T00:00:00Z'),
    (?, 'uploads/x/2', 'b.jpg', 1, 'pulled', '2026-12-01T00:00:00Z')`, older.id, business.id);
  assert.deepEqual((await list(env)).requests.map((r) => r.id), [now.id, older.id, business.id]);
});

test('a request marked as spam is out of the Mac’s list, and so are its files still waiting', async () => {
  const env = await syncEnv();
  const db = env.COMMISSIONS_DB;
  const real = await makeRequest(env, { video: 'yes', email: 'real@example.com' });
  const scam = await makeRequest(env, { video: 'yes', email: 'scam@example.com' });
  await sendFile(env, real.token, 'real.jpg', jpeg());
  await sendFile(env, scam.token, 'scam.jpg', jpeg());
  // One of its files the Mac already has: it's erased there when the request is deleted for good.
  db.exec(`INSERT INTO uploads (request_id, r2_key, name, size, state, created_at, pulled_at) VALUES (?, 'uploads/x/9', 'had.jpg', 1, 'pulled', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`, scam.id);
  await admin(env, scam.id, { action: 'spam' });
  const body = await list(env);
  assert.deepEqual(body.requests.map((r) => r.id), [real.id]);
  assert.deepEqual(body.uploads.map((upload) => [upload.request_id, upload.name]), [[real.id, 'real.jpg'], [scam.id, 'had.jpg']]);
  // And with the request's page cancelled, no more come.
  assert.equal((await sendFile(env, scam.token, 'more.jpg', jpeg())).status, 409);

  await admin(env, scam.id, { action: 'not-spam' });
  assert.deepEqual((await list(env)).requests.map((r) => r.id), [real.id, scam.id]);
  assert.equal((await list(env)).uploads.length, 3);
});

test('the Mac downloads a file, then it’s deleted from storage; cleared marks it gone from the Mac', async () => {
  const env = await syncEnv();
  const db = env.COMMISSIONS_DB;
  const { token, id } = await makeRequest(env, { video: 'yes' });
  const bytes = mov(5000);
  const { id: upload } = await sendFile(env, token, 'clip.mov', bytes);
  const key = db.one('SELECT r2_key FROM uploads WHERE id = ?', upload).r2_key;

  const whole = await call(env, `/commission/sync/uploads/${upload}`, auth());
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal(whole.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), bytes);
  const rest = await call(env, `/commission/sync/uploads/${upload}`, auth(SYNC_TOKEN, { headers: { Range: 'bytes=4000-' } }));
  assert.equal(rest.status, 206);
  assert.deepEqual(new Uint8Array(await rest.arrayBuffer()), bytes.subarray(4000));
  assert.equal((await call(env, `/commission/sync/uploads/${upload}`)).status, 401);

  assert.equal((await call(env, '/commission/sync/requests/999/folder', post({ folder: 'Personal_2026/December_2026/X' }))).status, 404);
  assert.equal((await call(env, `/commission/sync/requests/${id}/folder`, post({ folder: 'Personal_2026/December_2026/Siobhan, my sister' }))).status, 200);
  assert.equal(db.one('SELECT folder FROM requests WHERE id = ?', id).folder, 'Personal_2026/December_2026/Siobhan, my sister');

  assert.equal((await call(env, `/commission/sync/uploads/${upload}/pulled`, post())).status, 200);
  assert.equal(env.COMMISSION_FILES.objects.has(key), false);
  assert.equal(db.one('SELECT state FROM uploads WHERE id = ?', upload).state, 'pulled');
  assert.equal((await call(env, `/commission/sync/uploads/${upload}`, auth())).status, 404);
  // The buyer still sees it as received.
  assert.deepEqual((await (await call(env, `/commission/s/${token}/uploads`)).json()).uploads.map((file) => file.name), ['clip.mov']);

  assert.equal((await call(env, `/commission/sync/uploads/${upload}/cleared`, post())).status, 200);
  assert.ok(db.one('SELECT cleared_at FROM uploads WHERE id = ?', upload).cleared_at);
  assert.deepEqual((await list(env)).uploads, []);
});

test('the video going out sets when the Mac deletes its copies', async () => {
  const env = await syncEnv();
  const db = env.COMMISSIONS_DB;
  const { id } = await makeRequest(env, { video: 'yes', deadline: '2026-12-20' });
  assert.equal((await deliver(env, id)).status, 303);
  assert.equal(db.one('SELECT video_at FROM requests WHERE id = ?', id).video_at, null);
  assert.equal(macDeleteAfter(db.one('SELECT * FROM requests WHERE id = ?', id)), null);

  assert.equal((await admin(env, id, { action: 'deliver', form_id: 'b'.repeat(32), title: 'T', lyrics: 'L', video_url: 'https://youtu.be/abc' })).status, 303);
  const first = db.one('SELECT video_at FROM requests WHERE id = ?', id).video_at;
  assert.ok(first);
  // Saving again keeps the first time; taking the link off clears it.
  assert.equal((await admin(env, id, { action: 'deliver', form_id: 'c'.repeat(32), title: 'T', lyrics: 'L', video_url: 'https://youtu.be/abcd' })).status, 303);
  assert.equal(db.one('SELECT video_at FROM requests WHERE id = ?', id).video_at, first);
  assert.equal((await admin(env, id, { action: 'deliver', form_id: 'd'.repeat(32), title: 'T', lyrics: 'L', video_url: '' })).status, 303);
  assert.equal(db.one('SELECT video_at FROM requests WHERE id = ?', id).video_at, null);

  const day = 86_400_000;
  const r = { status: 'delivered', wants_video: 1, deadline: '2026-12-20', video_at: '2026-12-10T15:00:00.000Z', delivered_at: '2026-12-09T00:00:00Z' };
  // The deadline is later: ten days after the end of Dec 20 in New York.
  assert.equal(macDeleteAfter(r), new Date(Date.parse('2026-12-21T04:59:59Z') + 10 * day).toISOString());
  assert.equal(macDeleteAfter({ ...r, video_at: '2026-12-28T15:00:00.000Z' }), '2027-01-07T15:00:00.000Z');
  assert.equal(macDeleteAfter({ ...r, deadline: null }), '2026-12-20T15:00:00.000Z');
  assert.equal(macDeleteAfter({ ...r, video_at: null }), null);
  assert.equal(macDeleteAfter({ ...r, wants_video: 0, video_at: null }), '2026-12-19T00:00:00.000Z');
  assert.equal(macDeleteAfter({ ...r, wants_video: 0, status: 'requested', delivered_at: null, video_at: null }), null);
  assert.equal(macDeleteAfter({ ...r, status: 'cancelled', cancelled_at: '2026-12-01T00:00:00Z' }), '2026-12-11T00:00:00.000Z');
});

test('Delete for good takes the files out of storage now, and off the Mac at its next check-in', async () => {
  const env = await syncEnv();
  const db = env.COMMISSIONS_DB;
  const { token, id } = await makeRequest(env, { video: 'yes' });
  const { id: onMac } = await sendFile(env, token, 'a.jpg', jpeg());
  const { id: waiting } = await sendFile(env, token, 'b.jpg', jpeg());
  const { id: gone } = await sendFile(env, token, 'c.jpg', jpeg());
  await call(env, `/commission/sync/uploads/${onMac}/pulled`, post());
  await call(env, `/commission/sync/uploads/${gone}/pulled`, post());
  await call(env, `/commission/sync/uploads/${gone}/cleared`, post());
  const waitingKey = db.one('SELECT r2_key FROM uploads WHERE id = ?', waiting).r2_key;

  assert.equal((await admin(env, id, { action: 'delete', confirm: 'yes' })).status, 303);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM requests WHERE id = ?', id).n, 0);
  assert.equal(env.COMMISSION_FILES.objects.has(waitingKey), false);
  assert.deepEqual(db.rows('uploads').map((row) => [row.id, row.state, row.name]), [[onMac, 'erase', '']]);

  const body = await list(env);
  assert.deepEqual(body.requests, []);
  assert.deepEqual(body.uploads.map((upload) => [upload.id, upload.request_id, upload.state]), [[onMac, id, 'erase']]);
  assert.equal((await call(env, `/commission/sync/uploads/${onMac}/cleared`, post())).status, 200);
  assert.deepEqual(db.rows('uploads'), []);
});

test('the daily run clears files given up on, a cancelled song’s files the Mac never took, and old records', async () => {
  const env = await syncEnv();
  const db = env.COMMISSIONS_DB;
  const { token, id } = await makeRequest(env, { video: 'yes' });
  const base = `/commission/s/${token}/uploads`;
  const text = JSON.stringify({ name: 'half.mov', size: 30 * 1024 * 1024 });
  const begun = await (await call(env, base, { method: 'POST', body: text, headers: { 'Content-Length': String(text.length) } })).json();
  const { id: ready } = await sendFile(env, token, 'a.jpg', jpeg());
  const { id: old } = await sendFile(env, token, 'b.jpg', jpeg());
  await call(env, `/commission/sync/uploads/${old}/pulled`, post());
  await call(env, `/commission/sync/uploads/${old}/cleared`, post());
  const readyKey = db.one('SELECT r2_key FROM uploads WHERE id = ?', ready).r2_key;

  const soon = new Date(Date.now() + 3 * 86_400_000);
  await runCommissionDaily(env, soon);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM uploads WHERE id = ?', begun.id).n, 0);
  assert.equal(env.COMMISSION_FILES.uploads.size, 0);
  assert.equal(db.one('SELECT state FROM uploads WHERE id = ?', ready).state, 'ready');

  db.exec("UPDATE requests SET status = 'cancelled', cancelled_at = ? WHERE id = ?", new Date(Date.now() - 11 * 86_400_000).toISOString(), id);
  await runCommissionDaily(env, new Date());
  assert.equal(db.one('SELECT COUNT(*) AS n FROM uploads WHERE id = ?', ready).n, 0);
  assert.equal(env.COMMISSION_FILES.objects.has(readyKey), false);

  db.exec("UPDATE uploads SET cleared_at = '2026-01-01T00:00:00Z' WHERE id = ?", old);
  await runCommissionDaily(env, new Date());
  assert.deepEqual(db.rows('uploads'), []);
});

test('a cancelled request removed after 90 days leaves its files on the Mac to be erased', async () => {
  const env = await syncEnv();
  const db = env.COMMISSIONS_DB;
  const { token, id } = await makeRequest(env, { video: 'yes' });
  const { id: upload } = await sendFile(env, token, 'a.jpg', jpeg());
  await call(env, `/commission/sync/uploads/${upload}/pulled`, post());
  db.exec("UPDATE requests SET status = 'cancelled', cancelled_at = '2026-01-01T00:00:00Z' WHERE id = ?", id);
  await runCommissionDaily(env, new Date());
  assert.equal(db.one('SELECT COUNT(*) AS n FROM requests WHERE id = ?', id).n, 0);
  assert.deepEqual(db.rows('uploads').map((row) => row.state), ['erase']);
});

test('the admin shows the files, where each one is, the folder and the Mac’s last check-in', async () => {
  const env = await syncEnv();
  const db = env.COMMISSIONS_DB;
  const { token, id } = await makeRequest(env, { video: 'yes' });
  const page = async () => (await call(env, `/commission/admin/${id}`, {}, null, LOCAL)).text();
  let html = await page();
  assert.match(html, /<h2 id="photos">Photos and videos<\/h2>/);
  assert.match(html, new RegExp(`<p class="link">https://songaday\\.studio/commission/s/${token}#photos</p>`));
  assert.match(html, /Nothing yet\./);
  assert.match(html, /Your Mac hasn’t checked in yet/);

  const { id: a } = await sendFile(env, token, 'a.jpg', jpeg());
  await sendFile(env, token, 'b.jpg', jpeg());
  await sendFile(env, token, 'note.mov', new TextEncoder().encode('not a video, just some words in a file'));
  await list(env);
  await call(env, `/commission/sync/uploads/${a}/pulled`, post());
  await call(env, `/commission/sync/requests/${id}/folder`, post({ folder: 'Personal_2026/December_2026/Siobhan, my sister' }));
  html = await page();
  assert.match(html, /<td>a\.jpg<\/td><td>2 KB<\/td><td>on your Mac since [A-Z][a-z]{2} \d+<\/td>/);
  assert.match(html, /<td>b\.jpg<\/td><td>2 KB<\/td><td>waiting for your Mac \(since [A-Z][a-z]{2} \d+\)<\/td>/);
  assert.match(html, /<td>note\.mov<\/td><td>1 KB<\/td><td>not a photo or video: deleted<\/td>/);
  assert.match(html, /Folder: Personal_2026\/December_2026\/Siobhan, my sister\. Your Mac last checked in /);
  assert.match(html, /their photos and videos \(here now, on your Mac when it next checks in\)/);

  const plain = await makeRequest(env, { email: 'plain@example.com' });
  assert.doesNotMatch(await (await call(env, `/commission/admin/${plain.id}`, {}, null, LOCAL)).text(), /id="photos"/);
});

test('the daily summary counts new photos and videos, and says when the Mac hasn’t taken them in a day', async () => {
  const env = await syncEnv({ email: true });
  const db = env.COMMISSIONS_DB;
  const { token, id } = await makeRequest(env, { video: 'yes' });
  await sendFile(env, token, 'a.jpg', jpeg());
  await sendFile(env, token, 'b.jpg', jpeg());
  db.exec("UPDATE outbox SET sent_at = created_at");
  await runCommissionDaily(env, new Date(Date.now() + 60_000));
  let summary = db.one("SELECT text FROM outbox WHERE kind = 'summary' ORDER BY id DESC LIMIT 1").text;
  assert.match(summary, new RegExp(`Photos and videos sent for music videos: #${id}: 2`));
  assert.doesNotMatch(summary, /waited more than a day/);

  db.exec("UPDATE uploads SET uploaded_at = '2026-01-01T00:00:00Z'");
  db.exec("UPDATE outbox SET created_at = '2026-01-02T00:00:00Z' WHERE kind = 'summary'");
  await runCommissionDaily(env, new Date(Date.now() + 2 * 86_400_000));
  summary = db.one("SELECT text FROM outbox WHERE kind = 'summary' ORDER BY id DESC LIMIT 1").text;
  assert.match(summary, /Needs a look: 2 photos and videos have waited more than a day for your Mac \(node commission-sync\.mjs status\)/);
  assert.doesNotMatch(summary, /Photos and videos sent for music videos/);
});
