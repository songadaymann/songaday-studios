// Sending an issue of the newsletter to the list. No queue service: when Jonathan presses Send
// in the admin (newsletter-admin.mjs), queueIssue makes one newsletter_deliveries row for every
// subscribed address and the issue becomes 'sending'. The */5 cron (worker.mjs) then calls
// runNewsletterSending, which sends up to NEWSLETTER_BATCH of those rows through Amazon SES
// (ses.mjs) each run, and marks the issue 'sent' once none are left.
//
// Two runs can overlap (a slow run and the next cron, or wrangler's test trigger), so a run
// claims its rows in one UPDATE that sets its own claim_id and a lease time; the other run's
// UPDATE can't take them. A run that dies leaves rows in 'sending'; once the lease is over
// (NEWSLETTER_LEASE_MINUTES) a later run takes them again. That's the one case where someone
// could get an issue twice (SES took it, then the run died before writing it down), which is
// better than never.
import { randomHex } from './commission-core.mjs';
import {
  NEWSLETTER_BATCH, NEWSLETTER_CONCURRENCY, NEWSLETTER_INSERT_CHUNK, NEWSLETTER_LEASE_MINUTES, NEWSLETTER_MAX_ATTEMPTS,
  NEWSLETTER_PER_SECOND
} from './newsletter-config.mjs';
import { NewsletterConfigError, newsletterSendProblem, renderIssueEmail } from './newsletter-email.mjs';
import { formatAddress, sendEmail, sesConfigured } from './ses.mjs';
import { missingTable } from './newsletter.mjs';

// Why nothing can go to the list yet, in words for the admin: every problem, or [].
export function sendProblems(env) {
  const problems = [];
  const postal = newsletterSendProblem(env);
  if (postal) problems.push(postal);
  if (!sesConfigured(env)) {
    problems.push('Amazon SES isn’t set up: AWS_SES_REGION in wrangler.jsonc, and the secrets AWS_SES_ACCESS_KEY_ID and AWS_SES_SECRET_ACCESS_KEY.');
  }
  if (!String(env.NEWSLETTER_FROM_EMAIL ?? '').trim()) problems.push('Set NEWSLETTER_FROM_EMAIL in wrangler.jsonc (an address on the domain verified in SES).');
  return problems;
}

// The From line every issue carries.
export const newsletterFrom = (env) => formatAddress(env.NEWSLETTER_FROM_NAME || 'Jonathan Mann', String(env.NEWSLETTER_FROM_EMAIL ?? '').trim());

// What SES said, short and without its message: SES's messages can quote the address.
const errorCode = (error) => String(error ?? 'unknown').split(':')[0].trim().slice(0, 100) || 'unknown';

export const subscribedCount = (db) => db.prepare("SELECT COUNT(*) AS count FROM newsletter_subscribers WHERE status = 'subscribed'").first('count');

// Starts sending a draft: a delivery for every subscribed address, then the issue is 'sending'.
// The rows go in before the issue changes, in id ranges of NEWSLETTER_INSERT_CHUNK, so a run
// that dies partway leaves a draft that the next press of Send finishes (INSERT OR IGNORE), and
// two presses at once make each row once and change the issue once.
// Returns { ok: true, count }, { already: true } or { problem }.
export async function queueIssue(env, issueId, { now = new Date() } = {}) {
  const db = env.COMMISSIONS_DB;
  const problems = sendProblems(env);
  if (problems.length) return { problem: problems.join(' ') };
  const issue = await db.prepare('SELECT id, status FROM newsletter_issues WHERE id = ?').bind(issueId).first();
  if (!issue) return { problem: 'There’s no email with that number.' };
  if (issue.status !== 'draft') return { already: true };
  if (!(await subscribedCount(db))) return { problem: 'Nobody has confirmed a sign-up yet, so there’s nobody to send to.' };

  const top = (await db.prepare("SELECT MAX(id) AS top FROM newsletter_subscribers WHERE status = 'subscribed'").first('top')) ?? 0;
  for (let low = 0; low < top; low += NEWSLETTER_INSERT_CHUNK) {
    await db.prepare(`INSERT OR IGNORE INTO newsletter_deliveries (issue_id, subscriber_id)
      SELECT ?, id FROM newsletter_subscribers WHERE status = 'subscribed' AND id > ? AND id <= ?
        AND (SELECT status FROM newsletter_issues WHERE id = ?) = 'draft'`)
      .bind(issueId, low, low + NEWSLETTER_INSERT_CHUNK, issueId).run();
  }
  const at = now.toISOString();
  const started = await db.prepare(`UPDATE newsletter_issues SET status = 'sending', send_started_at = ?, updated_at = ?,
      recipient_count = (SELECT COUNT(*) FROM newsletter_deliveries WHERE issue_id = ?)
    WHERE id = ? AND status = 'draft' RETURNING recipient_count`).bind(at, at, issueId, issueId).first();
  if (!started) return { already: true };
  console.log('newsletter sending', issueId, started.recipient_count);
  return { ok: true, count: started.recipient_count };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One run of the sender. Options are for tests: a fetch for SES, the time, the batch size and
// the pace. Returns what it did: { claimed, sent, failed, retry, skipped, stopped, finished }.
export async function runNewsletterSending(env, {
  now = new Date(), fetch, batch = NEWSLETTER_BATCH, perSecond = NEWSLETTER_PER_SECOND, concurrency = NEWSLETTER_CONCURRENCY
} = {}) {
  const summary = { claimed: 0, sent: 0, failed: 0, retry: 0, skipped: 0, stopped: null, finished: [] };
  const db = env.COMMISSIONS_DB;
  if (!db) return summary;
  let sending;
  try {
    sending = await db.prepare("SELECT COUNT(*) AS count FROM newsletter_issues WHERE status = 'sending'").first('count');
  } catch (error) {
    // Deployed before migration 0007 was applied: nothing to send, and nothing to log every
    // five minutes either.
    if (missingTable(error)) return summary;
    throw error;
  }
  if (!sending) return summary;
  const problems = sendProblems(env);
  if (problems.length) {
    // The rows wait; the admin says what's missing.
    console.log('newsletter sending waits', problems.length);
    summary.stopped = problems.join(' ');
    return summary;
  }

  const at = now.toISOString();
  const leaseOver = new Date(now.getTime() - NEWSLETTER_LEASE_MINUTES * 60_000).toISOString();
  // A row a dead run left behind with no tries left fails rather than going round again.
  await db.prepare(`UPDATE newsletter_deliveries SET status = 'failed', last_error = 'lease ran out', claim_id = NULL
    WHERE status = 'sending' AND claimed_at < ? AND attempts >= ?`).bind(leaseOver, NEWSLETTER_MAX_ATTEMPTS).run();

  const claim = randomHex(16);
  const { results: claimedRows } = await db.prepare(`UPDATE newsletter_deliveries
    SET status = 'sending', claimed_at = ?, claim_id = ?, attempts = attempts + 1
    WHERE rowid IN (SELECT d.rowid FROM newsletter_deliveries d JOIN newsletter_issues i ON i.id = d.issue_id
      WHERE i.status = 'sending' AND (d.status = 'queued' OR (d.status = 'sending' AND d.claimed_at < ?))
      ORDER BY d.issue_id, d.subscriber_id LIMIT ?)
    RETURNING issue_id`).bind(at, claim, leaseOver, batch).all();
  summary.claimed = claimedRows.length;

  if (claimedRows.length) {
    const { results: rows } = await db.prepare(`SELECT d.issue_id, d.subscriber_id, d.attempts, s.email, s.status AS subscriber_status, s.token
      FROM newsletter_deliveries d JOIN newsletter_subscribers s ON s.id = d.subscriber_id
      WHERE d.claim_id = ? AND d.status = 'sending' ORDER BY d.issue_id, d.subscriber_id`).bind(claim).all();
    const { results: issueRows } = await db.prepare(`SELECT id, slug, subject, body_text FROM newsletter_issues
      WHERE id IN (SELECT DISTINCT issue_id FROM newsletter_deliveries WHERE claim_id = ?)`).bind(claim).all();
    const issues = new Map(issueRows.map((issue) => [issue.id, issue]));
    const from = newsletterFrom(env);
    const replyTo = String(env.COMMISSION_REPLY_TO ?? '').trim() || undefined;

    // Only this run's claim is written: a row another run took after our lease ran out is theirs.
    const finish = (row, status, { messageId = null, error = null } = {}) => db.prepare(`UPDATE newsletter_deliveries
      SET status = ?, ses_message_id = COALESCE(?, ses_message_id), last_error = ?, sent_at = ?, claim_id = NULL
      WHERE issue_id = ? AND subscriber_id = ? AND claim_id = ?`)
      .bind(status, messageId, error, status === 'sent' ? new Date().toISOString() : null, row.issue_id, row.subscriber_id, claim).run();

    // SES allows 14 a second by default: starts are spaced out, a few in flight at once.
    const gap = perSecond > 0 && Number.isFinite(perSecond) ? 1000 / perSecond : 0;
    let nextStart = Date.now();
    const pace = async () => {
      const slot = Math.max(nextStart, Date.now());
      nextStart = slot + gap;
      if (slot > Date.now()) await sleep(slot - Date.now());
    };

    let next = 0;
    const work = async () => {
      while (!summary.stopped && next < rows.length) {
        const row = rows[next++];
        // Unsubscribed, bounced or complained since Send was pressed: not mailed.
        if (row.subscriber_status !== 'subscribed') {
          await finish(row, 'skipped');
          summary.skipped++;
          continue;
        }
        let message;
        try {
          message = renderIssueEmail(env, issues.get(row.issue_id), row);
        } catch (error) {
          if (!(error instanceof NewsletterConfigError)) throw error;
          summary.stopped = error.message;
          break;
        }
        await pace();
        const outcome = await sendEmail(env, {
          to: row.email, from, replyTo, subject: message.subject, text: message.text, html: message.html, headers: message.headers
        }, { fetch });
        if (outcome.ok) {
          await finish(row, 'sent', { messageId: outcome.messageId });
          summary.sent++;
        } else if (outcome.stop) {
          // Paused account, bad keys, unverified domain: every address would fail the same way.
          // This row goes back with the rest, its try not counted.
          summary.stopped = errorCode(outcome.error);
          await db.prepare(`UPDATE newsletter_deliveries SET status = 'queued', attempts = MAX(attempts - 1, 0), last_error = ?, claim_id = NULL
            WHERE issue_id = ? AND subscriber_id = ? AND claim_id = ?`).bind(summary.stopped, row.issue_id, row.subscriber_id, claim).run();
        } else if (outcome.retryable && row.attempts < NEWSLETTER_MAX_ATTEMPTS) {
          // Tried again next run, five minutes on.
          await finish(row, 'queued', { error: errorCode(outcome.error) });
          summary.retry++;
        } else {
          await finish(row, 'failed', { error: errorCode(outcome.error) });
          summary.failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, rows.length)) }, work));

    if (summary.stopped) {
      // What this run didn't get to goes back as it was.
      await db.prepare(`UPDATE newsletter_deliveries SET status = 'queued', attempts = MAX(attempts - 1, 0), claim_id = NULL
        WHERE claim_id = ? AND status = 'sending'`).bind(claim).run();
      console.log('newsletter sending stopped', summary.stopped);
    }
  }

  const { results: finished } = await db.prepare(`UPDATE newsletter_issues SET status = 'sent', sent_at = ?
    WHERE status = 'sending' AND NOT EXISTS (SELECT 1 FROM newsletter_deliveries d
      WHERE d.issue_id = newsletter_issues.id AND d.status IN ('queued', 'sending'))
    RETURNING id`).bind(new Date().toISOString()).all();
  summary.finished = finished.map((row) => row.id);
  if (summary.claimed || summary.finished.length) {
    console.log('newsletter run', JSON.stringify({ ...summary, stopped: summary.stopped ? 'yes' : null }));
  }
  return summary;
}
