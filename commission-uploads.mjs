// Photos and videos for a music video. A buyer who ticked "video" sends them from their song page
// (commission-page.js), each file in UPLOAD_PART_BYTES pieces that R2 puts back together, since a
// request to the site can't be over 100 MB. They wait in the private bucket only until Jonathan's
// Mac checks in (commission-sync.mjs, every 5 minutes while it's on): it downloads them into that
// song's Dropbox folder, and they're deleted here. The Mac deletes its copies UPLOAD_KEEP_DAYS
// after the later of the due date and the video going out.
//
// The buyer's side is under their page's private link, /commission/s/<token>/uploads. The Mac's
// side is /commission/sync, outside the admin (Cloudflare Access would stop a script), and only
// answers a bearer token whose SHA-256 is the secret COMMISSION_SYNC_KEY. It hands the Mac the
// "for" line, dates and file names, never emails or what buyers wrote.
import { serveMedia } from './media.mjs';
import {
  UPLOAD_FILE_MAX_BYTES, UPLOAD_KEEP_DAYS, UPLOAD_MAX_BYTES, UPLOAD_MAX_FILES, UPLOAD_PART_BYTES, UPLOAD_STALE_DAYS
} from './commission-config.mjs';
import { cleanLine, randomHex, sniffMedia, uploadName, visitorKey } from './commission-core.mjs';

export const UPLOAD_PATH = /^\/commission\/s\/([0-9a-f]{32})\/uploads(?:\/(\d{1,12})(?:\/(\d{1,5}|complete|abort))?)?\/?$/;
export const SYNC_PATH = /^\/commission\/sync(?:\/(uploads|requests)\/(\d{1,12})(?:\/(pulled|cleared|folder))?)?\/?$/;

// Files that count toward a song's limits, and that the buyer sees as received (all but the
// one still being sent).
const KEPT = "state IN ('uploading', 'ready', 'pulled')";

// Whether the buyer can send photos and videos now: they asked for a video, it hasn't gone out,
// and the request is in line or delivered (not held, cancelled or deleted).
export const uploadsOpen = (r) => Boolean(r?.wants_video) && !r.deleted_at && !r.video_url
  && ['requested', 'writing', 'delivered'].includes(r.status);

// What the buyer has sent that arrived: [{ id, name, size, type }].
export async function receivedUploads(db, requestId) {
  const { results } = await db.prepare(`SELECT id, name, size, type FROM uploads WHERE request_id = ?
    AND state IN ('ready', 'pulled') ORDER BY id`).bind(requestId).all();
  return results;
}

// Everything about a song's files, for the admin.
export async function allUploads(db, requestId) {
  const { results } = await db.prepare('SELECT * FROM uploads WHERE request_id = ? ORDER BY id').bind(requestId).all();
  return results;
}

// When the Mac deletes its copies of a song's photos and videos, as an ISO time, or null while
// they're still needed. UPLOAD_KEEP_DAYS after the later of the deadline (the end of that day in
// New York) and the video going out; with no deadline, after the video goes out. A cancelled
// request's, after it was cancelled; a song that no longer wants a video (Video wanted
// unticked), after it was delivered. Never before then: the Mac only deletes once this has passed.
export function macDeleteAfter(r) {
  const after = (time) => time === null ? null : new Date(time + UPLOAD_KEEP_DAYS * 86_400_000).toISOString();
  if (r.status === 'cancelled') return r.cancelled_at ? after(Date.parse(r.cancelled_at)) : null;
  if (!r.wants_video) return r.delivered_at ? after(Date.parse(r.delivered_at)) : null;
  if (!r.video_at) return null;
  // -05:00 is New York's later offset, so this is never before the day ends there.
  const due = r.deadline ? Date.parse(`${r.deadline}T23:59:59-05:00`) : 0;
  return after(Math.max(due, Date.parse(r.video_at)));
}

export const lastCheckin = (db) => db.prepare('SELECT at FROM sync_checkin WHERE id = 1').first('at');

// "3.4 MB", "1.2 GB", "820 KB".
export function fileSize(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer'
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
const problem = (error, status) => json({ error }, status);
const notAllowed = (allow) => new Response(null, { status: 405, headers: { Allow: allow, 'Cache-Control': 'no-store' } });

// A small JSON body, or null. It must say its length, so a chunked body can't run past max.
async function readJson(request, max) {
  const length = request.headers.get('Content-Length');
  if (length === null || !/^\d+$/.test(length) || Number(length) > max) return null;
  try {
    return JSON.parse(await request.text());
  } catch {
    return null;
  }
}

const limited = async (env, key) => Boolean(env.UPLOAD_LIMIT) && !(await env.UPLOAD_LIMIT.limit({ key })).success;
const partsOf = (size) => Math.ceil(size / UPLOAD_PART_BYTES);
const loadUpload = (db, requestId, id) => db.prepare('SELECT * FROM uploads WHERE id = ? AND request_id = ?').bind(id, requestId).first();

const AGAIN = 'That didn’t come through. Try again.';
const KINDS = 'Photos can be JPEG, PNG, HEIC, WebP or GIF, and videos MP4, MOV, WebM or 3GP.';

// ---- The buyer's side -----------------------------------------------------------------------

// /commission/s/<token>/uploads[/<id>[/<piece>|complete|abort]] for the request r, found by its
// token. Answers JSON for the page's script.
export async function handleUploads(request, env, r, id, action) {
  const method = request.method;
  const db = env.COMMISSIONS_DB;
  if (!id) {
    if (method === 'GET' || method === 'HEAD') return json({ open: uploadsOpen(r), uploads: await receivedUploads(db, r.id) });
    if (method !== 'POST') return notAllowed('GET, HEAD, POST');
  } else if (/^\d+$/.test(action ?? '')) {
    if (method !== 'PUT') return notAllowed('PUT');
  } else if (action === 'complete' || action === 'abort') {
    if (method !== 'POST') return notAllowed('POST');
  } else {
    return notAllowed('');
  }
  if (action === 'abort') return abortUpload(env, r, Number(id));
  if (!uploadsOpen(r)) return problem(r.video_url ? 'Your video’s done, so I don’t need anything more for it.' : 'This page isn’t taking photos or videos now.', 409);
  if (!env.COMMISSION_FILES) return problem('Sending files isn’t working right now. Try again later.', 503);
  if (!id) return startUpload(request, env, r);
  if (action === 'complete') return completeUpload(request, env, r, Number(id));
  return uploadPiece(request, env, r, Number(id), Number(action));
}

// { name, size } → { id, partSize, parts }, or why not.
async function startUpload(request, env, r) {
  const body = await readJson(request, 4096);
  const size = body?.size;
  if (!Number.isSafeInteger(size) || size < 1 || typeof body?.name !== 'string') return problem(AGAIN, 400);
  const name = uploadName(body.name);
  if (size > UPLOAD_FILE_MAX_BYTES) return problem(`That’s too big: each file can be up to ${UPLOAD_FILE_MAX_BYTES / 1024 ** 3} GB.`, 413);
  if (await limited(env, `start:${r.token}`)) return problem('That’s a lot at once. Wait a minute, then try again.', 429);

  const db = env.COMMISSIONS_DB;
  const key = `uploads/${r.id}/${randomHex(16)}`;
  const upload = await env.COMMISSION_FILES.createMultipartUpload(key);
  // One statement, so three files started at once can't all slip under the limits.
  const added = await db.prepare(`INSERT INTO uploads (request_id, r2_key, upload_id, name, size, created_at)
    SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM uploads WHERE request_id = ? AND ${KEPT}) < ?
      AND (SELECT COALESCE(SUM(size), 0) FROM uploads WHERE request_id = ? AND ${KEPT}) + ? <= ?`)
    .bind(r.id, key, upload.uploadId, name, size, new Date().toISOString(), r.id, UPLOAD_MAX_FILES, r.id, size, UPLOAD_MAX_BYTES).run();
  if (!added.meta.changes) {
    await upload.abort().catch(() => {});
    const count = await db.prepare(`SELECT COUNT(*) AS count FROM uploads WHERE request_id = ? AND ${KEPT}`).bind(r.id).first('count');
    return problem(count >= UPLOAD_MAX_FILES
      ? `That’s as many files as I can take here (${UPLOAD_MAX_FILES}). If there’s more you want me to have, reply to one of my emails.`
      : `That’s more than I can take here (${UPLOAD_MAX_BYTES / 1024 ** 3} GB in all). If there’s more you want me to have, reply to one of my emails.`, 413);
  }
  return json({ id: added.meta.last_row_id, partSize: UPLOAD_PART_BYTES, parts: partsOf(size) }, 201);
}

// PUT one piece, exactly its size: every piece is partSize but the last. → { partNumber, etag }
async function uploadPiece(request, env, r, id, number) {
  const row = await loadUpload(env.COMMISSIONS_DB, r.id, id);
  if (!row || row.state !== 'uploading') return problem('That file isn’t being sent any more. Try it again.', 404);
  const parts = partsOf(row.size);
  if (number < 1 || number > parts) return problem(AGAIN, 400);
  const expected = number < parts ? UPLOAD_PART_BYTES : row.size - (parts - 1) * UPLOAD_PART_BYTES;
  if (request.headers.get('Content-Length') !== String(expected) || !request.body) return problem(AGAIN, 400);
  if (await limited(env, `piece:${r.token}`)) return problem('That’s a lot at once. Wait a minute, then try again.', 429);
  try {
    const piece = await env.COMMISSION_FILES.resumeMultipartUpload(row.r2_key, row.upload_id).uploadPart(number, request.body);
    return json({ partNumber: piece.partNumber, etag: piece.etag });
  } catch (error) {
    console.log('commission upload piece', error?.name);
    return problem(AGAIN, 502);
  }
}

// { parts: [{ partNumber, etag }] } → the received list, once the file is whole and checked to be
// a photo or video. Anything else is deleted.
async function completeUpload(request, env, r, id) {
  const db = env.COMMISSIONS_DB;
  const files = env.COMMISSION_FILES;
  const row = await loadUpload(db, r.id, id);
  if (!row) return problem('That file isn’t being sent any more. Try it again.', 404);
  if (row.state === 'ready' || row.state === 'pulled') return json({ uploads: await receivedUploads(db, r.id) });
  if (row.state !== 'uploading') return problem(`That isn’t a photo or video I can use. ${KINDS}`, 415);
  const body = await readJson(request, 64 * 1024);
  const count = partsOf(row.size);
  const parts = Array.isArray(body?.parts) ? body.parts : [];
  const whole = parts.length === count && parts.every((part, index) => part?.partNumber === index + 1
    && typeof part.etag === 'string' && part.etag.length <= 200);
  if (!whole) return problem(AGAIN, 400);

  let object;
  try {
    object = await files.resumeMultipartUpload(row.r2_key, row.upload_id)
      .complete(parts.map((part) => ({ partNumber: part.partNumber, etag: part.etag })));
  } catch (error) {
    // A second try after an answer that got lost on the way: the file is already whole.
    object = await files.head(row.r2_key);
    if (!object) {
      console.log('commission upload complete', error?.name);
      return problem('That didn’t go through. Try it again.', 502);
    }
  }
  const start = await files.get(row.r2_key, { range: { offset: 0, length: 64 } });
  const found = start ? sniffMedia(new Uint8Array(await start.arrayBuffer())) : null;
  const at = new Date().toISOString();
  if (!found || object.size !== row.size) {
    await files.delete(row.r2_key);
    await db.prepare("UPDATE uploads SET state = 'refused', upload_id = NULL, uploaded_at = ? WHERE id = ? AND state = 'uploading'")
      .bind(at, row.id).run();
    return problem(`That isn’t a photo or video I can use. ${KINDS}`, 415);
  }
  await db.prepare(`UPDATE uploads SET state = 'ready', upload_id = NULL, name = ?, size = ?, type = ?, uploaded_at = ?
    WHERE id = ? AND state = 'uploading'`).bind(uploadName(row.name, found), object.size, found.type, at, row.id).run();
  return json({ uploads: await receivedUploads(db, r.id) });
}

// The page gave up on a file (a piece failed three times, or they left): its pieces go.
async function abortUpload(env, r, id) {
  const db = env.COMMISSIONS_DB;
  const row = await loadUpload(db, r.id, id);
  if (row?.state === 'uploading') {
    await env.COMMISSION_FILES?.resumeMultipartUpload(row.r2_key, row.upload_id).abort().catch(() => {});
    await db.prepare("DELETE FROM uploads WHERE id = ? AND state = 'uploading'").bind(row.id).run();
  }
  return json({ uploads: await receivedUploads(db, r.id) });
}

// ---- Cleanup (the daily run's forget(), and Delete for good) ----------------------------------

// Delete for good, and a cancelled request removed after CANCELLED_KEEP_DAYS: the stored copies
// go now, and the rows of files on the Mac stay, as 'erase', until it has deleted its copies too.
// Returns the statements for the request's own batch, once the stored copies are gone.
export async function eraseUploads(env, requestId) {
  const db = env.COMMISSIONS_DB;
  const { results } = await db.prepare("SELECT id, r2_key, upload_id, state FROM uploads WHERE request_id = ? AND state != 'erase'")
    .bind(requestId).all();
  await dropStored(env, results);
  return [
    // Never on the Mac: nothing to wait for.
    db.prepare("DELETE FROM uploads WHERE request_id = ? AND (state IN ('uploading', 'refused') OR (state = 'ready' AND pulled_at IS NULL))").bind(requestId),
    db.prepare("UPDATE uploads SET state = 'erase', name = '' WHERE request_id = ? AND state = 'pulled' AND cleared_at IS NULL").bind(requestId),
    db.prepare('DELETE FROM uploads WHERE request_id = ? AND cleared_at IS NOT NULL').bind(requestId)
  ];
}

// The stored copies of these rows: finished files deleted, unfinished ones aborted.
async function dropStored(env, rows) {
  const files = env.COMMISSION_FILES;
  if (!files || !rows.length) return;
  await Promise.all(rows.filter((row) => row.state === 'uploading' && row.upload_id)
    .map((row) => files.resumeMultipartUpload(row.r2_key, row.upload_id).abort().catch(() => {})));
  await files.delete(rows.map((row) => row.r2_key));
}

// Files given up on mid-send, after UPLOAD_STALE_DAYS; files of a cancelled request that the Mac
// never took, UPLOAD_KEEP_DAYS after it was cancelled; the record of a refused file after as long;
// and the record of a file once it's been off the Mac for `keepDays` (file names can be personal).
// Returns how many rows it removed.
export async function forgetUploads(env, now, keepDays, limit = 100) {
  const db = env.COMMISSIONS_DB;
  const daysAgo = (days) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const { results: stale } = await db.prepare(`SELECT id, r2_key, upload_id, state FROM uploads u
    WHERE (state = 'uploading' AND created_at < ?)
      OR (state = 'ready' AND EXISTS (SELECT 1 FROM requests WHERE id = u.request_id AND status = 'cancelled' AND cancelled_at < ?))
      OR (state = 'refused' AND created_at < ?)
      OR (state = 'pulled' AND cleared_at < ?)
    LIMIT ?`).bind(daysAgo(UPLOAD_STALE_DAYS), daysAgo(UPLOAD_KEEP_DAYS), daysAgo(UPLOAD_KEEP_DAYS), daysAgo(keepDays), limit).all();
  await dropStored(env, stale.filter((row) => row.state === 'uploading' || row.state === 'ready'));
  if (stale.length) await db.batch(stale.map((row) => db.prepare('DELETE FROM uploads WHERE id = ? AND state = ?').bind(row.id, row.state)));
  return stale.length;
}

// ---- The Mac's side -------------------------------------------------------------------------

const utf8 = (text) => new TextEncoder().encode(text);
const hexBytes = (hex) => Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));

// Whether the request carries the token whose SHA-256 is COMMISSION_SYNC_KEY. The two digests
// are compared through HMAC under a throwaway key, so the comparison takes the same time
// wherever they differ (crypto.subtle.verify compares in constant time).
async function syncAllowed(request, env) {
  const stored = String(env.COMMISSION_SYNC_KEY ?? '').trim().toLowerCase();
  const presented = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!presented || !/^[0-9a-f]{64}$/.test(stored)) return false;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(presented)));
  const key = await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const expected = await crypto.subtle.sign('HMAC', key, hexBytes(stored));
  return crypto.subtle.verify('HMAC', key, expected, digest);
}

// /commission/sync and below, for the Mac (commission-sync.mjs). Every answer is JSON but the
// file downloads, and none is ever cached.
export async function handleSync(request, env, url, kind, id, action) {
  const method = request.method;
  const read = method === 'GET' || method === 'HEAD';
  if (kind === 'requests' ? action !== 'folder' : action === 'folder') return problem('Not here.', 404);
  const allow = action ? 'POST' : 'GET, HEAD';
  if (!allow.split(', ').includes(method)) return notAllowed(allow);
  if (!/^[0-9a-f]{64}$/i.test(String(env.COMMISSION_SYNC_KEY ?? '').trim()) || !env.COMMISSIONS_DB) {
    return problem('The Mac’s sync isn’t set up here.', 503);
  }
  if (await limited(env, `sync:${visitorKey(request.headers.get('CF-Connecting-IP'))}`)) return problem('Too many at once.', 429);
  if (!await syncAllowed(request, env)) return problem('That key isn’t the one set up here.', 401);

  const db = env.COMMISSIONS_DB;
  if (!kind) return syncList(env, new Date());
  if (kind === 'requests') {
    const body = await readJson(request, 4096);
    const folder = typeof body?.folder === 'string' ? cleanLine(body.folder).slice(0, 500) : '';
    if (!folder) return problem('No folder.', 400);
    const saved = await db.prepare('UPDATE requests SET folder = ? WHERE id = ? AND deleted_at IS NULL').bind(folder, Number(id)).run();
    return saved.meta.changes ? json({ ok: true }) : problem('No such request.', 404);
  }
  const row = await db.prepare('SELECT * FROM uploads WHERE id = ?').bind(Number(id)).first();
  if (!row) return problem('No such file.', 404);
  if (read) {
    if (row.state !== 'ready' || !env.COMMISSION_FILES) return problem('That file isn’t waiting here.', 404);
    const file = await serveMedia(request, env.COMMISSION_FILES, row.r2_key, {
      cacheControl: 'private, no-store',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' }
    });
    return file ?? problem('That file isn’t waiting here.', 404);
  }
  const at = new Date().toISOString();
  if (action === 'pulled') {
    // The Mac has it whole: the stored copy goes. A file deleted for good mid-download stays 'erase'.
    await env.COMMISSION_FILES?.delete(row.r2_key);
    await db.prepare("UPDATE uploads SET state = CASE state WHEN 'ready' THEN 'pulled' ELSE state END, pulled_at = COALESCE(pulled_at, ?) WHERE id = ?")
      .bind(at, row.id).run();
    return json({ ok: true });
  }
  // cleared: the Mac's copy is deleted too.
  if (row.state === 'erase') await db.prepare("DELETE FROM uploads WHERE id = ? AND state = 'erase'").bind(row.id).run();
  else await db.prepare('UPDATE uploads SET cleared_at = COALESCE(cleared_at, ?) WHERE id = ?').bind(at, row.id).run();
  return json({ ok: true });
}

// What the Mac needs to make folders and fetch and delete files: the personal requests from
// COMMISSION_FOLDERS_FROM on, any request that has files or a folder already, and every file it
// hasn't finished with. Records the check-in.
async function syncList(env, now) {
  const db = env.COMMISSIONS_DB;
  // A date or an ISO time, compared as text with requested_at (ISO, UTC). Unset: none.
  const from = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/.test(env.COMMISSION_FOLDERS_FROM ?? '') ? env.COMMISSION_FOLDERS_FROM : '9999';
  const [{ results: requests }, { results: uploads }] = await db.batch([
    // Not spam: the Mac makes no folder for it, takes none of its files, and removes a folder it
    // made for it that holds nothing else.
    db.prepare(`SELECT id, recipient, requested_at, status, deadline, delivered_at, cancelled_at, wants_video, video_at, folder
      FROM requests r WHERE status != 'held' AND deleted_at IS NULL AND spam_from IS NULL
        AND ((kind = 'personal' AND requested_at >= ?) OR folder IS NOT NULL OR EXISTS (SELECT 1 FROM uploads WHERE request_id = r.id))
      ORDER BY id`).bind(from),
    db.prepare(`SELECT id, request_id, name, size, type, state, pulled_at FROM uploads u
      WHERE state IN ('ready', 'pulled', 'erase') AND cleared_at IS NULL
        AND NOT (state = 'ready' AND EXISTS (SELECT 1 FROM requests WHERE id = u.request_id AND spam_from IS NOT NULL)) ORDER BY id`),
    db.prepare('INSERT INTO sync_checkin (id, at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET at = excluded.at').bind(now.toISOString())
  ]);
  return json({ now: now.toISOString(), requests: requests.map((r) => ({ ...r, delete_after: macDeleteAfter(r) })), uploads });
}
