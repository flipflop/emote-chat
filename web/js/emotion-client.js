/**
 * emotion-client.js — thin fetch wrapper for POST /api/emotion.
 *
 * Contract (ARCHITECTURE.md):
 *   Request:  raw `audio/wav` body — 16 kHz mono PCM16 WAV, 0.3–10 s
 *             (audio-capture.js produces exactly this).
 *   Response: {
 *     "label": "happy|surprised|negative|neutral",   // coarse, for /api/chat
 *     "raw_label": "<one of 9>",
 *     "confidence": 0.0-1.0,
 *     "scores": { "angry":…, "disgusted":…, "fearful":…, "happy":…,
 *                 "neutral":…, "other":…, "sad":…, "surprised":…, "unknown":… }
 *   }
 *
 * Same-origin, base path from CONFIG.api.base. Throws on network failure,
 * non-2xx or malformed JSON — callers catch and degrade (badge shows "?",
 * chat proceeds with "neutral").
 */

import CONFIG from "./config.js";

/**
 * Analyse a captured utterance.
 *
 * @param {Blob} wavBlob - 16 kHz mono PCM16 WAV (from audio-capture.js)
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
 *   timeoutMs defaults to CONFIG.timings.emotionTimeoutMs; 0 disables it.
 * @returns {Promise<{label: string, raw_label: string, confidence: number, scores: object}>}
 */
export async function analyzeEmotion(wavBlob, { signal, timeoutMs } = {}) {
  const base = CONFIG.api.base;
  const ms = timeoutMs ?? CONFIG.timings.emotionTimeoutMs;

  // Combine the caller's signal with our own timeout.
  const controller = new AbortController();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const timer = ms > 0 ? setTimeout(() => controller.abort(), ms) : null;

  try {
    const res = await fetch(`${base}/emotion`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: wavBlob,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Emotion service returned ${res.status} ${res.statusText}`);
    }
    const data = await res.json();
    if (!data || typeof data.label !== "string") {
      throw new Error("Emotion service returned malformed JSON (missing label)");
    }
    return data;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export default analyzeEmotion;
