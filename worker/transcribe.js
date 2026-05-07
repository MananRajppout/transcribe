// ============================================================================
// transcribe.js
// Two transcription modes:
//   1. transcribeUrl(url)        — Deepgram pulls the file. Best for <2GB files.
//   2. transcribeFile(filePath)  — We upload the file. Used for chunks.
// Both return the raw Deepgram result.
// ============================================================================

import { createClient } from "@deepgram/sdk";
import { readFile } from "node:fs/promises";

const DEEPGRAM_OPTS = {
    model:         "nova-3",
    language:      "en",
    smart_format:  true,
    punctuate:     true,
    paragraphs:    true,
    utterances:    true,
    diarize:       true,
    detect_language: false,
    filler_words:  false
};

export function makeDeepgram(apiKey) {
    return createClient(apiKey);
}

// ---------------------------------------------------------------------------
// transcribeUrl — Deepgram fetches the file from the given URL
// ---------------------------------------------------------------------------
export async function transcribeUrl(dg, url) {
    const { result, error } = await dg.listen.prerecorded.transcribeUrl(
        { url },
        DEEPGRAM_OPTS
    );
    if (error) throw new Error(`Deepgram (URL) error: ${error.message || JSON.stringify(error)}`);
    if (!result) throw new Error("Deepgram returned no result");
    return result;
}

// ---------------------------------------------------------------------------
// transcribeFile — read local file, send buffer to Deepgram
// Used for chunks because they're on local disk and we want parallelism.
// ---------------------------------------------------------------------------
export async function transcribeFile(dg, filePath) {
    const buffer = await readFile(filePath);
    const { result, error } = await dg.listen.prerecorded.transcribeFile(
        buffer,
        DEEPGRAM_OPTS
    );
    if (error) throw new Error(`Deepgram (file) error: ${error.message || JSON.stringify(error)}`);
    if (!result) throw new Error("Deepgram returned no result");
    return result;
}

// ---------------------------------------------------------------------------
// transcribeChunksParallel — process N chunks concurrently
// chunks: [{ index, path, startSec, endSec }]
// concurrency: how many to run at once (default 4)
// onChunkDone(doneCount, totalCount) — fires after each chunk completes
// Returns array indexed by chunk.index of { result, chunk }
// ---------------------------------------------------------------------------
export async function transcribeChunksParallel(dg, chunks, concurrency, onChunkDone) {
    const results = new Array(chunks.length);
    let nextIdx = 0;
    let doneCount = 0;

    async function worker() {
        while (true) {
            const myIdx = nextIdx++;
            if (myIdx >= chunks.length) return;
            const chunk = chunks[myIdx];

            // Retry up to 3 times on transient errors
            let lastErr;
            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    const result = await transcribeFile(dg, chunk.path);
                    results[chunk.index] = { result, chunk };
                    lastErr = null;
                    break;
                } catch (err) {
                    lastErr = err;
                    if (attempt < 3) await new Promise(r => setTimeout(r, 1000 * attempt));
                }
            }
            if (lastErr) throw new Error(`Chunk ${chunk.index} failed: ${lastErr.message}`);

            doneCount++;
            if (onChunkDone) onChunkDone(doneCount, chunks.length);
        }
    }

    // Spawn `concurrency` workers; first failure rejects the whole batch
    const workers = Array.from({ length: Math.min(concurrency, chunks.length) }, worker);
    await Promise.all(workers);
    return results;
}

// ---------------------------------------------------------------------------
// stitchChunks — combine N Deepgram results into one transcript
// Adjusts word timestamps by chunk.startSec so SRT timing is correct.
// ---------------------------------------------------------------------------
export function stitchChunks(chunkResults) {
    const allWords = [];
    const transcriptParts = [];
    let totalDuration = 0;

    for (const { result, chunk } of chunkResults) {
        const alt = result.results?.channels?.[0]?.alternatives?.[0];
        if (!alt) continue;

        const offset = chunk.startSec;
        if (alt.transcript) transcriptParts.push(alt.transcript);

        for (const w of alt.words || []) {
            allWords.push({
                ...w,
                start: w.start + offset,
                end:   w.end + offset
            });
        }

        totalDuration = Math.max(totalDuration, chunk.endSec);
    }

    return {
        transcript: transcriptParts.join(" ").trim(),
        words:      allWords,
        duration:   totalDuration
    };
}

// ---------------------------------------------------------------------------
// buildSRT — convert words array → SubRip subtitle format
// Same logic as before, but exported so worker can call it for both modes.
// ---------------------------------------------------------------------------
export function buildSRT(words) {
    if (!words?.length) return "";

    const groups = [];
    let current = { start: words[0].start, end: 0, text: [] };
    const MAX_CHARS = 80;
    const MAX_DURATION = 5;

    for (const w of words) {
        const text = w.punctuated_word || w.word;
        const wouldText = current.text.join(" ") + " " + text;

        if (wouldText.length > MAX_CHARS || (w.end - current.start) > MAX_DURATION) {
            groups.push({ ...current });
            current = { start: w.start, end: w.end, text: [text] };
        } else {
            current.text.push(text);
            current.end = w.end;
        }
    }
    if (current.text.length) groups.push(current);

    return groups
        .map((g, i) =>
            `${i + 1}\n${formatTime(g.start)} --> ${formatTime(g.end)}\n${g.text.join(" ")}\n`
        )
        .join("\n");
}

function formatTime(seconds) {
    const h  = Math.floor(seconds / 3600);
    const m  = Math.floor((seconds % 3600) / 60);
    const s  = Math.floor(seconds % 60);
    const ms = Math.floor((seconds % 1) * 1000);
    return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}
function pad(n, len = 2) { return String(n).padStart(len, "0"); }
