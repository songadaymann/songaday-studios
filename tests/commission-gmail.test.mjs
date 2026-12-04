// One conversation per song (every email after the first replies to it), and Deliver's emails
// from Jonathan's own Gmail once it's connected (commission-gmail.mjs).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runCommissionDaily } from '../commission.mjs';
import { flushOutbox } from '../commission-email.mjs';
import { encodeHeader, mimeMessage } from '../commission-gmail.mjs';
import { LOCAL, call, commissionEnv, deliver, fakeD1, fakeEmail, fakeFetch, makeRequest, migration } from './fake-cloudflare.mjs';

const GMAIL = { GMAIL_CLIENT_ID: 'client-id', GMAIL_CLIENT_SECRET: 'client-secret', GMAIL_REFRESH_TOKEN: 'refresh-token', GMAIL_FROM: 'jonathan@example.com' };
const SUBJECT = 'Your song for Siobhan, my sister';

// Google, as the Worker sees it: the token endpoint and messages.send.
function fakeGoogle({ token = () => ({ access_token: 'access-1', expires_in: 3599, token_type: 'Bearer' }) } = {}) {
  let sent = 0;
  return fakeFetch([
    ['https://oauth2.googleapis.com/token', token],
    ['https://gmail.googleapis.com/gmail/v1/users/me/messages/send', () => ({ id: `g${++sent}`, threadId: 'thread-1', labelIds: ['SENT'] })]
  ]);
}
async function withFetch(stub, work) {
  const real = globalThis.fetch;
  globalThis.fetch = stub.fetch;
  try {
    return await work();
  } finally {
    globalThis.fetch = real;
  }
}
// Deliver's email goes after the response (later(), with no ctx in tests), so a test keeps Google
// faked until the end, and gives the send a moment.
function useGoogle(t, options) {
  const google = fakeGoogle(options);
  const real = globalThis.fetch;
  globalThis.fetch = google.fetch;
  t.after(() => { globalThis.fetch = real; });
  return google;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
const sends = (google) => google.calls.filter((call) => call.url.includes('/messages/send'));
const mimeOf = (call) => Buffer.from(JSON.parse(call.body).raw, 'base64url').toString('utf8');
// A part's body, by type, decoded.
function part(mime, type) {
  const match = new RegExp(`Content-Type: ${type}; charset=UTF-8\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n([A-Za-z0-9+/=\\r\\n]+?)\\r\\n--`).exec(mime);
  return Buffer.from(match[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
}

test('every email about one song is one conversation: the first starts it, the rest reply to it', async () => {
  const env = await commissionEnv({ email: true });
  const { id } = await makeRequest(env);
  const [first] = env.COMMISSION_EMAIL.sent;
  assert.equal(first.subject, SUBJECT);
  assert.equal(first.headers, undefined, 'the first replies to nothing');
  assert.deepEqual(env.COMMISSIONS_DB.one('SELECT thread_subject, thread_message_id FROM requests WHERE id = ?', id),
    { thread_subject: SUBJECT, thread_message_id: '<msg-1@songaday.studio>' });

  await deliver(env, id);
  const delivered = env.COMMISSION_EMAIL.sent.at(-1);
  assert.match(delivered.text, /I finished your song/);
  assert.equal(delivered.subject, `Re: ${SUBJECT}`);
  assert.deepEqual(delivered.headers, { 'In-Reply-To': '<msg-1@songaday.studio>', References: '<msg-1@songaday.studio>' });
  assert.deepEqual(delivered.from, { email: 'songs@songaday.studio', name: 'Jonathan Mann' }, 'Gmail not connected: from songs@, as before');
  assert.equal(env.COMMISSIONS_DB.one('SELECT thread_message_id FROM requests WHERE id = ?', id).thread_message_id, '<msg-1@songaday.studio>', 'the first stays the first');
});

test('requests from before keep the conversation they started, as they got it', async () => {
  const threads = await readFile(new URL('../commission-migrations/0008_threads.sql', import.meta.url), 'utf8');
  const db = fakeD1(migration.replace(threads, ''));
  const request = (id) => db.exec(`INSERT INTO requests (id, token, share_token, kind, floor_cents, buyer_name, buyer_email, email_key, recipient, story, may_publish, requested_at)
    VALUES (?, ?, ?, 'personal', 20000, 'Dora', 'd@example.com', 'd@example.com', 'Minnie', 'A story', 1, '2026-10-28T00:00:00Z')`, id, `t${id}`, `s${id}`);
  const email = (requestId, kind, subject, messageId) => db.exec(`INSERT INTO outbox (request_id, kind, to_email, subject, text, html, created_at, sent_at, message_id)
    VALUES (?, ?, 'd@example.com', ?, 't', 'h', '2026-10-28T00:00:00Z', ?, ?)`, requestId, kind, subject, messageId ? '2026-10-28T00:00:01Z' : null, messageId);
  request(4);
  email(4, 'received', "Got it. You're #1 in line (request 4)", '<first@songaday.studio>');
  email(4, 'delivered', 'Your song is ready', '<second@songaday.studio>');
  request(5);
  email(5, 'received', "Got it. You're #2 in line", null);
  db.sqlite.exec(threads);
  assert.deepEqual(db.one('SELECT thread_subject, thread_message_id FROM requests WHERE id = 4'),
    { thread_subject: "Got it. You're #1 in line (request 4)", thread_message_id: '<first@songaday.studio>' });
  assert.deepEqual(db.one('SELECT thread_subject, thread_message_id FROM requests WHERE id = 5'),
    { thread_subject: null, thread_message_id: null }, 'nothing went out: the next email starts it');
});

test('with Gmail connected, Deliver’s email goes from his Gmail, as a reply in their conversation', async (t) => {
  const env = await commissionEnv({ email: true, ...GMAIL });
  const { id, token } = await makeRequest(env);
  const google = useGoogle(t);
  await deliver(env, id);
  await settle();

  const [refresh] = google.calls;
  assert.equal(refresh.url, 'https://oauth2.googleapis.com/token');
  assert.equal(refresh.form.get('grant_type'), 'refresh_token');
  assert.equal(refresh.form.get('refresh_token'), 'refresh-token');
  assert.equal(refresh.form.get('client_id'), 'client-id');
  const [send] = sends(google);
  assert.equal(send.headers.get('Authorization'), 'Bearer access-1');
  const mime = mimeOf(send);
  assert.match(mime, /^From: "Jonathan Mann" <jonathan@example\.com>\r$/m);
  assert.match(mime, /^To: pat@example\.com\r$/m);
  assert.match(mime, /^Subject: Re: Your song for Siobhan, my sister\r$/m);
  assert.match(mime, /^In-Reply-To: <msg-1@songaday\.studio>\r$/m);
  assert.match(mime, /^References: <msg-1@songaday\.studio>\r$/m);
  assert.doesNotMatch(mime, /^Reply-To:/m, 'replies come to him anyway');
  assert.match(part(mime, 'text/plain'), /I finished your song for Siobhan, my sister\. It's called "Siobhan at Forty"\./);
  assert.ok(part(mime, 'text/plain').includes(`https://songaday.studio/commission/s/${token}`));
  assert.match(part(mime, 'text/html'), />Listen to your song<\/a>/);

  assert.equal(env.COMMISSION_EMAIL.sent.length, 1, 'only their first email went through Cloudflare');
  const [row] = env.COMMISSIONS_DB.rows('outbox', "kind = 'delivered'");
  assert.ok(row.sent_at);
  assert.equal(row.message_id, 'gmail:g1');
  assert.equal(env.COMMISSIONS_DB.one('SELECT thread_message_id FROM requests WHERE id = ?', id).thread_message_id, '<msg-1@songaday.studio>');

  // Update goes the same way; the rest stay on songs@.
  await deliver(env, id, { title: 'Siobhan at Forty (louder)', file: null });
  await settle();
  assert.equal(sends(google).length, 2);
  assert.match(part(mimeOf(sends(google)[1]), 'text/plain'), /I made changes to "Siobhan at Forty \(louder\)"/);
  assert.equal(env.COMMISSION_EMAIL.sent.length, 1);
});

test('when Google won’t take the token, Deliver’s email waits without using its tries, and the rest still go', async () => {
  const env = await commissionEnv(GMAIL);
  const a = await makeRequest(env);
  await makeRequest(env, { email: 'other@example.com' });
  await deliver(env, a.id);
  env.COMMISSION_EMAIL = fakeEmail();
  const signedOut = fakeGoogle({ token: () => Response.json({ error: 'invalid_grant' }, { status: 400 }) });
  const result = await withFetch(signedOut, () => flushOutbox(env));
  assert.equal(result.sent, 2, 'both received emails went through Cloudflare');
  assert.equal(signedOut.calls.length, 1, 'asked Google once, not once per email');
  const [waiting] = env.COMMISSIONS_DB.rows('outbox', "kind = 'delivered'");
  assert.equal(waiting.sent_at, null);
  assert.equal(waiting.failed_at, null);
  assert.equal(waiting.attempts, 0);
  assert.equal(waiting.last_error, 'E_GMAIL_SIGN_IN');

  const page = await (await call(env, `/commission/admin/${a.id}`, {}, null, LOCAL)).text();
  assert.match(page, /<strong>waiting<\/strong> \(Gmail needs connecting again: run node connect-gmail\.mjs\)/);
  await withFetch(signedOut, () => runCommissionDaily(env, new Date(Date.now() + 60_000)));
  const [summary] = env.COMMISSIONS_DB.rows('outbox', "kind = 'summary'");
  assert.match(summary.text, /Gmail needs connecting again \(node connect-gmail\.mjs\): 1 email waiting/);

  // Connected again: it goes, as the reply it always was.
  const google = fakeGoogle();
  await withFetch(google, () => flushOutbox(env));
  assert.ok(env.COMMISSIONS_DB.one("SELECT sent_at FROM outbox WHERE kind = 'delivered'").sent_at);
  assert.match(mimeOf(sends(google)[0]), /^In-Reply-To: <msg-1@songaday\.studio>\r$/m);
});

test('Deliver says where its email goes from, and under what subject', async () => {
  const plain = await commissionEnv();
  const { id } = await makeRequest(plain);
  const before = await (await call(plain, `/commission/admin/${id}`, {}, null, LOCAL)).text();
  assert.match(before, /Subject: “Your song for Siobhan, my sister”, from songs@songaday\.studio\./);

  const env = await commissionEnv({ email: true, ...GMAIL });
  const sent = await makeRequest(env);
  const after = await (await call(env, `/commission/admin/${sent.id}`, {}, null, LOCAL)).text();
  assert.match(after, /Subject: “Re: Your song for Siobhan, my sister”, from your Gmail, in the conversation their first email started\./);
});

test('headers: anything beyond ASCII is encoded, in short words, and nothing can add a header', () => {
  const subject = 'Re: Your song for Zoë, Siobhán and Saoirse, the best sisters in the whole wide world';
  const encoded = encodeHeader(subject);
  const words = encoded.split('\r\n ');
  assert.ok(words.length > 1);
  for (const word of words) assert.ok(word.length <= 75, word);
  assert.equal(words.map((word) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(word)[1], 'base64').toString('utf8')).join(''), subject);
  assert.equal(encodeHeader('Re: Plain'), 'Re: Plain');

  const mime = mimeMessage({ from: 'j@example.com', fromName: 'Jonathan Mann', to: 'pat@example.com\r\nBcc: someone@example.com', subject: 'Hi\nBcc: x@example.com', text: 'Zoë', html: '<p>Zoë</p>', inReplyTo: '<a@b>\r\nX: y', boundary: 'B' });
  assert.doesNotMatch(mime, /^(Bcc|X):/m);
  assert.match(mime, /^To: pat@example\.com Bcc: someone@example\.com\r$/m, 'one line: the address is just wrong, not a header');
  assert.equal(part(mime, 'text/plain'), 'Zoë');
});
