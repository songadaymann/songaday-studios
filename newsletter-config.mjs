// songaday.studio/newsletter: shared settings. The public routes (newsletter.mjs), the admin and the
// sending cron all read these, so they can't disagree. See README.md, "Newsletter".

export const NEWSLETTER_SIGNUP_COPY = 'Get very very occasional emails from me about new games, plugins, apps, and music I’m working on.';

// A confirmation link works for this many days after the last confirmation email.
export const NEWSLETTER_CONFIRM_DAYS = 7;
// Signing up again within this many minutes doesn't send another confirmation email, so the form
// can't be used to flood someone's inbox.
export const NEWSLETTER_RESEND_MINUTES = 10;
// At most this many confirmation emails per link. After that, nothing more goes out until the
// link expires and a new sign-up starts the count again.
export const NEWSLETTER_CONFIRM_MAX_SENDS = 5;
// At most this many addresses get a confirmation email in any 24 hours, across the whole list.
// The limits above are per address and the rate limit is per IP, so without this, someone with
// many IPs and a way past Turnstile could send thousands. Confirmations go out through the same
// Email Service sender as the commission emails (songs@songaday.studio), so a flood would use up
// its quota and hurt its reputation, and payment and place-in-line emails would stop arriving.
// Past the cap, sign-ups are still saved as pending and answered the same way; they get their
// email when they sign up again after the 24 hours. The admin says when the cap is reached.
export const NEWSLETTER_CONFIRM_DAILY_MAX = 300;

// The sign-up, confirm and unsubscribe forms are one address and a button.
export const NEWSLETTER_FORM_MAX_BYTES = 8 * 1024;

// Characters.
export const NEWSLETTER_LIMITS = { email: 254, subject: 200, body: 100_000, slug: 80, source: 40 };

// Issues listed on /newsletter, newest first.
export const NEWSLETTER_ARCHIVE_LIST = 50;

// Words under /newsletter/ that are routes, so no issue can have them as its address.
export const NEWSLETTER_RESERVED_SLUGS = new Set(['subscribe', 'confirm', 'unsubscribe', 'ses-events', 'shell', 'admin']);
// An issue's address: lowercase words joined by hyphens.
export const NEWSLETTER_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Sending an issue (the */5 cron): queued emails sent per run. Amazon SES allows 14 a second by
// default and a Worker run about 1,000 subrequests, so 150 every five minutes is 1,800 an hour,
// well inside both.
export const NEWSLETTER_BATCH = 150;
// SES calls in flight at once within a run.
export const NEWSLETTER_CONCURRENCY = 6;
// SES calls started per second, under SES's default 14 a second with room for the test sends.
export const NEWSLETTER_PER_SECOND = 10;
// Tries per email before it's marked failed.
export const NEWSLETTER_MAX_ATTEMPTS = 3;
// A claimed email not finished after this many minutes (a run that died) can be claimed again.
export const NEWSLETTER_LEASE_MINUTES = 10;
// Deliveries made per statement when Send is pressed (an INSERT ... SELECT over the list, in id
// order), so no one statement runs long against D1's time limit on a big list.
export const NEWSLETTER_INSERT_CHUNK = 500;
