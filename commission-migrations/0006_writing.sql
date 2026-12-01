-- Writing the song: the admin's Write page (/commission/admin/<id>/write), two documents side by
-- side, the way Jonathan writes in TextEdit. On the left, everything they told him, which he
-- deletes from as he uses it; on the right, the working lyrics. "Final lyrics" keeps a copy of
-- the right one. Only the admin reads any of this: the buyer's pages never do, and opening the
-- page emails nobody. Delete for good blanks it with the rest.
ALTER TABLE requests ADD COLUMN work_notes TEXT;                      -- the left one; null until first saved (it starts as their answers)
ALTER TABLE requests ADD COLUMN work_lyrics TEXT NOT NULL DEFAULT ''; -- the right one; starts blank
ALTER TABLE requests ADD COLUMN work_saved_at TEXT;
ALTER TABLE requests ADD COLUMN final_lyrics TEXT;                    -- what "Final lyrics" kept, the latest press
ALTER TABLE requests ADD COLUMN final_at TEXT;
