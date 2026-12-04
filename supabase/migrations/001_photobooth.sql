-- School Photobooth ("우리의 네컷") — Free-tier Supabase schema & private storage setup
-- Safe to run multiple times (idempotent) in Supabase Dashboard -> SQL Editor.
-- All tables enable RLS with NO anon/authenticated access: only the server-side
-- SUPABASE_SECRET_KEY (or legacy service_role key) can read or write data.

-- 1. Private Storage bucket for finished PNG photos & silent timelapse videos (max 12 MB/file)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'photobooth',
  'photobooth',
  false,
  12582912,
  ARRAY['image/png', 'video/mp4', 'video/webm']
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = 12582912,
    allowed_mime_types = ARRAY['image/png', 'video/mp4', 'video/webm'];

-- 2. Photo & timelapse metadata (24h TTL enforced by server + bounded background cleanup)
CREATE TABLE IF NOT EXISTS public.booth_photos (
  id TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  video_status TEXT NOT NULL DEFAULT 'none',
  video_content_type TEXT
);

CREATE INDEX IF NOT EXISTS booth_photos_expires_at_idx
  ON public.booth_photos (expires_at);

ALTER TABLE public.booth_photos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booth_photos FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.booth_photos TO service_role;

-- 3. WebRTC remote-camera signaling state (atomic insert + ETag optimistic concurrency)
CREATE TABLE IF NOT EXISTS public.booth_signals (
  key TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  data JSONB NOT NULL,
  etag TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS booth_signals_expires_at_idx
  ON public.booth_signals (expires_at);

CREATE INDEX IF NOT EXISTS booth_signals_room_id_idx
  ON public.booth_signals (room_id);

ALTER TABLE public.booth_signals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.booth_signals FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.booth_signals TO service_role;
