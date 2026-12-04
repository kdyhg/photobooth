-- School Photobooth ("우리의 네컷") — Migration 002: Google Drive primary archive & festival ops stats
-- Additive and idempotent: safe to run multiple times after 001_photobooth.sql.
-- Preserves all existing rows, 24h pickup TTLs, private bucket settings, and RLS lockdown.

ALTER TABLE public.booth_photos
  ADD COLUMN IF NOT EXISTS photo_bytes BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS video_bytes BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS photo_storage TEXT NOT NULL DEFAULT 'supabase',
  ADD COLUMN IF NOT EXISTS video_storage TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS photo_drive_id TEXT,
  ADD COLUMN IF NOT EXISTS video_drive_id TEXT,
  ADD COLUMN IF NOT EXISTS archive_status TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS archive_error TEXT,
  ADD COLUMN IF NOT EXISTS archive_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS archive_lease_until BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS archived_at BIGINT,
  ADD COLUMN IF NOT EXISTS download_photo_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS download_video_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS booth_photos_archive_idx
  ON public.booth_photos (archive_status, expires_at);

CREATE INDEX IF NOT EXISTS booth_photos_created_at_idx
  ON public.booth_photos (created_at DESC);

-- Re-assert strict RLS and server-only privileges.
ALTER TABLE public.booth_photos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booth_photos FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.booth_photos TO service_role;
