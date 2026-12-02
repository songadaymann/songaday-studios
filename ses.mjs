// Amazon SES, for the newsletter. Confirmation emails go through Cloudflare's Email Service like
// the commission emails do; the newsletter itself goes through SES, because SES costs about
// $0.10 per 1,000 emails, reports bounces and complaints, and sends from its own subdomain
// (news.songaday.studio), so a bad day for the list can't hurt mail from songaday.studio.
//
// It calls the SES v2 SendEmail API directly, signed with aws-sigv4.mjs. It sends "Simple"
// content with a Headers list rather than a raw MIME message: SES then does the MIME work
// (multipart/alternative, UTF-8, line lengths, encoded subjects) that is easy to get subtly
// wrong by hand, and the Headers list is enough for List-Unsubscribe and List-Unsubscribe-Post.
//
// Config: AWS_SES_REGION (var), AWS_SES_ACCESS_KEY_ID and AWS_SES_SECRET_ACCESS_KEY (secrets),
// and optionally AWS_SES_CONFIGURATION_SET (var).
import { signRequest } from './aws-sigv4.mjs';

export const SES_TIMEOUT_MS = 10000;

export const sesEndpoint = (region) => `https://email.${region}.amazonaws.com/v2/email/outbound-emails`;

export function sesConfigured(env) {
  return Boolean(env.AWS_SES_REGION && env.AWS_SES_ACCESS_KEY_ID && env.AWS_SES_SECRET_ACCESS_KEY);
}

// A header line can't hold a line break: one would let a value start a header of its own.
const oneLine = (text) => String(text ?? '').replace(/[\r\n]+/g, ' ').trim();

// "Jonathan Mann <jonathan@news.songaday.studio>". A name with anything but plain ASCII is sent
// as an RFC 2047 encoded word, which SES asks for; otherwise it is quoted.
export function formatAddress(name, email) {
  const address = oneLine(email);
  const display = oneLine(name);
  if (!display) return address;
  if (/[^\x20-\x7e]/.test(display)) {
    const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(display)));
    return `=?UTF-8?B?${base64}?= <${address}>`;
  }
  return `"${display.replace(/["\\]/g, '\\$&')}" <${address}>`;
}

// SES's error names that mean "try again later"; anything 5xx or 429 counts too.
const RETRYABLE = new Set(['TooManyRequestsException', 'LimitExceededException', 'InternalFailure', 'ServiceUnavailable', 'ThrottlingException']);
// Errors that will fail for every address, so the sender should stop the batch, not burn retries.
// NotFoundException is a configuration set (AWS_SES_CONFIGURATION_SET) that doesn't exist.
// MessageRejected isn't here: in the SES sandbox it's what an unverified recipient gets, one
// address at a time, while verified ones go through. When it does hit every address (the sandbox
// with a real list), the admin can send the failed ones again once SES is fixed.
const STOP = new Set(['SendingPausedException', 'AccountSuspendedException', 'MailFromDomainNotVerifiedException',
  'UnrecognizedClientException', 'InvalidClientTokenId', 'SignatureDoesNotMatch', 'AccessDeniedException', 'IncompleteSignature',
  'NotFoundException', 'ConfigurationSetDoesNotExistException']);

// Sends one email. Returns { ok: true, messageId } or { ok: false, error, retryable, stop }:
// retryable when a later attempt may work (throttled, SES down, network), stop when nothing
// will work until Jonathan fixes the account (paused, credentials, domain), so the caller
// should end this run. headers is a plain object of extra header lines.
export async function sendEmail(env, { to, from, replyTo, subject, text, html, headers = {} }, { fetch: fetchImpl, date } = {}) {
  if (!sesConfigured(env)) return { ok: false, error: 'SES is not configured', retryable: false, stop: true };
  if (!to || !from || !subject || !text) return { ok: false, error: 'to, from, subject and text are required', retryable: false, stop: false };

  const simple = {
    Subject: { Data: oneLine(subject), Charset: 'UTF-8' },
    Body: { Text: { Data: String(text), Charset: 'UTF-8' } }
  };
  if (html) simple.Body.Html = { Data: String(html), Charset: 'UTF-8' };
  const extra = Object.entries(headers).filter(([, value]) => value != null && value !== '');
  if (extra.length) simple.Headers = extra.map(([name, value]) => ({ Name: oneLine(name), Value: oneLine(value) }));

  const payload = {
    FromEmailAddress: oneLine(from),
    Destination: { ToAddresses: [oneLine(to)] },
    Content: { Simple: simple }
  };
  const replies = [replyTo].flat().map(oneLine).filter(Boolean);
  if (replies.length) payload.ReplyToAddresses = replies;
  if (env.AWS_SES_CONFIGURATION_SET) payload.ConfigurationSetName = env.AWS_SES_CONFIGURATION_SET;

  const url = sesEndpoint(env.AWS_SES_REGION);
  const body = JSON.stringify(payload);
  const signed = await signRequest({
    method: 'POST', url, body,
    headers: { 'content-type': 'application/json' },
    region: env.AWS_SES_REGION, service: 'ses',
    accessKeyId: env.AWS_SES_ACCESS_KEY_ID, secretAccessKey: env.AWS_SES_SECRET_ACCESS_KEY,
    date
  });

  let response;
  try {
    // Looked up at call time, so tests can stand a fake in for fetch.
    response = await (fetchImpl ?? globalThis.fetch)(url, { method: 'POST', headers: signed.headers, body, signal: AbortSignal.timeout(SES_TIMEOUT_MS) });
  } catch (error) {
    return { ok: false, error: `network: ${error?.message ?? error}`, retryable: true, stop: false };
  }

  let answer = {};
  try { answer = await response.json(); } catch { /* SES answered without JSON; the status still says enough */ }
  if (response.ok && answer.MessageId) return { ok: true, messageId: answer.MessageId };

  // SES names the error in x-amzn-ErrorType ("Name:http://..."), and sometimes in the body
  // ("namespace#Name").
  const header = response.headers.get('x-amzn-errortype');
  const type = header ? header.split(':')[0] : String(answer.__type ?? answer.code ?? '').split('#').pop();
  const message = answer.message ?? answer.Message ?? '';
  const error = `${response.status}${type ? ' ' + type : ''}${message ? ': ' + message : ''}`.slice(0, 500);
  const retryable = response.status === 429 || response.status >= 500 || RETRYABLE.has(type);
  return { ok: false, error, retryable, stop: !retryable && (STOP.has(type) || response.status === 403) };
}
