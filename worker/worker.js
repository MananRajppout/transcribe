// ============================================================================
// TRANSCRIBE WORKER (v2 — with smart chunking)
//
// PIPELINE:
//   1. Poll Supabase for jobs in `pending` status
//   2. ANALYZE: get signed URL, probe duration with ffprobe
//   3. DECIDE PATH:
//        a. Small file (<= SINGLE_SHOT_LIMIT_MB and <= 2GB) → single-shot URL mode
//        b. Large file → DOWNLOAD → CHUNK → PARALLEL transcribe → STITCH
//   4. Write transcript + SRT + JSON back to Supabase
//   5. Cleanup local temp files
//
// Why two paths? URL mode is simplest and zero local disk. Chunking is needed
// for files > 2GB (Deepgram URL limit) and gives better progress + parallelism.
// ============================================================================

import { createClient } from "@supabase/supabase-js";
import { unlink } from "node:fs/promises";
import path from "node:path";
import "dotenv/config";

import {
    probeAudio, downloadToFile, chunkAudio,
    makeTempDir, cleanupDir, ensureFfmpeg
} from "./audio-utils.js";

import {
    makeDeepgram, transcribeUrl, transcribeChunksParallel, stitchChunks, buildSRT
} from "./transcribe.js";

// ----------------------------------------------------------------------------
// CONFIG
// ----------------------------------------------------------------------------
const {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    DEEPGRAM_API_KEY,

    POLL_INTERVAL_MS         = 5000,
    JOB_CONCURRENCY          = 2,        // jobs in parallel
    CHUNK_CONCURRENCY        = 4,        // chunks per job in parallel
    CHUNK_SECONDS            = 600,      // 10-min chunks
    SINGLE_SHOT_LIMIT_MB     = 200,      // <= this, send URL straight to Deepgram
    DELETE_AUDIO_AFTER_HOURS = 48,
    TEMP_DIR_PREFIX          = "transcribe-job",
    STORAGE_BUCKET           = "transcribe"
} = process.env;

const cfg = {
    POLL_INTERVAL_MS:         Number(POLL_INTERVAL_MS),
    JOB_CONCURRENCY:          Number(JOB_CONCURRENCY),
    CHUNK_CONCURRENCY:        Number(CHUNK_CONCURRENCY),
    CHUNK_SECONDS:            Number(CHUNK_SECONDS),
    SINGLE_SHOT_LIMIT_MB:     Number(SINGLE_SHOT_LIMIT_MB),
    DELETE_AUDIO_AFTER_HOURS: Number(DELETE_AUDIO_AFTER_HOURS)
};

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !DEEPGRAM_API_KEY) {
    console.error("Missing env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DEEPGRAM_API_KEY");
    process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false }
});
const dg = makeDeepgram(DEEPGRAM_API_KEY);

const COST_PER_MINUTE = 0.0043;  // Deepgram Nova-3
const inflight = new Set();

// ----------------------------------------------------------------------------
// updateJob — convenience wrapper for status updates
// ----------------------------------------------------------------------------
async function updateJob(id, patch) {
    const { error } = await supabase.from("jobs").update(patch).eq("id", id);
    if (error) console.error(`[${id.slice(0, 8)}] update error:`, error.message);
}

// ----------------------------------------------------------------------------
// PROCESS ONE JOB
// ----------------------------------------------------------------------------
async function processJob(job) {
    const id = job.id;
    const tag = `[${id.slice(0, 8)}]`;
    const log = (...a) => console.log(tag, ...a);

    let tempDir = null;
    let downloadedPath = null;

    try {
        log(`▶ ${job.filename} (${(job.file_size_bytes / 1024 / 1024).toFixed(1)} MB)`);

        // ----------- STAGE 1: ANALYZE -----------
        await updateJob(id, {
            status: "analyzing",
            progress: 2,
            stage_message: "Analyzing audio...",
            started_at: new Date().toISOString()
        });

        const { data: urlData, error: urlErr } = await supabase
            .storage.from(STORAGE_BUCKET)
            .createSignedUrl(job.file_path, 6 * 3600);  // 6h — enough for big jobs
        if (urlErr) throw new Error(`Signed URL error: ${urlErr.message}`);
        const signedUrl = urlData.signedUrl;

        const fileSizeMB = job.file_size_bytes / 1024 / 1024;
        const useChunking = fileSizeMB > cfg.SINGLE_SHOT_LIMIT_MB;

        // ============================================================
        // PATH A: SINGLE-SHOT URL MODE (small file)
        // ============================================================
        if (!useChunking) {
            log("→ single-shot URL mode");
            await updateJob(id, {
                status: "transcribing",
                progress: 15,
                stage_message: "Sending to Deepgram...",
                chunk_count: 0
            });

            const result = await transcribeUrl(dg, signedUrl);
            const alt = result.results?.channels?.[0]?.alternatives?.[0];
            if (!alt) throw new Error("No transcript in Deepgram response");

            const transcript = alt.transcript || "";
            const duration = result.metadata?.duration || 0;
            const srt = buildSRT(alt.words || []);
            const cost = (duration / 60) * COST_PER_MINUTE;

            await updateJob(id, {
                status: "completed",
                progress: 100,
                stage_message: "Done.",
                transcript,
                transcript_json: result,
                srt_content: srt,
                duration_sec: duration,
                cost_usd: cost,
                completed_at: new Date().toISOString()
            });

            log(`✓ Done (single-shot). ${duration.toFixed(0)}s, $${cost.toFixed(4)}`);
            return;
        }

        // ============================================================
        // PATH B: CHUNKED MODE (big file)
        // ============================================================
        log(`→ chunked mode (>${cfg.SINGLE_SHOT_LIMIT_MB} MB)`);

        tempDir = await makeTempDir(TEMP_DIR_PREFIX);
        downloadedPath = path.join(tempDir, "source" + path.extname(job.filename));

        // ---- 1. Download to local disk (streaming, no full memory buffer) ----
        await updateJob(id, {
            status: "analyzing",
            progress: 5,
            stage_message: "Downloading audio to worker..."
        });

        await downloadToFile(signedUrl, downloadedPath, (received, total) => {
            if (!total) return;
            // Map 5-15% range to download progress
            const pct = 5 + Math.round((received / total) * 10);
            // Throttle DB updates: only on every 5% jump
            if (!processJob._lastDownloadPct || pct - processJob._lastDownloadPct >= 5) {
                processJob._lastDownloadPct = pct;
                updateJob(id, {
                    progress: pct,
                    stage_message: `Downloading... ${Math.round((received / total) * 100)}%`
                });
            }
        });
        processJob._lastDownloadPct = 0;

        // ---- 2. Probe ----
        const probe = await probeAudio(downloadedPath);
        log(`probe: ${probe.duration.toFixed(0)}s, ${probe.codec}, ${probe.bitrate} bps`);

        // ---- 3. Chunk with ffmpeg ----
        await updateJob(id, {
            status: "chunking",
            progress: 18,
            stage_message: "Splitting audio into chunks..."
        });

        const chunkDir = path.join(tempDir, "chunks");
        const chunks = await chunkAudio(
            downloadedPath, chunkDir, cfg.CHUNK_SECONDS,
            (pct) => {
                // Map ffmpeg 0-100% to overall 18-35% range
                const overall = 18 + Math.round((pct / 100) * 17);
                updateJob(id, {
                    progress: overall,
                    stage_message: `Chunking... ${pct}%`
                });
            }
        );

        log(`chunked into ${chunks.length} segments`);

        // Free up source file — we have chunks now
        try { await unlink(downloadedPath); downloadedPath = null; } catch {}

        // ---- 4. Parallel transcription ----
        await updateJob(id, {
            status: "transcribing",
            progress: 38,
            stage_message: `Transcribing 0/${chunks.length} chunks...`,
            chunk_count: chunks.length,
            chunks_done: 0
        });

        const chunkResults = await transcribeChunksParallel(
            dg, chunks, cfg.CHUNK_CONCURRENCY,
            (done, total) => {
                // Map chunk progress to 38-92% range
                const overall = 38 + Math.round((done / total) * 54);
                updateJob(id, {
                    progress: overall,
                    chunks_done: done,
                    stage_message: `Transcribing ${done}/${total} chunks...`
                });
            }
        );

        // ---- 5. Stitch ----
        await updateJob(id, {
            status: "stitching",
            progress: 94,
            stage_message: "Combining transcripts..."
        });

        const stitched = stitchChunks(chunkResults);
        const srt = buildSRT(stitched.words);
        const duration = probe.duration;
        const cost = (duration / 60) * COST_PER_MINUTE;

        // Synthesize a Deepgram-shaped result for download/replay
        const combinedJson = {
            metadata: { duration, channels: 1, model: "nova-3-chunked" },
            chunks: chunkResults.map(({ chunk, result }) => ({
                index: chunk.index,
                start: chunk.startSec,
                end:   chunk.endSec,
                deepgram_result: result
            })),
            results: {
                channels: [{
                    alternatives: [{
                        transcript: stitched.transcript,
                        words:      stitched.words
                    }]
                }]
            }
        };

        await updateJob(id, {
            status: "completed",
            progress: 100,
            stage_message: "Done.",
            transcript:      stitched.transcript,
            transcript_json: combinedJson,
            srt_content:     srt,
            duration_sec:    duration,
            cost_usd:        cost,
            completed_at:    new Date().toISOString()
        });

        log(`✓ Done (chunked, ${chunks.length} parts). ${duration.toFixed(0)}s, $${cost.toFixed(4)}`);

    } catch (err) {
        console.error(tag, "FAILED:", err.message);
        await updateJob(id, {
            status: "failed",
            error_message: err.message?.slice(0, 1000) || "Unknown error",
            stage_message: null,
            completed_at: new Date().toISOString()
        });
    } finally {
        // Cleanup local temp files no matter what
        if (tempDir) await cleanupDir(tempDir);
        inflight.delete(id);
    }
}

// ----------------------------------------------------------------------------
// POLL LOOP
// ----------------------------------------------------------------------------
async function pollOnce() {
    const slots = cfg.JOB_CONCURRENCY - inflight.size;
    if (slots <= 0) return;

    const { data, error } = await supabase
        .from("jobs")
        .select("*")
        .eq("status", "pending")
        .order("created_at", { ascending: true })
        .limit(slots);

    if (error) { console.error("poll:", error.message); return; }

    for (const job of data || []) {
        if (inflight.has(job.id)) continue;
        inflight.add(job.id);
        processJob(job);  // intentionally not awaited
    }
}

// ----------------------------------------------------------------------------
// CLEANUP — auto-delete old audio files (transcripts kept forever)
// ----------------------------------------------------------------------------
async function cleanupOldAudio() {
    try {
        const cutoff = new Date(
            Date.now() - cfg.DELETE_AUDIO_AFTER_HOURS * 3600 * 1000
        ).toISOString();

        const { data: oldJobs } = await supabase
            .from("jobs")
            .select("id, file_path")
            .eq("status", "completed")
            .lt("completed_at", cutoff)
            .not("file_path", "is", null);

        if (!oldJobs?.length) return;

        const paths = oldJobs.map(j => j.file_path);
        console.log(`[cleanup] Removing ${paths.length} old audio files...`);

        const { error } = await supabase.storage.from(STORAGE_BUCKET).remove(paths);
        if (error) { console.error("[cleanup]", error.message); return; }

        await supabase
            .from("jobs")
            .update({ file_path: null })
            .in("id", oldJobs.map(j => j.id));

        console.log(`[cleanup] ✓ ${paths.length} files removed.`);
    } catch (err) {
        console.error("[cleanup] error:", err.message);
    }
}

// ----------------------------------------------------------------------------
// STARTUP
// ----------------------------------------------------------------------------
console.log("─".repeat(64));
console.log("Transcribe Worker v2 (chunking-aware) starting...");
console.log(`  Supabase:           ${SUPABASE_URL}`);
console.log(`  Job concurrency:    ${cfg.JOB_CONCURRENCY}`);
console.log(`  Chunk concurrency:  ${cfg.CHUNK_CONCURRENCY} per job`);
console.log(`  Chunk length:       ${cfg.CHUNK_SECONDS}s (${(cfg.CHUNK_SECONDS / 60).toFixed(0)} min)`);
console.log(`  Single-shot limit:  ${cfg.SINGLE_SHOT_LIMIT_MB} MB`);
console.log(`  Audio cleanup:      after ${cfg.DELETE_AUDIO_AFTER_HOURS}h`);
console.log("─".repeat(64));

// Verify ffmpeg is installed
if (!(await ensureFfmpeg())) {
    console.error("✗ ffmpeg / ffprobe not found on PATH.");
    console.error("  Install: sudo apt update && sudo apt install -y ffmpeg");
    process.exit(1);
}
console.log("✓ ffmpeg + ffprobe available");

// Reset stuck jobs from a previous crash
const { count: resetCount } = await supabase
    .from("jobs")
    .update({ status: "pending", progress: 0, stage_message: null })
    .in("status", ["analyzing", "chunking", "transcribing", "stitching"])
    .select("*", { count: "exact", head: true });

if (resetCount) console.log(`  Reset ${resetCount} stuck jobs back to pending.`);

setInterval(pollOnce,         cfg.POLL_INTERVAL_MS);
setInterval(cleanupOldAudio,  60 * 60 * 1000);
pollOnce();
cleanupOldAudio();

process.on("SIGINT",  () => { console.log("\nShutdown..."); process.exit(0); });
process.on("SIGTERM", () => { console.log("\nShutdown..."); process.exit(0); });
