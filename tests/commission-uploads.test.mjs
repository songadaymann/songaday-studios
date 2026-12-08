// Photos and videos for a music video, from the buyer's side: their page's upload section, the
// pieces, the checks on what a file really is, the limits, and when the page stops taking them.
import assert from 'node:assert/strict';
import test from 'node:test';
import { sniffMedia, uploadName } from '../commission-core.mjs';
import { UPLOAD_MAX_FILES, UPLOAD_PART_BYTES } from '../commission-config.mjs';
import { LOCAL, call, commissionEnv, deliver, fakeRateLimit, form, jpeg, jsonInit, makeRequest, mov, putInit, sendFile } from './fake-cloudflare.mjs';

const page = async (env, token) => (await call(env, `/commission/s/${token}`)).text();

test('sniffMedia knows photos and videos by their first bytes, and nothing else', () => {
  const ftyp = (brand) => new Uint8Array([0, 0, 0, 0x18, ...Buffer.from(`ftyp${brand}`), 0, 0, 0, 0, 0, 0, 0, 0]);
  const pad = (bytes) => new Uint8Array([...bytes, ...new Array(16).fill(0)]);
  assert.equal(sniffMedia(jpeg()).type, 'image/jpeg');
  assert.equal(sniffMedia(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])).type, 'image/png');
  assert.equal(sniffMedia(pad(Buffer.from('GIF89a'))).type, 'image/gif');
  assert.equal(sniffMedia(pad([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP')])).type, 'image/webp');
  assert.equal(sniffMedia(ftyp('heic')).type, 'image/heic');
  assert.equal(sniffMedia(ftyp('qt  ')).type, 'video/quicktime');
  assert.equal(sniffMedia(ftyp('isom')).type, 'video/mp4');
  assert.equal(sniffMedia(ftyp('mp42')).type, 'video/mp4');
  assert.equal(sniffMedia(ftyp('M4V ')).type, 'video/x-m4v');
  assert.equal(sniffMedia(ftyp('3gp5')).type, 'video/3gpp');
  assert.equal(sniffMedia(pad([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.from('webm')])).type, 'video/webm');
  // Audio, documents and archives are refused, an M4A included (its brand isn't a video's).
  assert.equal(sniffMedia(ftyp('M4A ')), null);
  assert.equal(sniffMedia(pad(Buffer.from('ID3'))), null);
  assert.equal(sniffMedia(pad(Buffer.from('%PDF-1.7'))), null);
  assert.equal(sniffMedia(pad([0x50, 0x4b, 0x03, 0x04])), null);
  assert.equal(sniffMedia(new Uint8Array([0xff, 0xd8, 0xff])), null);

  const found = sniffMedia(jpeg());
  assert.equal(uploadName('IMG_1.JPG', found), 'IMG_1.JPG');
  assert.equal(uploadName('IMG_1.png', found), 'IMG_1.jpg');
  assert.equal(uploadName('scan', found), 'scan.jpg');
  assert.equal(uploadName('../../etc/passwd', found), 'etc-passwd.jpg');
  assert.equal(uploadName('.hidden.jpg', found), 'hidden.jpg');
  assert.ok(uploadName(`${'x'.repeat(300)}.jpg`, found).length <= 110);
});

test('a buyer who asked for a video gets the section and sends a photo and a video in pieces', async () => {
  const env = await commissionEnv();
  const db = env.COMMISSIONS_DB;
  const { token, id } = await makeRequest(env, { video: 'yes' });
  const email = db.one("SELECT text, html FROM outbox WHERE kind = 'received' AND request_id = ?", id);
  assert.match(email.text, new RegExp(`/commission/s/${token}#photos`));
  assert.match(email.html, />Add photos and videos<\/a>/);

  let html = await page(env, token);
  assert.match(html, /<section class="commission-box commission-photos" id="photos"/);
  assert.match(html, new RegExp(`data-uploads="/commission/s/${token}/uploads"`));
  assert.match(html, /<noscript>/);
  assert.match(html, /<h3 hidden data-upload-heading>/);

  const photo = await sendFile(env, token, 'IMG_0001.JPG', jpeg(3000));
  assert.equal(photo.status, 200);
  assert.deepEqual(photo.body.uploads.map((file) => file.name), ['IMG_0001.JPG']);

  // Two pieces: a full one and the rest.
  const video = mov(UPLOAD_PART_BYTES + 4321);
  const clip = await sendFile(env, token, 'clip', video);
  assert.equal(clip.status, 200);
  assert.deepEqual(clip.body.uploads.map((file) => [file.name, file.type]), [['IMG_0001.JPG', 'image/jpeg'], ['clip.mov', 'video/quicktime']]);

  const rows = db.rows('uploads');
  assert.deepEqual(rows.map((row) => [row.request_id, row.state, row.size, row.upload_id]), [[id, 'ready', 3000, null], [id, 'ready', video.length, null]]);
  assert.match(rows[1].r2_key, new RegExp(`^uploads/${id}/[0-9a-f]{32}$`));
  assert.deepEqual(env.COMMISSION_FILES.objects.get(rows[1].r2_key).bytes, video);
  assert.equal(env.COMMISSION_FILES.uploads.size, 0);

  html = await page(env, token);
  assert.match(html, /<li>IMG_0001\.JPG <span class="commission-fine">3 KB<\/span><\/li>/);
  assert.match(html, /<li>clip\.mov <span class="commission-fine">16\.0 MB<\/span><\/li>/);
  assert.match(html, /<h3 data-upload-heading>What I’ve got<\/h3>/);
  const listed = await (await call(env, `/commission/s/${token}/uploads`)).json();
  assert.deepEqual(listed, { open: true, uploads: photo.body.uploads.concat(clip.body.uploads.slice(1)) });
});

test('a file that isn’t a photo or video is deleted and refused, whatever its name', async () => {
  const env = await commissionEnv();
  const { token } = await makeRequest(env, { video: 'yes' });
  const sent = await sendFile(env, token, 'holiday.mov', new TextEncoder().encode('just some text, not a video at all'));
  assert.equal(sent.status, 415);
  assert.match(sent.body.error, /isn’t a photo or video I can use/);
  const [row] = env.COMMISSIONS_DB.rows('uploads');
  assert.equal(row.state, 'refused');
  assert.equal(env.COMMISSION_FILES.objects.has(row.r2_key), false);
  assert.deepEqual((await (await call(env, `/commission/s/${token}/uploads`)).json()).uploads, []);
});

test('the page takes files only while the video is still to come', async () => {
  const env = await commissionEnv();
  const db = env.COMMISSIONS_DB;
  const start = (token) => call(env, `/commission/s/${token}/uploads`, jsonInit('POST', { name: 'a.jpg', size: 10 }));

  const plain = await makeRequest(env, { email: 'plain@example.com' });
  assert.doesNotMatch(await page(env, plain.token), /id="photos"/);
  assert.equal((await start(plain.token)).status, 409);

  const held = await makeRequest(env, { video: 'yes', email: 'held@example.com' });
  db.exec("UPDATE requests SET status = 'held' WHERE id = ?", held.id);
  assert.doesNotMatch(await page(env, held.token), /id="photos"/);
  assert.equal((await start(held.token)).status, 409);

  // Delivered without the video: still open, below the song.
  const song = await makeRequest(env, { video: 'yes', email: 'song@example.com' });
  assert.equal((await deliver(env, song.id)).status, 303);
  assert.match(await page(env, song.token), /id="photos"/);
  assert.equal((await start(song.token)).status, 201);

  // The video link saved: closed.
  const admin = async (id, fields) => call(env, `/commission/admin/${id}`, await form(fields, { headers: { Origin: LOCAL } }), null, LOCAL);
  assert.equal((await admin(song.id, { action: 'deliver', form_id: 'a'.repeat(32), title: 'T', lyrics: 'L', video_url: 'https://youtu.be/abc' })).status, 303);
  assert.doesNotMatch(await page(env, song.token), /id="photos"/);
  const closed = await start(song.token);
  assert.equal(closed.status, 409);
  assert.match((await closed.json()).error, /video’s done/);

  // Video wanted unticked: closed.
  const unticked = await makeRequest(env, { video: 'yes', email: 'unticked@example.com' });
  assert.equal((await admin(unticked.id, { action: 'edit', floor: '200', may_publish: 'yes' })).status, 303);
  assert.equal((await start(unticked.token)).status, 409);

  const cancelled = await makeRequest(env, { video: 'yes', email: 'cancelled@example.com' });
  db.exec("UPDATE requests SET status = 'cancelled', cancelled_at = '2026-12-01T00:00:00Z' WHERE id = ?", cancelled.id);
  assert.equal((await start(cancelled.token)).status, 409);

  const nobody = await call(env, `/commission/s/${'0'.repeat(32)}/uploads`, jsonInit('POST', { name: 'a.jpg', size: 10 }));
  assert.equal(nobody.status, 404);
});

test('sizes, counts, pieces and other songs’ files are checked', async () => {
  const env = await commissionEnv();
  const db = env.COMMISSIONS_DB;
  const { token, id } = await makeRequest(env, { video: 'yes' });
  const other = await makeRequest(env, { video: 'yes', email: 'other@example.com' });
  const base = `/commission/s/${token}/uploads`;
  const start = (body) => call(env, base, jsonInit('POST', body));

  assert.equal((await start({ name: 'huge.mov', size: 5 * 1024 ** 3 })).status, 413);
  assert.equal((await start({ name: 'empty.jpg', size: 0 })).status, 400);
  assert.equal((await start({ name: 'a.jpg', size: '10' })).status, 400);
  assert.equal((await call(env, base, { method: 'POST', body: '{"name":"a.jpg","size":10}' })).status, 400);

  // A piece the wrong size, a piece that isn't there, and pieces missing at the end.
  const begun = await (await start({ name: 'clip.mov', size: UPLOAD_PART_BYTES + 10 })).json();
  assert.equal(begun.parts, 2);
  assert.equal((await call(env, `${base}/${begun.id}/1`, putInit(new Uint8Array(100)))).status, 400);
  assert.equal((await call(env, `${base}/${begun.id}/3`, putInit(new Uint8Array(10)))).status, 400);
  assert.equal((await call(env, `${base}/${begun.id}/2`, putInit(new Uint8Array(10)))).status, 200);
  assert.equal((await call(env, `${base}/${begun.id}/complete`, jsonInit('POST', { parts: [] }))).status, 400);
  assert.equal((await call(env, `${base}/${begun.id}/1`, { method: 'POST' })).status, 405);

  // Another song's link can't touch this file.
  const theirs = `/commission/s/${other.token}/uploads/${begun.id}`;
  assert.equal((await call(env, `${theirs}/2`, putInit(new Uint8Array(10)))).status, 404);
  assert.equal((await call(env, `${theirs}/abort`, jsonInit('POST', {}))).status, 200);
  assert.equal(db.one('SELECT state FROM uploads WHERE id = ?', begun.id).state, 'uploading');

  // Abort: the row and the pieces go.
  assert.equal((await call(env, `${base}/${begun.id}/abort`, jsonInit('POST', {}))).status, 200);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM uploads').n, 0);
  assert.equal(env.COMMISSION_FILES.uploads.size, 0);

  // The most files a song takes, and the most bytes.
  const insert = (size, state = 'ready') => db.exec(`INSERT INTO uploads (request_id, r2_key, name, size, state, created_at)
    VALUES (?, ?, 'x.jpg', ?, ?, '2026-12-01T00:00:00Z')`, id, `uploads/${id}/${crypto.randomUUID()}`, size, state);
  for (let n = 0; n < UPLOAD_MAX_FILES; n++) insert(10);
  const full = await start({ name: 'one-more.jpg', size: 10 });
  assert.equal(full.status, 413);
  assert.match((await full.json()).error, /as many files as I can take here \(100\)/);
  assert.equal(env.COMMISSION_FILES.uploads.size, 0);
  db.exec('DELETE FROM uploads');
  insert(19 * 1024 ** 3, 'pulled');
  const big = await start({ name: 'big.mov', size: 2 * 1024 ** 3 });
  assert.equal(big.status, 413);
  assert.match((await big.json()).error, /20 GB in all/);
  // Refused files don't count.
  db.exec("UPDATE uploads SET state = 'refused'");
  assert.equal((await start({ name: 'fine.mov', size: 2 * 1024 ** 3 })).status, 201);

  env.UPLOAD_LIMIT = fakeRateLimit(false);
  assert.equal((await start({ name: 'a.jpg', size: 10 })).status, 429);
  assert.equal(env.UPLOAD_LIMIT.calls[0].key, `start:${token}`);
});
