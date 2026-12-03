CREATE TABLE IF NOT EXISTS videos (
  video_id TEXT PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  device_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  captured_at INTEGER NOT NULL DEFAULT 0,
  location TEXT NOT NULL DEFAULT '',
  preview_drive_file_id TEXT,
  drive_file_id TEXT,
  mime_type TEXT,
  status TEXT NOT NULL DEFAULT 'listed',
  uploaded_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  uploaded_at INTEGER
);
CREATE TABLE IF NOT EXISTS video_commands (
  command_id TEXT PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  device_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  applied_at INTEGER
);
CREATE TABLE IF NOT EXISTS video_upload_sessions (
  session_id TEXT PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  device_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  drive_session_url TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_videos_device ON videos(owner_uid, device_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_video_commands_device ON video_commands(device_id, status, created_at);
