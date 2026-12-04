-- One conversation per song (2026-12-04). Every email to a buyer about one song shares one
-- subject, and every email after the first is marked as a reply to it (In-Reply-To and
-- References), so their mail app keeps them together, and the conversation they started by
-- replying to the first is where the song arrives. Mail that has landed in a conversation they
-- replied to is also less likely to be called junk (2026-12-03: a delivery email to Hotmail was
-- accepted and never seen).
ALTER TABLE requests ADD COLUMN thread_subject TEXT;     -- set when the request comes in: "Your song for Minnie"
ALTER TABLE requests ADD COLUMN thread_message_id TEXT;  -- the Message-ID of the first email that went out, <...@songaday.studio>

-- Requests from before: their conversation is the first email they actually got, as they got it
-- (an early subject can carry a request number; changing it now would split the conversation).
UPDATE requests SET
  thread_subject = (SELECT subject FROM outbox o WHERE o.request_id = requests.id
    AND o.sent_at IS NOT NULL AND o.message_id IS NOT NULL ORDER BY o.id LIMIT 1),
  thread_message_id = (SELECT message_id FROM outbox o WHERE o.request_id = requests.id
    AND o.sent_at IS NOT NULL AND o.message_id IS NOT NULL ORDER BY o.id LIMIT 1);
