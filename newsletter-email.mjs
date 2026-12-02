// Emails for songaday.studio/newsletter. Two kinds:
//
// - The issue Jonathan writes. One renderer (renderIssueEmail) makes the plain-text part, the
//   HTML part, the footer and the List-Unsubscribe headers, for the cron that sends it through
//   Amazon SES, for the admin's preview and test send, and (renderIssueBody) for the issue's
//   page on the web. Everything Jonathan typed is escaped; only https links become links.
// - The confirmation email someone gets when they sign up. It goes through the Cloudflare Email
//   Service binding the commissions already use (COMMISSION_EMAIL, from songs@songaday.studio):
//   songaday.studio is onboarded for it already, and a second binding with the same sender would
//   add a setting without separating anything. Bulk mail goes through SES from its own
//   subdomain instead, so a bad send can't hurt the domain commission emails come from.
import { escapeHtml } from './fumble-page.mjs';
import { siteOrigin } from './commission-core.mjs';
import { NEWSLETTER_LIMITS } from './newsletter-config.mjs';

export const archivePath = (slug) => `/newsletter/${slug}`;
export const archiveUrl = (env, slug) => siteOrigin(env) + archivePath(slug);
export const confirmUrl = (env, token) => `${siteOrigin(env)}/newsletter/confirm?t=${encodeURIComponent(token)}`;
export const unsubscribeUrl = (env, token) => `${siteOrigin(env)}/newsletter/unsubscribe?t=${encodeURIComponent(token)}`;

// A subject on one line: no CR or LF (which would let a subject add headers), no other control
// characters, runs of spaces as one, and not too long.
export function cleanSubject(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, NEWSLETTER_LIMITS.subject).trim();
}

// The postal address every issue must carry (CAN-SPAM). A PO box is fine. Empty in the repo, so
// nothing goes out until Jonathan sets NEWSLETTER_POSTAL_ADDRESS.
export const postalAddress = (env) => String(env.NEWSLETTER_POSTAL_ADDRESS ?? '').replace(/\r\n?/g, '\n').trim();

// Why issues can't be sent to the list yet, in words for the admin, or null.
export function newsletterSendProblem(env) {
  if (!postalAddress(env)) {
    return 'Set NEWSLETTER_POSTAL_ADDRESS first, as a Worker secret (a PO box is fine). The law requires a postal address in every email to the list.';
  }
  return null;
}

// ---- The body: plain text with a little markdown ---------------------------------------------

// The address in a link Jonathan typed, if it's https, or null. Anything else (http, mailto,
// javascript:) stays plain text.
function httpsHref(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname ? parsed.href : null;
  } catch {
    return null;
  }
}

// A bare address typed in a sentence usually ends before its punctuation: "see https://x.com."
// A closing bracket is kept only when the address opened one, as Wikipedia's do.
function trimBareUrl(url) {
  let end = url;
  for (;;) {
    if (/[.,;:!?'"*]$/.test(end)) end = end.slice(0, -1);
    else if (end.endsWith(')') && (end.match(/\(/g) ?? []).length < (end.match(/\)/g) ?? []).length) end = end.slice(0, -1);
    else return end;
  }
}

// [text](https://...), **bold**, and bare https addresses, in that order of preference.
const INLINE = /\[([^\]\n]{1,500})\]\((https:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)\)|\*\*([^*\n]+?)\*\*|(https:\/\/[^\s<>]+)/g;

// One paragraph as HTML (link style given for email, plain on the web) or as plain text.
function inline(paragraph, { html, linkStyle = '' }) {
  let out = '';
  let last = 0;
  const plain = (text) => html ? escapeHtml(text) : text;
  const link = (label, href) => html
    ? `<a href="${escapeHtml(href)}"${linkStyle ? ` style="${linkStyle}"` : ''}>${escapeHtml(label)}</a>`
    : label === href ? href : `${label} (${href})`;
  for (const match of paragraph.matchAll(INLINE)) {
    const [whole, label, target, bold, bare] = match;
    let used = whole;
    let piece;
    if (label !== undefined) {
      const href = httpsHref(target);
      piece = href ? link(label, href) : plain(whole);
    } else if (bold !== undefined) {
      piece = html ? `<strong>${escapeHtml(bold)}</strong>` : bold;
    } else {
      used = trimBareUrl(bare);
      const href = httpsHref(used);
      piece = href ? link(used, href) : plain(used);
    }
    out += plain(paragraph.slice(last, match.index)) + piece;
    last = match.index + used.length;
  }
  return out + plain(paragraph.slice(last));
}

// Paragraphs from what Jonathan typed: a blank line between paragraphs, a single line break kept.
const paragraphsOf = (body) => String(body ?? '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/)
  .map((part) => part.replace(/^\n+|\s+$/g, '')).filter((part) => part.trim());

// The body as { text, html }. `email` gives the HTML the inline styles mail programs need; the
// web page uses the site's own.
export function renderIssueBody(body, { email = false } = {}) {
  const parts = paragraphsOf(body);
  const pStyle = email ? ' style="margin:0 0 16px"' : '';
  const linkStyle = email ? 'color:#e6203f' : '';
  return {
    text: parts.map((part) => inline(part, { html: false })).join('\n\n'),
    html: parts.map((part) => `<p${pStyle}>${inline(part, { html: true, linkStyle }).replaceAll('\n', '<br>')}</p>`).join('\n')
  };
}

// ---- An issue as it arrives ------------------------------------------------------------------

// The headers that give mail programs their own Unsubscribe button. The -Post one says a single
// POST to the link unsubscribes (RFC 8058), which /newsletter/unsubscribe accepts.
export function listUnsubscribeHeaders(env, token) {
  return {
    'List-Unsubscribe': `<${unsubscribeUrl(env, token)}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
  };
}

export class NewsletterConfigError extends Error {}

const WHY = 'You’re getting this because you signed up for my emails at songaday.studio.';

// One issue for one subscriber: { subject, text, html, headers }. issue is a newsletter_issues
// row (subject, body_text, slug), subscriber has a token. Without a postal address it throws,
// so no email to the list can be made without one; `preview` shows a marker instead, for the
// admin to see what's missing.
export function renderIssueEmail(env, issue, subscriber, { preview = false } = {}) {
  const address = postalAddress(env);
  if (!address && !preview) throw new NewsletterConfigError(newsletterSendProblem(env));
  const shownAddress = address || '[No postal address yet: set NEWSLETTER_POSTAL_ADDRESS]';
  const subject = cleanSubject(issue.subject);
  const body = renderIssueBody(issue.body_text, { email: true });
  const unsubscribe = unsubscribeUrl(env, subscriber.token);
  const web = archiveUrl(env, issue.slug);
  const text = `${body.text}

--
${WHY}
Unsubscribe: ${unsubscribe}
Read it on the web: ${web}
${shownAddress}
`;
  const small = 'margin:0 0 8px;font-size:13px;color:#555555';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head><body style="margin:0;padding:24px;font:16px/1.5 -apple-system,'Helvetica Neue',Arial,sans-serif;color:#111111;background:#ffffff">
${body.html}
<hr style="margin:32px 0 16px;border:0;border-top:1px solid #cccccc">
<p style="${small}">${escapeHtml(WHY)}</p>
<p style="${small}"><a href="${escapeHtml(unsubscribe)}" style="color:#555555">Unsubscribe</a> · <a href="${escapeHtml(web)}" style="color:#555555">Read it on the web</a></p>
<p style="${small}">${escapeHtml(shownAddress).replaceAll('\n', '<br>')}</p>
</body></html>`;
  return { subject, text, html, headers: listUnsubscribeHeaders(env, subscriber.token) };
}

// ---- The confirmation email ------------------------------------------------------------------

// The commission emails' red button.
const BUTTON = 'display:inline-block;padding:12px 18px;background:#e6203f;color:#ffffff;font-weight:700;text-decoration:none';

// { subject, text, html } for the email that confirms a sign-up. It repeats nothing anyone typed:
// the form can name any address, so it mustn't carry words from a stranger.
export function renderConfirmEmail(env, subscriber) {
  const url = confirmUrl(env, subscriber.token);
  const lead = 'Someone (I hope you) signed this address up for my emails at songaday.studio. Confirm it and you’re on the list:';
  const ignore = 'If it wasn’t you, ignore this email and you won’t hear from me.';
  const text = `Hi,\n\n${lead}\n${url}\n\n${ignore}\n\nJonathan\n`;
  const p = (value) => `<p style="margin:0 0 16px">${escapeHtml(value)}</p>`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;font:16px/1.5 -apple-system,'Helvetica Neue',Arial,sans-serif;color:#111111;background:#ffffff">
${p('Hi,')}
${p(lead)}
<p style="margin:0 0 16px"><a href="${escapeHtml(url)}" style="${BUTTON}">Confirm</a></p>
<p style="margin:0 0 16px;font-size:13px;color:#555555;word-break:break-all">${escapeHtml(url)}</p>
${p(ignore)}
${p('Jonathan')}
</body></html>`;
  return { subject: 'Confirm your email for my newsletter', text, html };
}

// Sends the confirmation email. Returns { sent: true } or { sent: false, code }. Without the
// binding or a sender (tests, and wrangler dev without one) nothing goes out, as with the
// commission emails, and the caller leaves the sign-up ready to try again.
export async function sendConfirmEmail(env, subscriber) {
  if (!env.COMMISSION_EMAIL || !env.COMMISSION_FROM_EMAIL) return { sent: false, code: 'no-binding' };
  const { subject, text, html } = renderConfirmEmail(env, subscriber);
  try {
    await env.COMMISSION_EMAIL.send({
      to: subscriber.email,
      from: { email: env.COMMISSION_FROM_EMAIL, name: env.COMMISSION_FROM_NAME || 'Jonathan Mann' },
      ...(env.COMMISSION_REPLY_TO ? { replyTo: env.COMMISSION_REPLY_TO } : {}),
      subject, text, html
    });
    return { sent: true };
  } catch (error) {
    // Only the code, never the message: it can quote the address.
    return { sent: false, code: typeof error?.code === 'string' ? error.code.slice(0, 64) : 'unknown' };
  }
}
