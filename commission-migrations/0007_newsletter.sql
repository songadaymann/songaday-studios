-- songaday.studio/newsletter (newsletter.mjs): Jonathan's own mailing list. It lives in the
-- commissions database because that's the one D1 database the Worker already has for people's
-- addresses, and one more database is one more thing to set up. No IP addresses are stored: the
-- sign-up rate limit counts them without keeping them (NEWSLETTER_LIMIT in wrangler.jsonc).

-- Everyone who has signed up. An address is here once, lowercased and trimmed. Double opt-in:
-- 'pending' until they press Confirm on the page their email links to, then 'subscribed'.
-- 'bounced' and 'complained' come from Amazon SES (via SNS) and are never mailed again, even if
-- the address signs up once more. The token is in every confirm and unsubscribe link: 32
-- random bytes, base64url. It never changes, so the unsubscribe link in every email the address
-- was ever sent keeps working, even after unsubscribing and signing up again.
CREATE TABLE newsletter_subscribers (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'subscribed', 'unsubscribed', 'bounced', 'complained')),
  token TEXT NOT NULL UNIQUE,
  source TEXT,                              -- where they signed up ('web', or a short page name)
  created_at TEXT NOT NULL,
  confirm_sent_at TEXT,                     -- the last confirmation email; a pending link lasts 7 days from it
  confirm_sends INTEGER NOT NULL DEFAULT 0, -- confirmation emails sent for this token, capped
  confirmed_at TEXT,
  unsubscribed_at TEXT,
  stopped_at TEXT                           -- when SES reported a hard bounce or a complaint
);
CREATE INDEX newsletter_subscribers_status ON newsletter_subscribers (status);
-- For the daily cap on confirmation emails across the whole list (NEWSLETTER_CONFIRM_DAILY_MAX).
CREATE INDEX newsletter_subscribers_confirm_sent ON newsletter_subscribers (confirm_sent_at);

-- What Jonathan writes. A draft is his alone; once he presses Send it's 'sending', its web
-- page (/newsletter/<slug>) goes up, and the cron sends it; 'sent' once nothing is left.
CREATE TABLE newsletter_issues (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL DEFAULT '',       -- plain text: paragraphs, links, **bold**
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sending', 'sent')),
  created_at TEXT NOT NULL,
  updated_at TEXT,
  send_started_at TEXT,
  sent_at TEXT,
  recipient_count INTEGER
);

-- One row per issue and address, made when Send is pressed. The cron claims rows by setting
-- 'sending' with claimed_at (a lease) and its own claim_id, in one statement, so two overlapping
-- runs never send the same one; a run that died leaves rows a later run can claim once the lease
-- is over.
CREATE TABLE newsletter_deliveries (
  issue_id INTEGER NOT NULL REFERENCES newsletter_issues (id),
  subscriber_id INTEGER NOT NULL REFERENCES newsletter_subscribers (id),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  claim_id TEXT,                            -- the run that holds the lease
  ses_message_id TEXT,
  last_error TEXT,                          -- an error code only, never a message that could quote an address
  sent_at TEXT,
  PRIMARY KEY (issue_id, subscriber_id)
);
CREATE INDEX newsletter_deliveries_queue ON newsletter_deliveries (status, issue_id);
