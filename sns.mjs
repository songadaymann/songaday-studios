// Amazon SNS messages, for the newsletter's bounce and complaint reports. SES tells an SNS topic
// when an address bounces or someone marks an issue as spam, and the topic posts that to
// songaday.studio/newsletter/ses-events. Anyone can post to that URL, so each message is checked
// the way docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html describes: the
// signing certificate must come over HTTPS from SNS's own host in the topic's region, and its key
// must verify the signature over the message's fields. Only then does the Worker believe it.

// SignatureVersion 1 signs with SHA-1, 2 with SHA-256 (the topic chooses; 2 is better).
const HASHES = { 1: 'SHA-1', 2: 'SHA-256' };

// The fields that are signed, in this order, for each kind of message. Subject only when present.
const SIGNED_FIELDS = {
  Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
  SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
  UnsubscribeConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type']
};

// SNS retries a failed delivery for a while, but an old message is more likely a replay.
export const SNS_MAX_AGE_MS = 6 * 60 * 60 * 1000;

// arn:aws:sns:us-east-1:123456789012:topic-name -> us-east-1
export const topicRegion = (arn) => /^arn:aws:sns:([a-z0-9-]+):\d{12}:[\w-]+$/.exec(String(arn ?? ''))?.[1] ?? null;

// True for https://sns.<region>.amazonaws.com/... and nothing else: no other host, port or
// scheme, and the region must be the topic's. Used for the certificate and for SubscribeURL.
export function isSnsUrl(text, region) {
  if (!region) return false;
  let url;
  try { url = new URL(text); } catch { return false; }
  return url.protocol === 'https:' && url.hostname === `sns.${region}.amazonaws.com` && url.port === '' && !url.username && !url.password;
}

// Certificates are fetched once per Worker instance; SNS rotates them rarely and names each one.
const keyCache = new Map();
const CACHE_LIMIT = 20;

export function clearSnsCertCache() {
  keyCache.clear();
}

// 'manual', not 'error' (Workers refuses 'error' without a compatibility flag): a redirect
// comes back as a 3xx and fails the ok check, so nothing is fetched from anywhere else.
async function defaultFetchCert(url) {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`certificate fetch failed: ${response.status}`);
  return response.text();
}

// The DER bytes of a PEM block.
function pemBody(pem, label) {
  const match = new RegExp(`-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----`).exec(pem);
  if (!match) return null;
  return Uint8Array.from(atob(match[1].replace(/\s+/g, '')), (c) => c.charCodeAt(0));
}

// One DER element at offset: its tag, where its contents start, and where it ends.
function readElement(bytes, offset) {
  if (offset + 2 > bytes.length) throw new Error('DER: truncated');
  const tag = bytes[offset];
  let length = bytes[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count < 1 || count > 4 || start + count > bytes.length) throw new Error('DER: bad length');
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + bytes[start + i];
    start += count;
  }
  const end = start + length;
  if (end > bytes.length) throw new Error('DER: element runs past the end');
  return { tag, start, end };
}

// WebCrypto imports a public key as SubjectPublicKeyInfo, and SNS hands out an X.509 certificate,
// so this walks the certificate to the SPKI inside it:
// Certificate ::= SEQUENCE { tbsCertificate SEQUENCE { [0] version (optional), serialNumber,
// signature, issuer, validity, subject, subjectPublicKeyInfo, ... }, ... }
export function spkiFromCertificate(der) {
  const certificate = readElement(der, 0);
  if (certificate.tag !== 0x30) throw new Error('DER: not a certificate');
  const tbs = readElement(der, certificate.start);
  if (tbs.tag !== 0x30) throw new Error('DER: no tbsCertificate');
  let offset = tbs.start;
  let field = readElement(der, offset);
  if (field.tag === 0xa0) { offset = field.end; field = readElement(der, offset); } // version
  // serialNumber, signature, issuer, validity, subject, then the key.
  for (let skip = 0; skip < 5; skip++) { offset = field.end; field = readElement(der, offset); }
  if (field.tag !== 0x30 || field.end > tbs.end) throw new Error('DER: no subjectPublicKeyInfo');
  return der.slice(offset, field.end);
}

// The SPKI bytes from a PEM certificate, or from a PEM public key (handy in tests).
export function spkiFromPem(pem) {
  const certificate = pemBody(pem, 'CERTIFICATE');
  if (certificate) return spkiFromCertificate(certificate);
  const publicKey = pemBody(pem, 'PUBLIC KEY');
  if (publicKey) return publicKey;
  throw new Error('no certificate or public key in PEM');
}

async function publicKey(url, hash, fetchCert) {
  const cacheKey = `${hash} ${url}`;
  if (!keyCache.has(cacheKey)) {
    if (keyCache.size >= CACHE_LIMIT) keyCache.delete(keyCache.keys().next().value);
    const pending = (async () => {
      const spki = spkiFromPem(await fetchCert(url));
      return crypto.subtle.importKey('spki', spki, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
    })();
    // A failed fetch isn't remembered, so the next message tries again.
    pending.catch(() => keyCache.delete(cacheKey));
    keyCache.set(cacheKey, pending);
  }
  return keyCache.get(cacheKey);
}

// The text SNS signed: each field's name and value on their own lines.
export function snsStringToSign(message) {
  const fields = SIGNED_FIELDS[message.Type];
  if (!fields) return null;
  return fields.filter((name) => name !== 'Subject' || message.Subject != null)
    .map((name) => `${name}\n${message[name]}\n`).join('');
}

// Checks a parsed SNS message (the JSON body SNS posted). Returns { ok: true, region } or
// { ok: false, reason, transient }: transient when SNS's certificate couldn't be fetched or read
// (a slow or failing SNS host), so the endpoint should ask SNS to send it again. expectedTopicArn is required: a real signature from somebody else's
// topic proves nothing. fetchCert(url) -> PEM text can be swapped in for tests.
export async function verifySnsMessage(message, { expectedTopicArn, fetchCert = defaultFetchCert, now = Date.now(), maxAgeMs = SNS_MAX_AGE_MS } = {}) {
  if (!message || typeof message !== 'object') return { ok: false, reason: 'not an SNS message' };
  if (!expectedTopicArn) return { ok: false, reason: 'NEWSLETTER_SNS_TOPIC_ARN is not set' };
  if (message.TopicArn !== expectedTopicArn) return { ok: false, reason: 'wrong topic' };
  const region = topicRegion(message.TopicArn);
  if (!region) return { ok: false, reason: 'bad topic ARN' };
  const hash = HASHES[message.SignatureVersion];
  if (!hash) return { ok: false, reason: 'unknown signature version' };
  const text = snsStringToSign(message);
  if (!text) return { ok: false, reason: 'unknown message type' };
  for (const name of SIGNED_FIELDS[message.Type]) {
    if (name !== 'Subject' && typeof message[name] !== 'string') return { ok: false, reason: `missing ${name}` };
  }
  const certUrl = message.SigningCertURL ?? message.SigningCertUrl;
  if (!isSnsUrl(certUrl, region) || !/^\/SimpleNotificationService-[A-Za-z0-9]+\.pem$/.test(new URL(certUrl).pathname)) {
    return { ok: false, reason: 'certificate URL is not SNS' };
  }
  if ((message.Type !== 'Notification') && !isSnsUrl(message.SubscribeURL, region)) return { ok: false, reason: 'SubscribeURL is not SNS' };
  const sent = Date.parse(message.Timestamp);
  if (!Number.isFinite(sent) || now - sent > maxAgeMs || sent - now > 5 * 60 * 1000) return { ok: false, reason: 'stale timestamp' };

  let signature;
  try {
    signature = Uint8Array.from(atob(String(message.Signature ?? '')), (c) => c.charCodeAt(0));
  } catch {
    return { ok: false, reason: 'signature is not base64' };
  }
  try {
    const key = await publicKey(certUrl, hash, fetchCert);
    const good = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, new TextEncoder().encode(text));
    return good ? { ok: true, region } : { ok: false, reason: 'bad signature' };
  } catch (error) {
    return { ok: false, reason: `certificate: ${error?.message ?? error}`, transient: true };
  }
}

// Confirms the topic's subscription to this endpoint, which SNS asks for once, when Jonathan
// subscribes the URL. Call only after verifySnsMessage said ok; the URL is checked again anyway.
export async function confirmSnsSubscription(message, { fetch: fetchImpl } = {}) {
  const region = topicRegion(message?.TopicArn);
  if (message?.Type !== 'SubscriptionConfirmation' || !isSnsUrl(message.SubscribeURL, region)) return false;
  try {
    const response = await (fetchImpl ?? globalThis.fetch)(message.SubscribeURL, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    return response.ok;
  } catch {
    return false;
  }
}

// "Name <a@b.c>" or "a@b.c" -> "a@b.c", lowercased, the way subscribers are stored.
const plainAddress = (text) => {
  const value = String(text ?? '').trim();
  return (/<([^<>]+)>\s*$/.exec(value)?.[1] ?? value).trim().toLowerCase();
};

// What an SES report in an SNS Notification means for the list. Handles both the identity
// notifications (notificationType) and configuration-set events (eventType).
// Returns { action: 'bounce' | 'complaint' | 'ignore', emails, messageId, detail }:
// a permanent bounce stops mail to those addresses, a complaint unsubscribes them for good,
// and transient bounces, deliveries and the rest are ignored.
export function parseSesNotification(snsMessage) {
  let report;
  try {
    report = typeof snsMessage?.Message === 'string' ? JSON.parse(snsMessage.Message) : snsMessage?.Message;
  } catch {
    return { action: 'ignore', emails: [], messageId: null, detail: 'Message is not JSON' };
  }
  const kind = report?.notificationType ?? report?.eventType;
  const messageId = report?.mail?.messageId ?? null;
  const emails = (list) => [...new Set((list ?? []).map((r) => plainAddress(r?.emailAddress)).filter((e) => e.includes('@')))];

  if (kind === 'Bounce') {
    const type = report.bounce?.bounceType;
    const detail = `${type ?? 'Unknown'}/${report.bounce?.bounceSubType ?? ''}`;
    if (type !== 'Permanent') return { action: 'ignore', emails: [], messageId, detail };
    return { action: 'bounce', emails: emails(report.bounce?.bouncedRecipients), messageId, detail };
  }
  if (kind === 'Complaint') {
    const feedback = report.complaint?.complaintFeedbackType ?? '';
    if (feedback === 'not-spam') return { action: 'ignore', emails: [], messageId, detail: feedback };
    return { action: 'complaint', emails: emails(report.complaint?.complainedRecipients), messageId, detail: feedback || 'complaint' };
  }
  return { action: 'ignore', emails: [], messageId, detail: kind ?? 'unknown' };
}
