-- Additive metadata table for Partypark's single-phase compressed-photo queue.
-- This does not modify or delete existing cloud photo rows or Drive files.
CREATE TABLE IF NOT EXISTS pending_photos (
  photo_id TEXT PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  device_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  captured_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_photos_owner_device
  ON pending_photos(owner_uid, device_id, captured_at);

CREATE INDEX IF NOT EXISTS idx_pending_photos_device_updated
  ON pending_photos(device_id, updated_at);
