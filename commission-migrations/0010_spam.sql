-- Spam (2026-12-09). The admin's Spam button takes a request out of the line with no email to
-- the address that sent it: it's cancelled by Jonathan, and spam_from keeps where it was (held,
-- in line or being written), so Not spam puts it back there. A spam request gets no buyer email
-- while it's marked, has a tab of its own, and is deleted for good after SPAM_KEEP_DAYS.
ALTER TABLE requests ADD COLUMN spam_from TEXT CHECK (spam_from IN ('held', 'requested', 'writing'));
