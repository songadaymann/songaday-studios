// Sending as Jonathan, through his own Gmail (the Gmail API, send-only), for the emails he sends
// by pressing a button: Deliver's "your song is ready" and "I updated your song" (GMAIL_KINDS).
// They come from his address, out of Google's servers, and sit in his Sent mail; a buyer's
// reply lands in his inbox, in the same conversation. Everything automatic (got it, place in
// line, payment thanks, the reminder) stays on songs@songaday.studio through Cloudflare: the
// first email goes to whatever address a stranger types into the form, and that shouldn't come
// from his personal address.
//
// It needs four secrets, which connect-gmail.mjs sets after he signs in to Google once:
// GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET (his OAuth client), GMAIL_REFRESH_TOKEN (the one
// permission it asked for: send email as him; it can't read his mail) and GMAIL_FROM (the
// address he signed in as). Without them those emails go from songs@ like the rest. When Google
// stops honouring the token (he changed his Google password, or took the access away), they
// wait in the outbox and the admin says to connect again.

export const GMAIL_KINDS = new Set(['delivered', 'updated']);

export const gmailReady = (env) => Boolean(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET && env.GMAIL_REFRESH_TOKEN && env.GMAIL_FROM);

// Codes kept in outbox.last_error. These mean Gmail as a whole isn't working, so the run sends
// none of its emails and counts no tries against them: they wait until he connects it again.
export const GMAIL_DOWN = new Set(['E_GMAIL_SIGN_IN', 'E_GMAIL_NOT_ALLOWED', 'E_GMAIL_RATE_LIMIT']);

// `detail` is Google's own reason, for connect-gmail.mjs to show; the Worker keeps only the code.
const fail = (code, detail = null) => Object.assign(new Error(code), { code, detail });
const reason = async (response) => {
  const body = await response.json().catch(() => null);
  return String(body?.error?.message ?? body?.error_description ?? body?.error ?? '').slice(0, 500) || null;
};

// A short-lived access token from the refresh token. invalid_grant: the password changed, the
// access was removed, or the token went unused for six months.
export async function gmailAccessToken(env) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: env.GMAIL_CLIENT_ID,
      client_secret: env.GMAIL_CLIENT_SECRET,
      refresh_token: env.GMAIL_REFRESH_TOKEN,
      grant_type: 'refresh_token'
    })
  });
  if (response.status === 400 || response.status === 401) throw fail('E_GMAIL_SIGN_IN', await reason(response));
  if (!response.ok) throw fail(response.status === 429 ? 'E_GMAIL_RATE_LIMIT' : `E_GMAIL_${response.status}`, await reason(response));
  const { access_token: token } = await response.json();
  if (!token) throw fail('E_GMAIL_SIGN_IN');
  return token;
}

const utf8 = new TextEncoder();
const base64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};
const base64url = (text) => base64(utf8.encode(text)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// Nothing in a header may start a new one.
const oneLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();

// A header value with anything beyond ASCII as RFC 2047 encoded words, each under 76 characters.
export function encodeHeader(value) {
  const text = oneLine(value);
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words = [];
  let chunk = '';
  for (const character of text) {
    if (utf8.encode(chunk + character).length > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += character;
  }
  if (chunk) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${base64(utf8.encode(word))}?=`).join('\r\n ');
}

const wrapped = (text) => base64(utf8.encode(text)).replace(/.{76}(?=.)/g, '$&\r\n');

// The whole message, as Gmail's messages.send takes it (raw, before base64url).
export function mimeMessage({ from, fromName, to, subject, text, html, inReplyTo = null, boundary = `b${crypto.randomUUID().replaceAll('-', '')}` }) {
  const name = oneLine(fromName);
  const sender = name ? (/^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, '')}" <${oneLine(from)}>` : `${encodeHeader(name)} <${oneLine(from)}>`) : oneLine(from);
  const headers = [
    `From: ${sender}`,
    `To: ${oneLine(to)}`,
    `Subject: ${encodeHeader(subject)}`,
    ...(inReplyTo ? [`In-Reply-To: ${oneLine(inReplyTo)}`, `References: ${oneLine(inReplyTo)}`] : []),
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`
  ];
  const part = (type, body) => [`--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', wrapped(body)].join('\r\n');
  return [...headers, '', part('text/plain', text), part('text/html', html), `--${boundary}--`, ''].join('\r\n');
}

// Sends one email. `token` is from gmailAccessToken, once per run. Returns { messageId }:
// Gmail's own id for it (the RFC Message-ID is Gmail's to make).
export async function sendViaGmail(env, token, message) {
  const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: base64url(mimeMessage({ ...message, from: env.GMAIL_FROM, fromName: env.COMMISSION_FROM_NAME || 'Jonathan Mann' })) })
  });
  if (!response.ok) {
    const code = { 400: 'E_GMAIL_BAD_MESSAGE', 401: 'E_GMAIL_SIGN_IN', 403: 'E_GMAIL_NOT_ALLOWED', 429: 'E_GMAIL_RATE_LIMIT' }[response.status];
    throw fail(code ?? `E_GMAIL_${response.status}`, await reason(response));
  }
  const { id } = await response.json();
  return { messageId: id ? `gmail:${id}` : null };
}
