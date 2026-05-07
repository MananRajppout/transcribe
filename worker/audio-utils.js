// ============================================================================
// audio-utils.js
// Audio probing + chunking utilities. Uses system `ffmpeg` and `ffprobe`.
// Why not fluent-ffmpeg? Zero deps, full control over args, easier to debug.
// ============================================================================

import { spawn } from "node:child_process";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import os from "node:os";

// ---------------------------------------------------------------------------
// runCommand — spawn a process, capture stdout/stderr, await exit
// ---------------------------------------------------------------------------
function runCommand(cmd, args, { onStderr } = {}) {
    return new Promise((resolve, reject) => {
        const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";

        proc.stdout.on("data", (d) => { stdout += d.toString(); });
        proc.stderr.on("data", (d) => {
            const s = d.toString();
            stderr += s;
            if (onStderr) onStderr(s);
        });

        proc.on("error", reject);
        proc.on("close", (code) => {
            if (code === 0) resolve({ stdout, stderr });
            else reject(new Error(`${cmd} exited with code ${code}\n${stderr.slice(-2000)}`));
        });
    });
}

// ---------------------------------------------------------------------------
// probeAudio — returns { duration, bitrate, codec, sampleRate }
// ---------------------------------------------------------------------------
export async function probeAudio(filePath) {
    const { stdout } = await runCommand("ffprobe", [
        "-v", "error",
        "-show_entries", "format=duration,bit_rate:stream=codec_name,sample_rate,codec_type",
        "-of", "json",
        filePath
    ]);

    const data = JSON.parse(stdout);
    const audioStream = (data.streams || []).find(s => s.codec_type === "audio") || {};

    return {
        duration:   parseFloat(data.format?.duration || 0),
        bitrate:    parseInt(data.format?.bit_rate || 0, 10),
        codec:      audioStream.codec_name || "unknown",
        sampleRate: parseInt(audioStream.sample_rate || 0, 10)
    };
}

// ---------------------------------------------------------------------------
// downloadToFile — streams a remote URL to a local file (no full buffering)
// onProgress(bytesReceived, totalBytes) — totalBytes may be undefined
// ---------------------------------------------------------------------------
export async function downloadToFile(url, destPath, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);

    const total = Number(res.headers.get("content-length")) || 0;
    let received = 0;

    // Tee progress events
    const reader = res.body.getReader();
    const file   = createWriteStream(destPath);

    const stream = new ReadableStream({
        async pull(controller) {
            const { done, value } = await reader.read();
            if (done) { controller.close(); return; }
            received += value.length;
            if (onProgress) onProgress(received, total);
            controller.enqueue(value);
        }
    });

    // Convert web stream → node stream
    const nodeStream = (await import("node:stream")).Readable.fromWeb(stream);
    await pipeline(nodeStream, file);
}

// ---------------------------------------------------------------------------
// chunkAudio — splits audio into N segments of `chunkSeconds` each.
// Re-encodes to MP3 64kbps mono (~30 MB/hour) which is plenty for speech
// transcription and dramatically smaller than original WAV/high-bitrate files.
//
// Returns array of { index, path, startSec, endSec }
// onProgress(percent) — 0-100 during ffmpeg encoding
// ---------------------------------------------------------------------------
export async function chunkAudio(srcPath, outDir, chunkSeconds, onProgress) {
    await mkdir(outDir, { recursive: true });

    const probe = await probeAudio(srcPath);
    const duration = probe.duration;

    // We use ffmpeg's segment muxer — splits in one pass, no re-launching ffmpeg per chunk.
    // Output pattern: chunk-000.mp3, chunk-001.mp3, ...
    const outputPattern = path.join(outDir, "chunk-%03d.mp3");

    await runCommand("ffmpeg", [
        "-y",                             // overwrite
        "-i", srcPath,
        "-vn",                            // strip video if any
        "-ac", "1",                       // mono
        "-ar", "16000",                   // 16kHz (speech-optimal, smaller)
        "-c:a", "libmp3lame",
        "-b:a", "64k",                    // 64 kbps mono = ~30 MB/hour
        "-f", "segment",
        "-segment_time", String(chunkSeconds),
        "-reset_timestamps", "1",
        outputPattern
    ], {
        onStderr: (line) => {
            // ffmpeg prints "time=HH:MM:SS.mm" — parse for progress
            const m = line.match(/time=(\d+):(\d+):(\d+\.\d+)/);
            if (m && onProgress && duration > 0) {
                const elapsed = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
                const pct = Math.min(100, Math.round((elapsed / duration) * 100));
                onProgress(pct);
            }
        }
    });

    // Read produced files
    const files = (await readdir(outDir))
        .filter(f => f.startsWith("chunk-") && f.endsWith(".mp3"))
        .sort();

    return files.map((f, i) => ({
        index:    i,
        path:     path.join(outDir, f),
        startSec: i * chunkSeconds,
        endSec:   Math.min((i + 1) * chunkSeconds, duration)
    }));
}

// ---------------------------------------------------------------------------
// makeTempDir — unique temp dir for this job
// ---------------------------------------------------------------------------
export async function makeTempDir(prefix = "transcribe") {
    const dir = path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    await mkdir(dir, { recursive: true });
    return dir;
}

// ---------------------------------------------------------------------------
// cleanupDir — best-effort removal
// ---------------------------------------------------------------------------
export async function cleanupDir(dir) {
    try { await rm(dir, { recursive: true, force: true }); }
    catch { /* swallow */ }
}

// ---------------------------------------------------------------------------
// fileSize — get size in bytes
// ---------------------------------------------------------------------------
export async function fileSize(p) {
    const s = await stat(p);
    return s.size;
}

// ---------------------------------------------------------------------------
// ensureFfmpeg — verify ffmpeg/ffprobe are on PATH at startup
// ---------------------------------------------------------------------------
export async function ensureFfmpeg() {
    try {
        await runCommand("ffmpeg",  ["-version"]);
        await runCommand("ffprobe", ["-version"]);
        return true;
    } catch {
        return false;
    }
}
