-- Photos and videos for a music video (2026-12-08). A buyer who ticked "video" can send them from
-- their song page, in 16 MiB pieces that R2 puts back together (a multipart upload). They wait in
-- the private bucket only until Jonathan's Mac checks in (commission-sync.mjs, every 5 minutes
-- while it's on), downloads them into that song's Dropbox folder and has them deleted here. The
-- Mac deletes its copies 10 days after the later of the due date and the video going out.
CREATE TABLE uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,           -- no foreign key: after Delete for good the row stays, state 'erase',
                                         -- until the Mac has deleted its copy
  r2_key TEXT NOT NULL UNIQUE,           -- uploads/<request id>/<32 hex>
  upload_id TEXT,                        -- R2's multipart upload id, while it's being sent
  name TEXT NOT NULL,                    -- the file's name as they had it, cleaned
  size INTEGER NOT NULL,                 -- what they said at the start; the real size once it's in
  type TEXT NOT NULL DEFAULT '',         -- what its contents are (sniffMedia), once it's in
  state TEXT NOT NULL DEFAULT 'uploading'
    CHECK (state IN ('uploading', 'ready', 'pulled', 'refused', 'erase')),
  created_at TEXT NOT NULL,
  uploaded_at TEXT,                      -- in R2 and checked
  pulled_at TEXT,                        -- on the Mac, and deleted from R2
  cleared_at TEXT                        -- deleted from the Mac too
);

CREATE INDEX uploads_by_request ON uploads (request_id, id);
CREATE INDEX uploads_by_state ON uploads (state, created_at);

ALTER TABLE requests ADD COLUMN video_at TEXT;  -- when a video link was first saved: the video went out
ALTER TABLE requests ADD COLUMN folder TEXT;    -- the song's Dropbox folder, as the Mac reports it, under WORK/Personal

-- The Mac's last check-in, so the admin and the daily summary can tell when it has stopped.
CREATE TABLE sync_checkin (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at TEXT NOT NULL
);
