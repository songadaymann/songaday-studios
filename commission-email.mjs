// Emails for songaday.studio/commission. Every email is written to the outbox table first, in the
// same batch as the fact it announces, then sent through the Email Service binding
// (COMMISSION_EMAIL) when there is one. Without it, or while sending isn't working yet (the
// domain not verified, the quota used up), the emails wait in the outbox, where the admin
// shows them, and nothing is lost. wrangler dev simulates the binding and marks them sent.
// Deliver's two emails go from Jonathan's own Gmail instead, once it's connected
// (commission-gmail.mjs). Every email about one song shares one subject and replies to the first,
// so it's one conversation in their mail app (threadSubject, flushOutbox).
import { escapeHtml } from './fumble-page.mjs';
import { D1_QUERY_BUDGET, INTAKE_ALARM_PER_DAY, OUTBOX_BATCH, OUTBOX_MAX_ATTEMPTS, PLAN_MONTHS } from './commission-config.mjs';
import { aboutDays, daysAway, dollars, lateBy, newYorkDate, pageUrl, shareUrl, shortDate, siteOrigin } from './commission-core.mjs';
import { GMAIL_DOWN, GMAIL_KINDS, gmailAccessToken, gmailReady, sendViaGmail } from './commission-gmail.mjs';

// The form can mail any address, so the only words a buyer typed that reach an email are their
// first name and who the song is for, and each is left out when it looks like a link or an
// address. Otherwise the form would be a way to mail a stranger a link from Jonathan's domain.
const looksLikeLink = (text) => /@|:\/\/|www\.|\p{L}\.\p{L}/iu.test(text);

export function greeting(request) {
  const name = String(request.buyer_name ?? '').trim();
  const first = name.split(/\s+/)[0];
  return first && !looksLikeLink(name) ? `Hi ${first},` : 'Hi,';
}

function forWhom(request) {
  const recipient = String(request.recipient ?? '').trim();
  if (!recipient || looksLikeLink(recipient)) return '';
  return ` for ${recipient.length > 60 ? recipient.slice(0, 60).trimEnd() + '…' : recipient}`;
}

// Every email to a buyer about one song has one subject, so their mail app keeps them in one
// conversation: the first starts it and the rest reply to it (In-Reply-To, in flushOutbox). It's
// set when the request comes in (requests.thread_subject) and kept, so editing who the song is
// for doesn't split it. Who it's for goes in only as the body has it (forWhom: not a link or an
// address); a held request's names nobody, like its email.
export function threadSubject(request, { held = false } = {}) {
  const whom = held ? '' : forWhom(request);
  return whom ? `Your song${whom}` : 'Your song request';
}

function buyerSubject(kind, request) {
  const thread = request.thread_subject || threadSubject(request, { held: kind === 'held' || request.status === 'held' });
  return request.thread_message_id ? `Re: ${thread}` : thread;
}

const SIGN = 'Jonathan';
const others = PLAN_MONTHS.slice(0, -1).join(', ') + ' or ' + PLAN_MONTHS.at(-1);

// The emails a buyer is most likely to forward, to the person the song is for, carry two links:
// their own page, and one that only plays the song.
const PRIVATE = 'Keep that link to yourself: anyone who has it can see everything you told me, and pay or stop payments.';
const share = (d) => ({ lead: 'To share the song, send this link instead. It plays the song and shows the lyrics, and nothing else:', url: d.share, label: 'Link to share' });

// When their place in line is after their deadline, they hear it straight away, and can choose.
const late = (r, d) => lateBy(r, d.position, d.today) ? [
  `At #${d.position} your song is ${aboutDays(daysAway(d.position))} away, after your deadline (${shortDate(r.deadline)}). There's a good chance I can do yours first anyway, but I can't promise. You can keep your place, or cancel for free from your page.`
] : [];

// Deliver's message box: the email as plain text, starting from the template's own words
// (draftText). [title] is the song's title, and a line that is just [Listen to your song], [Your
// page] or [Link to share] is that button, with the lines above it in its paragraph as its lead.
// What he writes is what they get, escaped like everything else.
const BUTTONS = new Map([
  ['listen to your song', { link: 'page', label: 'Listen to your song' }],
  ['your page', { link: 'page', label: 'Your page' }],
  ['link to share', { link: 'share', label: 'Link to share' }]
]);
const button = (line) => BUTTONS.get(/^\s*\[([^\]]+)\]\s*$/.exec(line)?.[1].trim().toLowerCase());

function written(r, d) {
  const parts = [];
  for (const block of d.message.replace(/\[title\]/gi, () => r.title ?? '').split(/\n{2,}/)) {
    let lines = [];
    for (const line of block.split('\n')) {
      const found = button(line);
      if (!found) {
        lines.push(line);
        continue;
      }
      parts.push({ lead: lines.join('\n').trim(), url: d[found.link], label: found.label });
      lines = [];
    }
    const rest = lines.join('\n').trim();
    if (rest) parts.push(rest);
  }
  return parts;
}

// Whether a message has its button to their page: without it they'd have no way to the song.
export const linksTheirPage = (message) => message.split('\n').some((line) => button(line)?.link === 'page');

// The text Deliver's message box starts with: the template's email for this request, with
// [title] where the title goes (it's typed in the same form) and the buttons as lines. The
// video sentence is in when a video is there or they asked for one; it's his to keep or cut.
export function draftText(kind, request) {
  const r = { ...request, title: '[title]', video_url: request.video_url || (request.wants_video ? 'yes' : null) };
  return TEMPLATES[kind](r, {}).body
    .map((part) => typeof part === 'string' ? part : [part.lead, `[${part.label}]`].filter(Boolean).join('\n'))
    .join('\n\n');
}

// Each template gives a body: paragraphs (strings), and links ({ lead, url, label }), which the
// HTML part shows as buttons. Jonathan's own two give a subject too; a buyer's subject is their
// song's conversation (buyerSubject).
const TEMPLATES = {
  received: (r, d) => ({
    body: [
      greeting(r),
      `Thanks for asking me to write a song${forWhom(r)}. You're #${d.position} in line.`,
      ...late(r, d),
      `I write songs in the order they come in, and I'll email you when you move up (once a day at most). When your song is done, you'll get a private page where you can listen to it and read the lyrics. You pay then, whatever you can from ${dollars(r.floor_cents)}, and that unlocks the download.`,
      // The upload section of their page (commission-page.mjs, photos()).
      ...(r.wants_video ? [{
        lead: "You asked for a music video too. When you're ready, send me photos and videos for it here. The more the better: people, places, pets, old pictures, short clips.",
        url: `${d.page}#photos`, label: 'Add photos and videos'
      }] : []),
      { lead: "Here's your page, with everything you told me:", url: d.page, label: 'Your page' },
      'Keep that link to yourself. Anyone who has it can see your page. Changed your mind? You can cancel there until I start writing.',
      'If you think of anything else, just reply to this email.',
      SIGN
    ]
  }),
  // Jonathan put a cancelled request back (the admin's Put back in line).
  restored: (r, d) => ({
    body: [
      greeting(r),
      `I've put your request for a song${forWhom(r)} back in line, in its old place. You're #${d.position}.`,
      ...late(r, d),
      { lead: 'Your page:', url: d.page, label: 'Your page' },
      SIGN
    ]
  }),
  // Held past the day's alarm (createRequest): it might be a flood of fakes sent to strangers'
  // addresses, so it repeats nothing anyone typed, not even a name.
  held: (r, d) => ({
    body: [
      'Hi,',
      "Thanks for asking me to write a song. I've had a lot more requests than usual today, so I'm reading each new one before it goes in line. I'll email you your place in line within a day or two.",
      { lead: "Here's your page, with everything you told me:", url: d.page, label: 'Your page' },
      "Keep that link to yourself. If you didn't ask me for a song, you can ignore this email.",
      SIGN
    ]
  }),
  moved: (r, d) => ({
    body: [
      greeting(r),
      `Your song${forWhom(r)} is now #${d.position} in line (it was #${d.was}).`,
      { lead: 'Your page:', url: d.page, label: 'Your page' },
      SIGN,
      "You're getting this because you asked me for a song at songaday.studio. To stop these updates, turn them off on your page."
    ]
  }),
  // When Jonathan starts writing, the buyer's Cancel goes away, so they hear it then.
  writing: (r, d) => ({
    body: [
      greeting(r),
      `I've started writing your song${forWhom(r)}. I'll email you as soon as it's ready.`,
      "Now that I'm writing it, it can't be cancelled from your page. If something's changed, reply and tell me.",
      { lead: 'Your page:', url: d.page, label: 'Your page' },
      SIGN
    ]
  }),
  // Deliver's message box can replace either body with Jonathan's own words (d.message).
  delivered: (r, d) => ({
    body: d.message ? written(r, d) : [
      greeting(r),
      `I finished your song${forWhom(r)}. It's called "${r.title}".${r.video_url ? " There's a video too." : ''}`,
      { lead: 'Listen to it and read the lyrics on your page:', url: d.page, label: 'Listen to your song' },
      `When you're ready, pay what you can, from ${dollars(r.floor_cents)}. You can pay all at once or spread it over ${others} months. Paying unlocks the download.`,
      PRIVATE,
      share(d),
      "If something isn't right, reply and tell me.",
      SIGN
    ]
  }),
  updated: (r, d) => ({
    body: d.message ? written(r, d) : [
      greeting(r),
      { lead: `I made changes to "${r.title}". The new version is on your page:`, url: d.page, label: 'Your page' },
      SIGN
    ]
  }),
  paid: (r, d) => ({
    body: [
      greeting(r),
      {
        lead: d.months
          ? `Thank you! I got your first payment of ${dollars(d.amount)}. The other ${d.months - 1} come out once a month and stop by themselves after the last one. You can download "${r.title}" from your page now:`
          : `Thank you! I got your payment of ${dollars(d.amount)}. You can download "${r.title}" from your page now:`,
        url: d.page,
        label: 'Download your song'
      },
      PRIVATE,
      share(d),
      SIGN
    ]
  }),
  'plan-finished': (r, d) => ({
    body: [
      greeting(r),
      `That was the last of your ${d.months} payments for "${r.title}". Nothing more will be charged. Thank you.`,
      SIGN
    ]
  }),
  'plan-stopped': (r, d) => ({
    body: [
      greeting(r),
      `Your monthly payments for "${r.title}" are stopped, from your page: ${d.paid} of ${d.months} went through. Nothing more will be charged. The song is still yours, and the download stays unlocked.`,
      "If you didn't stop them, reply and tell me.",
      SIGN
    ]
  }),
  'extra-thanks': (r, d) => ({
    body: [greeting(r), `I got your extra ${dollars(d.amount)} for "${r.title}". Thank you. It means a lot.`, SIGN]
  }),
  reminder: (r, d) => ({
    body: [
      greeting(r),
      { lead: `Just a reminder that "${r.title}" is ready on your page:`, url: d.page, label: 'Your page' },
      `Pay what you can, from ${dollars(r.floor_cents)}, whenever you're ready, and the download unlocks.`,
      PRIVATE,
      SIGN
    ]
  }),
  cancelled: (r, d) => ({
    body: d.by === 'buyer'
      ? [greeting(r), `You cancelled your request for a song${forWhom(r)}. If that was a mistake, just reply and I'll put it back, in the same place in line.`, SIGN]
      : [greeting(r), `I've cancelled your request for a song${forWhom(r)}.`, ...(d.message ? [d.message] : []), 'If you have questions, just reply.', SIGN]
  }),
  // To Jonathan (COMMISSION_NOTIFY_TO), once a day at most, when requests start being held.
  alarm: (r, d) => ({
    subject: `Commissions: ${d.count} requests in 24 hours, so new ones are held`,
    body: [
      `${d.count} requests have come in over the last 24 hours, more than INTAKE_ALARM_PER_DAY (${INTAKE_ALARM_PER_DAY}) in commission-config.mjs. New ones are held: they aren't in line, and their buyers have only been told I'll email them their place.`,
      "If they're real, let them in from the Held tab. If they're junk, cancel them all there: no email goes out, and they're deleted after 90 days.",
      { lead: '', url: `${d.origin}/commission/admin?show=held`, label: 'Open the Held tab' }
    ]
  }),
  // To Jonathan (COMMISSION_NOTIFY_TO). d.lines and d.subject come from runCommissionDaily.
  summary: (r, d) => ({
    subject: d.subject,
    body: [d.lines.join('\n'), { lead: '', url: `${d.origin}/commission/admin`, label: 'Open the admin' }]
  })
};

export const EMAIL_KINDS = Object.keys(TEMPLATES);

const BUTTON = 'display:inline-block;padding:12px 18px;background:#e6203f;color:#ffffff;font-weight:700;text-decoration:none';

// { subject, text, html } for one email. Every value in the HTML part is escaped, the title
// Jonathan typed included. Subjects carry no request number (taken out 2026-12-01: how many
// requests there have been isn't theirs to know, and some were tests), and nothing else a buyer
// typed but who the song is for. A reply comes from the buyer's address, which the admin's
// search finds.
export function renderEmail(kind, request, data) {
  const { subject: own, body } = TEMPLATES[kind](request ?? {}, data);
  const subject = TO_JONATHAN.has(kind) ? own : buyerSubject(kind, request ?? {});
  const text = body.map((part) => typeof part === 'string' ? part : [part.lead, part.url].filter(Boolean).join('\n')).join('\n\n') + '\n';
  const paragraph = (value) => `<p style="margin:0 0 16px">${escapeHtml(value).replaceAll('\n', '<br>')}</p>`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;font:16px/1.5 -apple-system,'Helvetica Neue',Arial,sans-serif;color:#111111;background:#ffffff">
${body.map((part) => typeof part === 'string' ? paragraph(part)
    : `${part.lead ? paragraph(part.lead) : ''}<p style="margin:0 0 16px"><a href="${escapeHtml(part.url)}" style="${BUTTON}">${escapeHtml(part.label)}</a></p>
<p style="margin:0 0 16px;font-size:13px;color:#555555;word-break:break-all">${escapeHtml(part.url)}</p>`).join('\n')}
</body></html>`;
  return { subject, text, html };
}

// One email's subject, text and HTML, with the links filled in for this site.
export const emailParts = (env, kind, request, data = {}) => renderEmail(kind, request, {
  today: newYorkDate(data.now ?? new Date()),
  ...data,
  page: request ? pageUrl(env, request) : null,
  share: request?.share_token ? shareUrl(env, request) : null,
  origin: siteOrigin(env)
});

// The INSERT for one email, for the caller's own db.batch, so an email exists if and only if the
// fact it announces does. With once_key it's ON CONFLICT DO NOTHING, so it exists once. `when`
// is an SQL condition that must hold at insert time (bound with whenArgs). The request's id is
// looked up by its token, so an email can go in the same batch as the request it's about.
export function queueEmail(env, kind, request, data = {}) {
  const now = data.now ?? new Date();
  const page = request ? pageUrl(env, request) : null;
  const to = TO_JONATHAN.has(kind) ? env.COMMISSION_NOTIFY_TO : request.buyer_email;
  if (!to) return null;
  const { subject, text, html } = emailParts(env, kind, request, data);
  const unsubscribe = kind === 'moved' ? `${page}/quiet` : null;
  return env.COMMISSIONS_DB.prepare(`INSERT INTO outbox
      (request_id, kind, once_key, position, to_email, subject, text, html, unsubscribe_url, created_at)
    SELECT (SELECT id FROM requests WHERE token = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE ${data.when ?? '1'}${data.onceKey ? ' ON CONFLICT (once_key) DO NOTHING' : ''}`)
    .bind(request?.token ?? null, kind, data.onceKey ?? null, data.position ?? null, to, subject,
      text, html, unsubscribe, now.toISOString(), ...(data.whenArgs ?? []));
}

// Emails to Jonathan rather than a buyer.
const TO_JONATHAN = new Set(['summary', 'alarm']);

// Sending again can't help these.
const PERMANENT = new Set(['E_RECIPIENT_SUPPRESSED', 'E_RECIPIENT_NOT_ALLOWED', 'E_VALIDATION_ERROR', 'E_FIELD_MISSING', 'E_GMAIL_BAD_MESSAGE']);
// Sending itself isn't working: the domain isn't verified or onboarded yet, or the account is
// paused. No email is at fault, so the run stops and every email waits for the fix, rather
// than each one failing for good after five tries.
export const SENDING_BROKEN = new Set(['E_SENDER_NOT_VERIFIED', 'E_SENDER_DOMAIN_NOT_AVAILABLE', 'E_ACCOUNT_SUSPENDED']);
// The quota isn't the email's fault either: stop this run and try again later, counting nothing.
const STOP = new Set(['E_DAILY_LIMIT_EXCEEDED', 'E_RATE_LIMIT_EXCEEDED', ...SENDING_BROKEN]);
// Email Service down: this many in a row is an outage, so the run stops before every email
// spends a try on it. One on its own counts against that email, like any other error.
const OUTAGE_AFTER = 3;
const CLAIM_MINUTES = 10;

export const claimLapsedBefore = (now) => new Date(now.getTime() - CLAIM_MINUTES * 60_000).toISOString();

// Whether an email would only confuse them now, from its request as it is at send time.
function outOfDate(kind, request) {
  // Marked as spam: nothing more goes to that address while it is.
  if (!request || request.spam_from) return !TO_JONATHAN.has(kind);
  switch (kind) {
    // A place in line for someone no longer waiting (delivered, being written, cancelled), or
    // who turned the updates off.
    case 'moved': return request.status !== 'requested' || Boolean(request.quiet);
    case 'received': case 'restored': case 'held': return request.status === 'cancelled';
    // A song pulled back with Undo delivery, or cancelled since.
    case 'delivered': case 'updated': return request.status !== 'delivered';
    case 'reminder': return request.status !== 'delivered' || Boolean(request.paid_at);
    default: return false;
  }
}

// Sends unsent emails: one request's (after an action), some ids (the admin's Send now), or the
// rest (the daily cron), transactional mail before place-in-line updates, oldest first. Each
// email costs up to four D1 queries, and an invocation gets about 1,000 (D1's limit on Workers
// Paid), so the run stops when `budget` would run out; the rest go next time.
//
// A buyer's email after their first goes as a reply to it (In-Reply-To and References: their
// first email's Message-ID), and the first one's Message-ID is kept on the request when it goes.
// Deliver's and Update's go from Jonathan's Gmail once it's connected (commission-gmail.mjs).
export async function flushOutbox(env, { requestId = null, ids = null, kind = null, now = new Date(), limit = OUTBOX_BATCH, budget = D1_QUERY_BUDGET } = {}) {
  const db = env.COMMISSIONS_DB;
  const result = { sent: 0, failed: 0, deleted: 0, stopped: false };
  // No binding or sender: everything waits, and no attempt is counted.
  if (!db || !env.COMMISSION_EMAIL || !env.COMMISSION_FROM_EMAIL) return result;
  const lapsed = claimLapsedBefore(now);
  const filters = [];
  const args = [lapsed];
  if (requestId !== null) { filters.push('AND request_id = ?'); args.push(requestId); }
  if (ids) { filters.push(`AND id IN (${ids.map(() => '?').join(', ') || 'NULL'})`); args.push(...ids); }
  if (kind) { filters.push('AND kind = ?'); args.push(kind); }
  const { results } = await db.prepare(`SELECT * FROM outbox
    WHERE sent_at IS NULL AND failed_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?) ${filters.join(' ')}
    ORDER BY (kind = 'moved'), id LIMIT ?`).bind(...args, limit).all();
  let queries = 1;

  // One clock for the whole run (the cron passes its scheduled time), so claims compare fairly.
  const at = now.toISOString();
  let outage = 0;
  const gmail = gmailReady(env);
  let gmailToken = null;   // fetched once, at the first email that needs it
  let gmailDown = null;    // the code, once Gmail as a whole has failed this run
  for (const row of results) {
    if (queries + 4 > budget) {
      result.stopped = true;
      break;
    }
    const viaGmail = gmail && GMAIL_KINDS.has(row.kind);
    if (viaGmail && gmailDown) continue;
    const claim = await db.prepare(`UPDATE outbox SET claimed_at = ? WHERE id = ? AND sent_at IS NULL
      AND failed_at IS NULL AND (claimed_at IS NULL OR claimed_at < ?)`).bind(at, row.id, lapsed).run();
    queries++;
    if (claim.meta.changes !== 1) continue;

    let request = null;
    if (row.request_id !== null) {
      request = await db.prepare('SELECT status, quiet, paid_at, thread_message_id, spam_from FROM requests WHERE id = ?').bind(row.request_id).first();
      queries++;
      if (outOfDate(row.kind, request)) {
        await db.prepare('DELETE FROM outbox WHERE id = ?').bind(row.id).run();
        queries++;
        result.deleted++;
        continue;
      }
    }
    const inReplyTo = request?.thread_message_id ?? null;

    try {
      let sent;
      if (viaGmail) {
        gmailToken ??= await gmailAccessToken(env);
        sent = await sendViaGmail(env, gmailToken, { to: row.to_email, subject: row.subject, text: row.text, html: row.html, inReplyTo });
      } else {
        const headers = {
          ...(inReplyTo ? { 'In-Reply-To': inReplyTo, References: inReplyTo } : {}),
          // Email Service takes only https unsubscribe links, so local (http) ones are left off.
          ...(row.unsubscribe_url?.startsWith('https://') ? {
            'List-Unsubscribe': `<${row.unsubscribe_url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
          } : {})
        };
        sent = await env.COMMISSION_EMAIL.send({
          to: row.to_email,
          from: { email: env.COMMISSION_FROM_EMAIL, name: env.COMMISSION_FROM_NAME || 'Jonathan Mann' },
          ...(env.COMMISSION_REPLY_TO ? { replyTo: env.COMMISSION_REPLY_TO } : {}),
          subject: row.subject,
          text: row.text,
          html: row.html,
          ...(Object.keys(headers).length ? { headers } : {})
        });
      }
      const messageId = sent?.messageId ?? null;
      await db.prepare('UPDATE outbox SET sent_at = ?, message_id = ? WHERE id = ?').bind(at, messageId, row.id).run();
      queries++;
      // The first of theirs to go starts the conversation. Gmail's ids aren't Message-IDs.
      if (request && !inReplyTo && messageId?.startsWith('<')) {
        await db.prepare('UPDATE requests SET thread_message_id = ? WHERE id = ? AND thread_message_id IS NULL').bind(messageId, row.request_id).run();
        queries++;
      }
      result.sent++;
      if (!viaGmail) outage = 0;
    } catch (error) {
      // Only the code is kept, never the message: it can quote the address or the body.
      const code = typeof error?.code === 'string' ? error.code.slice(0, 64) : 'unknown';
      console.log('commission email', row.kind, row.id, code);
      queries++;
      if (STOP.has(code) || GMAIL_DOWN.has(code)) {
        await db.prepare('UPDATE outbox SET claimed_at = NULL, last_error = ? WHERE id = ?').bind(code, row.id).run();
        if (GMAIL_DOWN.has(code)) {
          gmailDown = code;
          continue;
        }
        result.stopped = true;
        break;
      }
      const attempts = row.attempts + 1;
      const failed = PERMANENT.has(code) || attempts >= OUTBOX_MAX_ATTEMPTS;
      await db.prepare(`UPDATE outbox SET attempts = ?, last_error = ?, claimed_at = NULL, failed_at = ? WHERE id = ?`)
        .bind(attempts, code, failed ? at : null, row.id).run();
      if (failed) result.failed++;
      if (viaGmail) continue;
      outage = code === 'E_INTERNAL_SERVER_ERROR' ? outage + 1 : 0;
      if (outage >= OUTAGE_AFTER) {
        result.stopped = true;
        break;
      }
    }
  }
  return result;
}
