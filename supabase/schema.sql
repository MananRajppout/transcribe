-- ============================================================================
-- TRANSCRIBE SYSTEM — COMPLETE SCHEMA (v4)
-- One-shot setup with: jobs, folders, saved_searches, all RLS policies,
-- storage bucket policies, and indexes. Safe to re-run.
-- ============================================================================
-- Run this in Supabase Dashboard → SQL Editor → New Query → paste → Run
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- ============================================================================
-- FOLDERS — flat list, one level
-- ============================================================================
CREATE TABLE IF NOT EXISTS folders (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    color       TEXT DEFAULT '#c8412c',  -- accent color for UI
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, name)
);
CREATE INDEX IF NOT EXISTS idx_folders_user ON folders(user_id);

-- ============================================================================
-- JOBS — main transcription records
-- ============================================================================
CREATE TABLE IF NOT EXISTS jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    folder_id       UUID REFERENCES folders(id) ON DELETE SET NULL,

    -- File info
    filename        TEXT NOT NULL,
    file_path       TEXT NOT NULL,
    file_size_bytes BIGINT,
    duration_sec    NUMERIC,

    -- Pipeline status
    status          TEXT NOT NULL DEFAULT 'pending',
    progress        INTEGER DEFAULT 0,
    stage_message   TEXT,
    error_message   TEXT,

    -- Chunking metadata
    chunk_count     INTEGER DEFAULT 0,
    chunks_done     INTEGER DEFAULT 0,

    -- Results
    transcript      TEXT,
    transcript_json JSONB,
    srt_content     TEXT,

    -- Cost tracking
    cost_usd        NUMERIC(10, 4) DEFAULT 0,

    -- Timestamps
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,

    -- User-editable metadata
    title           TEXT,
    tags            TEXT[] DEFAULT '{}',
    notes           TEXT,
    source_device   TEXT,

    CONSTRAINT valid_status CHECK (status IN
        ('pending','analyzing','chunking','transcribing','stitching','completed','failed'))
);

-- Add columns when re-running over an older schema
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS folder_id UUID REFERENCES folders(id) ON DELETE SET NULL;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS stage_message TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS chunk_count INTEGER DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS chunks_done INTEGER DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS tags TEXT[] DEFAULT '{}';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS source_device TEXT;

ALTER TABLE jobs DROP CONSTRAINT IF EXISTS valid_status;
ALTER TABLE jobs ADD CONSTRAINT valid_status CHECK (status IN
    ('pending','analyzing','chunking','transcribing','stitching','completed','failed'));

CREATE INDEX IF NOT EXISTS idx_jobs_user_status     ON jobs(user_id, status);
CREATE INDEX IF NOT EXISTS idx_jobs_user_folder     ON jobs(user_id, folder_id);
CREATE INDEX IF NOT EXISTS idx_jobs_created         ON jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_status_pending  ON jobs(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_jobs_transcript_trgm ON jobs USING gin (transcript gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_jobs_filename_trgm   ON jobs USING gin (filename gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_jobs_title_trgm      ON jobs USING gin (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_jobs_notes_trgm      ON jobs USING gin (notes gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_jobs_tags            ON jobs USING gin (tags);

-- ============================================================================
-- SAVED SEARCHES
-- ============================================================================
CREATE TABLE IF NOT EXISTS saved_searches (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    query      TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_saved_searches_user ON saved_searches(user_id);

-- ============================================================================
-- ROW LEVEL SECURITY
-- ============================================================================
ALTER TABLE folders         ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs            ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_searches  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "folders own"          ON folders;
DROP POLICY IF EXISTS "folders own insert"   ON folders;
DROP POLICY IF EXISTS "folders own update"   ON folders;
DROP POLICY IF EXISTS "folders own delete"   ON folders;
CREATE POLICY "folders own"        ON folders FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "folders own insert" ON folders FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "folders own update" ON folders FOR UPDATE USING (auth.uid() = user_id);
CREATE POLICY "folders own delete" ON folders FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "jobs own"          ON jobs;
DROP POLICY IF EXISTS "jobs own insert"   ON jobs;
DROP POLICY IF EXISTS "jobs own update"   ON jobs;
DROP POLICY IF EXISTS "jobs own delete"   ON jobs;
CREATE POLICY "jobs own"        ON jobs FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "jobs own insert" ON jobs FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "jobs own update" ON jobs FOR UPDATE USING (auth.uid() = user_id);
CREATE POLICY "jobs own delete" ON jobs FOR DELETE USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "ss own"          ON saved_searches;
DROP POLICY IF EXISTS "ss own insert"   ON saved_searches;
DROP POLICY IF EXISTS "ss own delete"   ON saved_searches;
CREATE POLICY "ss own"        ON saved_searches FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "ss own insert" ON saved_searches FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "ss own delete" ON saved_searches FOR DELETE USING (auth.uid() = user_id);

-- ============================================================================
-- STORAGE BUCKET — name "transcribe" (matches your config)
-- ============================================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'transcribe', 'transcribe', false,
    5368709120,  -- 5 GB max per file
    ARRAY[
        'audio/mpeg','audio/mp3','audio/wav','audio/x-wav',
        'audio/mp4','audio/m4a','audio/x-m4a',
        'audio/ogg','audio/webm','audio/flac','audio/aac',
        'audio/amr','audio/3gpp',
        'video/mp4','video/mpeg','video/webm','video/quicktime'
    ]
)
ON CONFLICT (id) DO UPDATE
    SET file_size_limit    = EXCLUDED.file_size_limit,
        allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "audio upload own"   ON storage.objects;
DROP POLICY IF EXISTS "audio read own"     ON storage.objects;
DROP POLICY IF EXISTS "audio delete own"   ON storage.objects;
DROP POLICY IF EXISTS "audio update own"   ON storage.objects;

CREATE POLICY "audio upload own"
    ON storage.objects FOR INSERT
    WITH CHECK (bucket_id = 'transcribe' AND auth.uid()::text = (storage.foldername(name))[1]);
CREATE POLICY "audio read own"
    ON storage.objects FOR SELECT
    USING (bucket_id = 'transcribe' AND auth.uid()::text = (storage.foldername(name))[1]);
CREATE POLICY "audio update own"
    ON storage.objects FOR UPDATE
    USING (bucket_id = 'transcribe' AND auth.uid()::text = (storage.foldername(name))[1]);
CREATE POLICY "audio delete own"
    ON storage.objects FOR DELETE
    USING (bucket_id = 'transcribe' AND auth.uid()::text = (storage.foldername(name))[1]);

-- ============================================================================
-- STATS VIEW
-- ============================================================================
CREATE OR REPLACE VIEW user_stats AS
SELECT
    user_id,
    COUNT(*)                                            AS total_jobs,
    COUNT(*) FILTER (WHERE status = 'completed')        AS completed_jobs,
    COUNT(*) FILTER (WHERE status = 'failed')           AS failed_jobs,
    COUNT(*) FILTER (WHERE status NOT IN ('completed','failed')) AS active_jobs,
    COALESCE(SUM(duration_sec) / 3600, 0)               AS total_hours,
    COALESCE(SUM(cost_usd), 0)                          AS total_cost_usd,
    COALESCE(SUM(file_size_bytes) / 1073741824.0, 0)    AS total_gb_uploaded
FROM jobs
GROUP BY user_id;

SELECT 'Schema v4 installed. Bucket: transcribe. Folders enabled.' AS message;
