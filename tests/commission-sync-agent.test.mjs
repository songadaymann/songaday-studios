// The Mac's script (commission-sync.mjs) against the real Worker, in-process, with a temporary
// folder for the Personal folder: folders by month and "for" line, finding a folder again by its
// marker, downloads and their checks, and deleting only what it downloaded, only when it's time.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import worker from '../worker.mjs';
import { MANIFEST, MARKER, MEDIA_FOLDER, findFolders, folderName, monthFolder, syncPass } from '../commission-sync.mjs';
import { LOCAL, call, commissionEnv, form, jpeg, makeRequest, mov, sendFile } from './fake-cloudflare.mjs';

const TOKEN = 'the-macs-own-key-0123456789abcdefghijklmnopqrstuvwxyz';
const SITE = 'https://songaday.studio';

async function setup() {
  const env = await commissionEnv({
    COMMISSION_SYNC_KEY: createHash('sha256').update(TOKEN).digest('hex'), COMMISSION_FOLDERS_FROM: '2026-01-01'
  });
  const folder = await mkdtemp(path.join(tmpdir(), 'songaday-personal-'));
  // The Worker as the Mac reaches it; Node's fetch would add the body's length itself.
  const fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    if (typeof init.body === 'string') headers.set('Content-Length', String(Buffer.byteLength(init.body)));
    return worker.fetch(new Request(url, { ...init, headers }), env);
  };
  const pass = (now = Date.now()) => syncPass({ site: SITE, folder, token: TOKEN, fetch, now: () => now });
  return { env, db: env.COMMISSIONS_DB, folder, pass };
}
const admin = async (env, id, fields) => call(env, `/commission/admin/${id}`, await form(fields, { headers: { Origin: LOCAL } }), null, LOCAL);
const exists = async (file) => Boolean(await stat(file).catch(() => null));

test('folder names: the month it came in, in New York, and the "for" line cleaned and cut', () => {
  assert.equal(monthFolder('2027-01-01T03:00:00Z'), path.join('Personal_2026', 'December_2026'));
  assert.equal(monthFolder('2027-01-01T06:00:00Z'), path.join('Personal_2027', 'January_2027'));
  assert.equal(folderName({ id: 1, recipient: 'Rowan, Markie / Dad: and Mom' }), 'Rowan, Markie Dad and Mom');
  assert.equal(folderName({ id: 2, recipient: '...  ' }), 'Request 2');
  assert.equal(folderName({ id: 3, recipient: '.hidden name.' }), 'hidden name');
  const long = folderName({ id: 4, recipient: 'Grandma Josephine and Grandpa Theodore on their sixtieth wedding anniversary' });
  assert.equal(long, 'Grandma Josephine and Grandpa Theodore on their sixtieth');
  assert.ok([...long].length <= 60);
});

test('each new request gets a folder once, found again by its marker after a rename', async () => {
  const { env, db, folder, pass } = await setup();
  const first = await makeRequest(env, { recipient: 'Minnie' });
  const second = await makeRequest(env, { recipient: 'Minnie', email: 'b@example.com' });
  const late = await makeRequest(env, { recipient: 'New Year baby', email: 'c@example.com' });
  const cancelled = await makeRequest(env, { recipient: 'Nobody', email: 'd@example.com' });
  const before = await makeRequest(env, { recipient: 'Before launch', email: 'e@example.com' });
  db.exec("UPDATE requests SET requested_at = '2026-12-05T15:00:00Z' WHERE id IN (?, ?)", first.id, second.id);
  db.exec("UPDATE requests SET requested_at = '2027-01-01T06:00:00Z' WHERE id = ?", late.id);
  db.exec("UPDATE requests SET status = 'cancelled', cancelled_at = '2026-12-06T00:00:00Z' WHERE id = ?", cancelled.id);
  db.exec("UPDATE requests SET requested_at = '2025-12-31T00:00:00Z' WHERE id = ?", before.id);

  const done = await pass();
  assert.deepEqual(done.errors, []);
  const december = path.join(folder, 'Personal_2026', 'December_2026');
  assert.deepEqual((await readdir(december)).sort(), ['Minnie', 'Minnie 2']);
  assert.deepEqual(await readdir(path.join(folder, 'Personal_2027', 'January_2027')), ['New Year baby']);
  const marker = JSON.parse(await readFile(path.join(december, 'Minnie', MARKER), 'utf8'));
  assert.equal(marker.request, first.id);
  assert.equal(marker.site, 'songaday.studio');
  assert.equal(db.one('SELECT folder FROM requests WHERE id = ?', second.id).folder, 'Personal_2026/December_2026/Minnie 2');

  // A second pass makes nothing new.
  assert.deepEqual((await pass()).made, []);

  // Renamed and moved to another month: found by its marker, and the site told where it is now.
  await rename(path.join(december, 'Minnie 2'), path.join(folder, 'Personal_2027', 'January_2027', 'Minnie B'));
  const again = await pass();
  assert.deepEqual(again.made, []);
  assert.equal(db.one('SELECT folder FROM requests WHERE id = ?', second.id).folder, 'Personal_2027/January_2027/Minnie B');
  assert.equal((await findFolders(folder, 'songaday.studio')).get(second.id), path.join(folder, 'Personal_2027', 'January_2027', 'Minnie B'));
  // A marker from another site (wrangler dev, say) is ignored.
  assert.equal((await findFolders(folder, 'localhost:8787')).size, 0);
  await rm(folder, { recursive: true });
});

test('files come down whole into Photos and videos, and leave storage', async () => {
  const { env, db, folder, pass } = await setup();
  const { token, id } = await makeRequest(env, { recipient: 'Siobhan', video: 'yes' });
  const photo = jpeg(4000);
  const clip = mov(5 * 1024 * 1024 + 7);
  await sendFile(env, token, 'IMG_0001.JPG', photo);
  await sendFile(env, token, 'IMG_0001.JPG', jpeg(3000));
  await sendFile(env, token, 'clip.mov', clip);

  const done = await pass();
  assert.deepEqual(done.errors, []);
  assert.equal(done.pulled.length, 3);
  const dir = path.join(folder, db.one('SELECT folder FROM requests WHERE id = ?', id).folder);
  const media = path.join(dir, MEDIA_FOLDER);
  assert.deepEqual((await readdir(media)).sort(), [MANIFEST, 'IMG_0001 2.JPG', 'IMG_0001.JPG', 'clip.mov']);
  assert.deepEqual(new Uint8Array(await readFile(path.join(media, 'IMG_0001.JPG'))), photo);
  assert.deepEqual(new Uint8Array(await readFile(path.join(media, 'clip.mov'))), clip);
  assert.deepEqual(db.rows('uploads').map((row) => row.state), ['pulled', 'pulled', 'pulled']);
  assert.equal(env.COMMISSION_FILES.objects.size, 0);
  const manifest = JSON.parse(await readFile(path.join(media, MANIFEST), 'utf8')).files;
  assert.deepEqual(Object.values(manifest).map((entry) => [entry.name, entry.size]).sort(), [['IMG_0001 2.JPG', 3000], ['IMG_0001.JPG', 4000], ['clip.mov', clip.length]]);

  // A file whose size doesn't come out right stays on the site, and nothing half-done is named.
  const { id: odd } = await sendFile(env, token, 'odd.jpg', jpeg(2000));
  db.exec('UPDATE uploads SET size = 2005 WHERE id = ?', odd);
  const short = await pass();
  assert.equal(short.pulled.length, 0);
  assert.match(short.errors[0], /came to 2000 bytes, not 2005/);
  assert.equal(db.one('SELECT state FROM uploads WHERE id = ?', odd).state, 'ready');
  assert.equal(await exists(path.join(media, 'odd.jpg')), false);
  await rm(folder, { recursive: true });
});

test('copies are deleted only once it’s time, only the ones it downloaded, and not if they changed', async () => {
  const { env, db, folder, pass } = await setup();
  const { token, id } = await makeRequest(env, { recipient: 'Siobhan', video: 'yes', deadline: '2026-12-20' });
  await sendFile(env, token, 'a.jpg', jpeg());
  await sendFile(env, token, 'b.jpg', jpeg());
  await pass();
  const dir = path.join(folder, db.one('SELECT folder FROM requests WHERE id = ?', id).folder);
  const media = path.join(dir, MEDIA_FOLDER);
  await writeFile(path.join(media, 'my own edit.txt'), 'Jonathan’s');
  await writeFile(path.join(dir, 'Siobhan.logicx'), 'the song');

  // No video yet: nothing is due, however late it gets.
  assert.deepEqual((await pass(Date.parse('2027-06-01T00:00:00Z'))).deleted, []);

  await admin(env, id, { action: 'deliver', form_id: 'e'.repeat(32), title: 'T', lyrics: 'L', video_url: 'https://youtu.be/abc', song: [new Uint8Array([0x49, 0x44, 0x33, ...new Array(40).fill(1)]), 'song.mp3', 'audio/mpeg'] });
  const { video_at: videoAt } = db.one('SELECT video_at FROM requests WHERE id = ?', id);
  assert.ok(videoAt);
  const due = Math.max(Date.parse('2026-12-21T04:59:59Z'), Date.parse(videoAt)) + 10 * 86_400_000;
  assert.deepEqual((await pass(due - 60_000)).deleted, []);
  assert.equal(await exists(path.join(media, 'a.jpg')), true);

  // b.jpg was changed after it came down: it's Jonathan's now.
  await appendFile(path.join(media, 'b.jpg'), 'edited');
  const done = await pass(due + 60_000);
  assert.deepEqual(done.deleted, [`#${id} a.jpg`]);
  assert.match(done.kept[0], /b\.jpg \(changed since it was downloaded/);
  assert.deepEqual((await readdir(media)).sort(), ['b.jpg', 'my own edit.txt']);
  assert.ok(await exists(path.join(dir, 'Siobhan.logicx')));
  assert.ok(db.rows('uploads').every((row) => row.cleared_at));
  assert.deepEqual((await pass(due + 120_000)).deleted, []);
  await rm(folder, { recursive: true });
});

test('Delete for good erases the copies and a folder with nothing else in it', async () => {
  const { env, db, folder, pass } = await setup();
  const kept = await makeRequest(env, { recipient: 'Keeps his work', video: 'yes', email: 'k@example.com' });
  const gone = await makeRequest(env, { recipient: 'Forget me', video: 'yes' });
  await sendFile(env, kept.token, 'a.jpg', jpeg());
  await sendFile(env, gone.token, 'b.jpg', jpeg());
  await pass();
  const keptDir = path.join(folder, db.one('SELECT folder FROM requests WHERE id = ?', kept.id).folder);
  const goneDir = path.join(folder, db.one('SELECT folder FROM requests WHERE id = ?', gone.id).folder);
  await writeFile(path.join(keptDir, 'song.logicx'), 'his');

  for (const r of [kept, gone]) assert.equal((await admin(env, r.id, { action: 'delete', confirm: 'yes' })).status, 303);
  const done = await pass();
  assert.deepEqual(done.errors, []);
  assert.equal(await exists(goneDir), false);
  assert.deepEqual(await readdir(keptDir), [MARKER, 'song.logicx']);
  assert.deepEqual(db.rows('uploads'), []);
  await rm(folder, { recursive: true });
});

test('Spam removes a folder with nothing else in it and takes none of its files; Not spam brings both back', async () => {
  const { env, db, folder, pass } = await setup();
  const scam = await makeRequest(env, { recipient: 'Royal Fox', video: 'yes' });
  const worked = await makeRequest(env, { recipient: 'Started on it', email: 'w@example.com' });
  await pass();
  const scamDir = path.join(folder, db.one('SELECT folder FROM requests WHERE id = ?', scam.id).folder);
  const workedDir = path.join(folder, db.one('SELECT folder FROM requests WHERE id = ?', worked.id).folder);
  await writeFile(path.join(workedDir, 'song.logicx'), 'his');
  await sendFile(env, scam.token, 'a.jpg', jpeg());

  for (const r of [scam, worked]) assert.equal((await admin(env, r.id, { action: 'spam' })).status, 303);
  const done = await pass();
  assert.deepEqual(done.errors, []);
  assert.deepEqual(done.pulled, []);
  assert.deepEqual(done.deleted, [`#${scam.id} its folder`]);
  assert.equal(await exists(scamDir), false);
  assert.deepEqual(await readdir(workedDir), [MARKER, 'song.logicx']);
  assert.equal(db.one('SELECT state FROM uploads').state, 'ready');

  await admin(env, scam.id, { action: 'not-spam' });
  const back = await pass();
  assert.deepEqual(back.errors, []);
  assert.equal(back.pulled.length, 1);
  assert.deepEqual(await readdir(path.join(scamDir, MEDIA_FOLDER)), [MANIFEST, 'a.jpg']);
  await rm(folder, { recursive: true });
});

test('a wrong key stops the pass before it touches anything', async () => {
  const { folder } = await setup();
  const env = await commissionEnv({ COMMISSION_SYNC_KEY: '0'.repeat(64) });
  const fetch = (url, init) => worker.fetch(new Request(url, init), env);
  await assert.rejects(syncPass({ site: SITE, folder, token: TOKEN, fetch }), { status: 401 });
  assert.deepEqual(await readdir(folder), []);
  await rm(folder, { recursive: true });
});
