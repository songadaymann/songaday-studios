// Jonathan's Mac's side of the photos and videos buyers send for their music videos
// (commission-uploads.mjs). The site can't reach into the Mac, so the Mac checks in: a
// LaunchAgent runs one pass every 5 minutes while it's on. Each pass
//
//   1. asks songaday.studio what there is (GET /commission/sync, with the key in the Keychain);
//   2. makes a folder for each new personal commission in the Personal folder it was set up
//      with: Personal_2027/January_2027/<who it's for>, by the month the request came in (New
//      York time). A hidden .songaday-request file in it says which request it is, so the folder
//      can be renamed, or moved to another month, and still be found;
//   3. downloads each photo and video that's waiting into that folder's "Photos and videos",
//      checks its size, and has the site delete its copy;
//   4. deletes the files it downloaded once the site says they're done with (10 days after the
//      later of the due date and the video going out: macDeleteAfter), only the files it put
//      there, and only if they haven't changed since. A changed file is left alone.
//
//   node commission-sync.mjs setup --folder "<the Personal folder>"
//       Once: a new key in the Keychain, its SHA-256 on the Worker (wrangler), the LaunchAgent,
//       and a first pass. Run it again to move to another folder or after moving Node.
//   node commission-sync.mjs status      The LaunchAgent, what's waiting, and the log's end.
//   node commission-sync.mjs run --folder "<…>"   One pass, what the LaunchAgent runs.
//   node commission-sync.mjs uninstall   Stops it and removes its key from the Keychain.
//
// --site http://localhost:8787 points any of them at wrangler dev: setup then prints the
// secret's value for .dev.vars instead of storing it on the Worker, and installs no LaunchAgent.
// The folder's path is never written into this repository: setup puts it in the LaunchAgent
// only. No dependencies, so setup copies this file next to its lock and the LaunchAgent runs the
// copy, whatever branch the repository is on.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

export const LABEL = 'net.jonathanmann.songaday-commission-sync';
export const MARKER = '.songaday-request';
export const MEDIA_FOLDER = 'Photos and videos';
export const MANIFEST = '.songaday-uploads.json';
const KEYCHAIN_SERVICE = 'songaday-commission-sync';
const DEFAULT_SITE = 'https://songaday.studio';
const NAME_MAX = 60;
const NOTE = 'Made by commission-sync.mjs (songaday-studios). Leave it here: it ties this folder to its song request.';

const home = (...parts) => path.join(homedir(), ...parts);
const SUPPORT = home('Library', 'Application Support', 'SongADayCommissions');
const LOGS = home('Library', 'Logs', 'SongADayCommissions');
const PLIST = home('Library', 'LaunchAgents', `${LABEL}.plist`);

// ---- Folders --------------------------------------------------------------------------------

const MONTH = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'long' });

// "Personal_2027/January_2027" for the month a request came in, in New York.
export function monthFolder(time) {
  const parts = Object.fromEntries(MONTH.formatToParts(new Date(time)).map((part) => [part.type, part.value]));
  return path.join(`Personal_${parts.year}`, `${parts.month}_${parts.year}`);
}

// The "for" line as a folder name: one line, nothing Finder or Dropbox refuse, at most NAME_MAX
// characters (cut at a space when there's one in the second half).
export function folderName(r) {
  const clean = String(r.recipient ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '');
  const chars = [...clean];
  if (!chars.length) return `Request ${r.id}`;
  if (chars.length <= NAME_MAX) return clean;
  const short = chars.slice(0, NAME_MAX).join('');
  const space = short.lastIndexOf(' ');
  return (space > NAME_MAX / 2 ? short.slice(0, space) : short).replace(/[.\s]+$/, '');
}

// A file name from the site, made safe again here: no folders in it, not hidden.
const safeName = (name) => String(name ?? '').replace(/[\u0000-\u001f/\\:]/g, '-').replace(/^[.\s]+/, '').trim().slice(0, 200) || 'file';

const subfolders = async (dir, pattern) => (await readdir(dir, { withFileTypes: true }).catch(() => []))
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && (!pattern || pattern.test(entry.name)))
  .map((entry) => path.join(dir, entry.name));

async function readMarker(dir, host) {
  try {
    const marker = JSON.parse(await readFile(path.join(dir, MARKER), 'utf8'));
    return Number.isSafeInteger(marker.request) && marker.site === host ? marker.request : null;
  } catch {
    return null;
  }
}

// Request id → its folder, from the markers in Personal_*/<month>/<song>.
export async function findFolders(root, host) {
  const found = new Map();
  for (const year of await subfolders(root, /^Personal_/)) {
    for (const month of await subfolders(year)) {
      for (const song of await subfolders(month)) {
        const id = await readMarker(song, host);
        if (id !== null && !found.has(id)) found.set(id, song);
      }
    }
  }
  return found;
}

export const writeMarker = (dir, id, host) =>
  writeFile(path.join(dir, MARKER), `${JSON.stringify({ request: id, site: host, note: NOTE }, null, 2)}\n`);

// A new folder for the request, "<name> 2" (and on) when the name is taken that month.
async function makeFolder(root, r, host) {
  const month = path.join(root, monthFolder(r.requested_at));
  await mkdir(month, { recursive: true });
  const base = folderName(r);
  for (let n = 1; ; n++) {
    const dir = path.join(month, n === 1 ? base : `${base} ${n}`);
    try {
      await mkdir(dir);
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    await writeMarker(dir, r.id, host);
    return dir;
  }
}

// What this script downloaded into a song's folder: upload id → { name, size, mtimeMs }.
const manifestPath = (dir) => path.join(dir, MEDIA_FOLDER, MANIFEST);
async function readManifest(dir) {
  try {
    return JSON.parse(await readFile(manifestPath(dir), 'utf8')).files ?? {};
  } catch {
    return {};
  }
}
async function writeManifest(dir, files) {
  const file = manifestPath(dir);
  if (!Object.keys(files).length) return rm(file, { force: true });
  await writeFile(`${file}.tmp`, `${JSON.stringify({ note: NOTE, files }, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
}

// "IMG_1.jpg", or "IMG_1 2.jpg" when that's taken.
async function freeName(dir, name) {
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${stem} ${n}${ext}`;
    if (!await stat(path.join(dir, candidate)).catch(() => null)) return candidate;
  }
}

// Removes a folder left with nothing in it but these (Finder's .DS_Store, our own files).
async function removeIfEmpty(dir, ours = []) {
  const entries = await readdir(dir).catch(() => null);
  if (!entries || entries.some((name) => name !== '.DS_Store' && !ours.includes(name))) return false;
  await Promise.all(entries.map((name) => rm(path.join(dir, name), { force: true })));
  await rmdir(dir).catch(() => {});
  return true;
}

// ---- The site -------------------------------------------------------------------------------

export class SyncError extends Error {
  constructor(status, message) {
    super(message || `the site answered ${status}`);
    this.status = status;
  }
}

function client({ site, token, fetch: fetcher = globalThis.fetch }) {
  const raw = (where, init = {}) => fetcher(new URL(where, site), { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
  const json = async (where, init) => {
    const response = await raw(where, init);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new SyncError(response.status, body.error);
    return body;
  };
  const post = (where, body = {}) => json(where, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  return { raw, json, post };
}

// Downloads one file into the song's folder, picking up a partial download where it stopped.
// Returns its manifest entry.
async function download(api, upload, dir) {
  const media = path.join(dir, MEDIA_FOLDER);
  await mkdir(media, { recursive: true });
  const part = path.join(media, `.download-${upload.id}.part`);
  let have = (await stat(part).catch(() => null))?.size ?? 0;
  if (have > upload.size) {
    await rm(part);
    have = 0;
  }
  if (have < upload.size) {
    const response = await api.raw(`/commission/sync/uploads/${upload.id}`, have ? { headers: { Range: `bytes=${have}-` } } : {});
    if (response.status !== 200 && response.status !== 206) {
      const body = await response.json().catch(() => ({}));
      throw new SyncError(response.status, body.error);
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(part, { flags: response.status === 206 ? 'a' : 'w' }));
  }
  const { size } = await stat(part);
  if (size !== upload.size) {
    if (size > upload.size) await rm(part, { force: true });
    throw new Error(`it came to ${size} bytes, not ${upload.size}`);
  }
  const name = await freeName(media, safeName(upload.name));
  await rename(part, path.join(media, name));
  const { mtimeMs } = await stat(path.join(media, name));
  return { name, size, mtimeMs };
}

// ---- One pass -------------------------------------------------------------------------------

// Everything above, once. Returns what it did: { made, linked, pulled, deleted, kept, cleared,
// errors }, each a list of short lines for the log.
export async function syncPass({ site = DEFAULT_SITE, folder, token, fetch, now = () => Date.now() }) {
  const api = client({ site, token, fetch });
  const host = new URL(site).host;
  const done = { made: [], linked: [], pulled: [], deleted: [], kept: [], cleared: [], errors: [] };
  const list = await api.json('/commission/sync');
  const requests = new Map(list.requests.map((r) => [r.id, r]));
  const folders = await findFolders(folder, host);
  const relative = (dir) => path.relative(folder, dir).split(path.sep).join('/');

  // Folders: one for every request in the list that isn't cancelled, and for any with files.
  const withFiles = new Set(list.uploads.filter((upload) => upload.state === 'ready').map((upload) => upload.request_id));
  for (const r of requests.values()) {
    try {
      let dir = folders.get(r.id);
      if (!dir && (r.status !== 'cancelled' || withFiles.has(r.id))) {
        dir = await makeFolder(folder, r, host);
        folders.set(r.id, dir);
        done.made.push(`#${r.id} ${relative(dir)}`);
      }
      if (dir && r.folder !== relative(dir)) {
        await api.post(`/commission/sync/requests/${r.id}/folder`, { folder: relative(dir) });
        if (r.folder) done.linked.push(`#${r.id} now ${relative(dir)}`);
      }
    } catch (error) {
      done.errors.push(`#${r.id} folder: ${error.message}`);
    }
  }

  // Downloads, one at a time.
  for (const upload of list.uploads.filter((file) => file.state === 'ready')) {
    const dir = folders.get(upload.request_id);
    if (!dir) continue;
    try {
      // Already here when the site didn't hear back last time: just tell it again.
      const manifest = await readManifest(dir);
      const entry = manifest[upload.id] ?? await download(api, upload, dir);
      manifest[upload.id] = entry;
      await writeManifest(dir, manifest);
      await api.post(`/commission/sync/uploads/${upload.id}/pulled`);
      done.pulled.push(`#${upload.request_id} ${entry.name} (${(entry.size / 1048576).toFixed(1)} MB)`);
    } catch (error) {
      if (error.status === 429) throw error;
      done.errors.push(`#${upload.request_id} file ${upload.id}: ${error.message}`);
    }
  }

  // Deletions: every file the site says is done with. Only what's in the manifest, and only
  // when it's the same size and age it was when it was downloaded.
  const due = list.uploads.filter((upload) => upload.state === 'erase' || (upload.state === 'pulled'
    && requests.get(upload.request_id)?.delete_after && Date.parse(requests.get(upload.request_id).delete_after) <= now()));
  const touched = new Set();
  for (const upload of due) {
    const dir = folders.get(upload.request_id);
    try {
      if (dir) {
        const manifest = await readManifest(dir);
        const entry = manifest[upload.id];
        if (entry) {
          const file = path.join(dir, MEDIA_FOLDER, entry.name);
          const current = await stat(file).catch(() => null);
          if (current && current.size === entry.size && Math.abs(current.mtimeMs - entry.mtimeMs) < 2000) {
            await rm(file);
            done.deleted.push(`#${upload.request_id} ${entry.name}`);
          } else if (current) {
            done.kept.push(`#${upload.request_id} ${entry.name} (changed since it was downloaded, so it's yours now)`);
          }
          delete manifest[upload.id];
          await writeManifest(dir, manifest);
          touched.add(upload.request_id);
        }
      }
      await api.post(`/commission/sync/uploads/${upload.id}/cleared`);
      done.cleared.push(`#${upload.request_id} file ${upload.id}`);
    } catch (error) {
      if (error.status === 429) throw error;
      done.errors.push(`#${upload.request_id} file ${upload.id}: ${error.message}`);
    }
  }
  // Tidying: an emptied Photos and videos folder goes. So does the folder of a request the site
  // no longer lists (deleted for good, or marked as spam) when nothing of Jonathan's is in it,
  // since its name is theirs. Not spam lists it again, and the next pass makes it again.
  for (const [id, dir] of folders) {
    if (requests.has(id) && !touched.has(id)) continue;
    if (Object.keys(await readManifest(dir)).length) continue;
    await removeIfEmpty(path.join(dir, MEDIA_FOLDER), [MANIFEST]);
    if (!requests.has(id) && await removeIfEmpty(dir, [MARKER])) done.deleted.push(`#${id} its folder`);
  }
  return done;
}

// ---- The Mac: Keychain, LaunchAgent, commands ------------------------------------------------

const run = promisify(execFile);
const keychainAccount = (site) => new URL(site).host;

async function readToken(site) {
  const { stdout } = await run('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', keychainAccount(site), '-w']);
  return stdout.trim();
}

// Through `security -i`'s standard input, so the key never shows in a list of processes.
function saveToken(site, token) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'inherit'] });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error('the Keychain didn’t take the key')));
    child.stdin.end(`add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${keychainAccount(site)} -w ${token}\n`);
  });
}

const xml = (text) => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const plist = (args) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(path.join(LOGS, 'sync.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(LOGS, 'sync.log'))}</string>
</dict>
</plist>
`;

const launchctl = (...args) => run('/bin/launchctl', args).catch((error) => error);
const domain = () => `gui/${process.getuid()}`;

function option(args, name) {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
}

const stamp = () => new Date().toLocaleString('sv-SE', { timeZone: 'America/New_York' });
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

// One pass at a time: launchd never overlaps its own runs, but a pass run by hand could.
async function withLock(work) {
  await mkdir(SUPPORT, { recursive: true });
  const lock = path.join(SUPPORT, 'sync.lock');
  let handle;
  try {
    handle = await open(lock, 'wx');
  } catch {
    const pid = Number(await readFile(lock, 'utf8').catch(() => ''));
    let alive = false;
    try {
      alive = pid > 0 && process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) return null;
    await rm(lock, { force: true });
    handle = await open(lock, 'wx');
  }
  await handle.writeFile(String(process.pid));
  await handle.close();
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

// The folder must be there and readable: a pass that couldn't see the folders it made would
// make them again. macOS can refuse a background job a folder it lets Terminal into.
async function checkFolder(folder) {
  if (!folder || !(await stat(folder).catch(() => null))?.isDirectory()) fail(`${stamp()} The folder isn’t there: ${folder ?? '(none given)'}`);
  try {
    await readdir(folder);
  } catch (error) {
    fail(`${stamp()} Can’t read the folder (${error.code ?? error.message}): ${folder}. If macOS is stopping it, give node Full Disk Access (System Settings, Privacy & Security).`);
  }
}

function report(done) {
  const lines = [
    ...done.made.map((line) => `made folder ${line}`), ...done.linked.map((line) => `folder ${line}`),
    ...done.pulled.map((line) => `downloaded ${line}`), ...done.deleted.map((line) => `deleted ${line}`),
    ...done.kept.map((line) => `left ${line}`), ...done.errors.map((line) => `problem: ${line}`)
  ];
  for (const line of lines) console.log(`${stamp()} ${line}`);
}

const syncProblem = (error) => error.status === 401 ? 'The site doesn’t know this key: run setup again.'
  : error.status === 503 ? 'The site’s sync isn’t set up (COMMISSION_SYNC_KEY).' : error.message;

async function runPass(site, folder) {
  await checkFolder(folder);
  let token;
  try {
    token = await readToken(site);
  } catch {
    fail(`${stamp()} No key in the Keychain for ${keychainAccount(site)}. Run: node commission-sync.mjs setup --folder "<the Personal folder>"`);
  }
  let done;
  try {
    done = await withLock(() => syncPass({ site, folder, token }));
  } catch (error) {
    // A Mac that's on with no network is the normal case: say nothing about it.
    if (error instanceof TypeError && /fetch failed/i.test(error.message)) return null;
    if (!(error instanceof SyncError)) fail(`${stamp()} ${error.message}`);
    fail(`${stamp()} ${syncProblem(error)}`);
  }
  if (done) report(done);
  return done;
}

async function setup(args) {
  const site = (option(args, 'site') ?? DEFAULT_SITE).replace(/\/+$/, '');
  const folder = option(args, 'folder') && path.resolve(option(args, 'folder'));
  if (!folder) fail('Usage: node commission-sync.mjs setup --folder "<the Personal folder>" [--site https://songaday.studio]');
  await checkFolder(folder);
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(site);
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  await saveToken(site, token);
  console.log(`Saved a new key in your Keychain (${KEYCHAIN_SERVICE}, ${keychainAccount(site)}).`);
  if (local) {
    // Never the LaunchAgent: that's the live site's. Passes against wrangler dev are run by hand.
    console.log(`For wrangler dev, put this line in .dev.vars and restart it:\nCOMMISSION_SYNC_KEY=${hash}`);
    console.log(`Then run a pass by hand: node commission-sync.mjs run --site ${site} --folder "${folder}"`);
    return;
  }
  // An earlier LaunchAgent would be using the key this replaces: it stops first.
  await launchctl('bootout', `${domain()}/${LABEL}`);
  // Only the key's SHA-256 goes to the Worker, through wrangler's standard input.
  const wrangler = spawn('npx', ['wrangler', 'secret', 'bulk'], { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: ['pipe', 'inherit', 'inherit'] });
  wrangler.stdin.end(JSON.stringify({ COMMISSION_SYNC_KEY: hash }));
  if (await new Promise((resolve) => wrangler.on('close', resolve)) !== 0) fail('wrangler couldn’t store the key. Run "npx wrangler login", then this again.');

  // The first pass, before the LaunchAgent: a new secret takes a few seconds to reach the Worker.
  console.log('First pass (waiting for the site to take the new key)…');
  let done = null;
  for (let attempt = 1; !done; attempt++) {
    try {
      done = await withLock(() => syncPass({ site, folder, token }));
      if (!done) fail('Another pass is running. Wait for it, then run setup again.');
    } catch (error) {
      if (!(error instanceof SyncError) || ![401, 503].includes(error.status) || attempt === 20) fail(`${stamp()} ${error instanceof SyncError ? syncProblem(error) : error.message}`);
      await new Promise((resolve) => { setTimeout(resolve, 3000); });
    }
  }
  report(done);
  console.log(`First pass: ${done.made.length} folders made, ${done.pulled.length} files downloaded.`);

  // The LaunchAgent runs a copy, so a branch without this file can't break it.
  await mkdir(SUPPORT, { recursive: true });
  await mkdir(LOGS, { recursive: true });
  const copy = path.join(SUPPORT, 'commission-sync.mjs');
  await copyFile(fileURLToPath(import.meta.url), copy);
  await mkdir(path.dirname(PLIST), { recursive: true });
  await writeFile(PLIST, plist([process.execPath, copy, 'run', '--folder', folder, '--site', site]));
  await launchctl('bootout', `${domain()}/${LABEL}`);
  const loaded = await launchctl('bootstrap', domain(), PLIST);
  if (loaded instanceof Error) fail(`launchctl couldn’t load ${PLIST}: ${loaded.stderr?.trim() || loaded.message}`);
  console.log(`It checks in every 5 minutes while this Mac is on. Its log: ${path.join(LOGS, 'sync.log')}`);
}

async function status(args) {
  const site = (option(args, 'site') ?? DEFAULT_SITE).replace(/\/+$/, '');
  const agent = await launchctl('print', `${domain()}/${LABEL}`);
  if (agent instanceof Error) console.log('The LaunchAgent isn’t loaded. Run setup.');
  else {
    const state = /\bstate = (.+)/.exec(agent.stdout)?.[1];
    const exit = /last exit code = (.+)/.exec(agent.stdout)?.[1];
    console.log(`LaunchAgent: loaded${state ? `, ${state}` : ''}${exit ? `, last exit ${exit}` : ''}.`);
  }
  try {
    const list = await client({ site, token: await readToken(site) }).json('/commission/sync');
    const count = (state) => list.uploads.filter((upload) => upload.state === state).length;
    console.log(`The site: ${count('ready')} waiting for this Mac, ${count('pulled')} on it, ${count('erase')} to delete from it. ${list.requests.length} song${list.requests.length === 1 ? '' : 's'} it keeps a folder for.`);
  } catch (error) {
    console.log(`The site: ${error instanceof SyncError ? error.message : `couldn’t reach it (${error.message})`}`);
  }
  const log = await readFile(path.join(LOGS, 'sync.log'), 'utf8').catch(() => '');
  console.log(log ? `\nThe log's end:\n${log.trimEnd().split('\n').slice(-12).join('\n')}` : '\nNothing in the log yet.');
}

async function uninstall(args) {
  const site = (option(args, 'site') ?? DEFAULT_SITE).replace(/\/+$/, '');
  await launchctl('bootout', `${domain()}/${LABEL}`);
  await rm(PLIST, { force: true });
  await rm(path.join(SUPPORT, 'commission-sync.mjs'), { force: true });
  await run('/usr/bin/security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', keychainAccount(site)]).catch(() => {});
  console.log('Stopped, and its key is out of the Keychain. Files and folders it made are where they were.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'setup') await setup(args);
  else if (command === 'status') await status(args);
  else if (command === 'uninstall') await uninstall(args);
  else if (command === 'run') {
    const site = (option(args, 'site') ?? DEFAULT_SITE).replace(/\/+$/, '');
    await runPass(site, option(args, 'folder'));
  } else fail('Usage: node commission-sync.mjs setup --folder "<the Personal folder>" | status | run --folder "<…>" | uninstall');
}
