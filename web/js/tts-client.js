/**
 * tts-client.js — thin client for POST /api/tts with streamed playback.
 *
 * Contract (ARCHITECTURE.md):
 *   Request:  JSON { "text": "...", "emotion": "neutral|happy|sad|calm|excited",
 *                    "voice": "<catalog name>" } — `voice` optional: when present
 *             that ONE voice is used regardless of emotion; omitted in
 *             emotion-bank mode (per-emotion voice bank, current behaviour).
 *   Response: chunked StreamingResponse of `audio/wav` (44-byte header + PCM16),
 *             the same shape pocket-tts streams — fed straight into
 *             streaming-wav-player.js for gapless, low-latency playback.
 *
 * Fetch/stream pattern ported from the Enfabulator tts-service
 * (Reference/Super-Enfabulator-Game/game/tts-service.js): one utterance at a
 * time, an AbortController per speak() so stop()/a newer speak() cancels both
 * the request and the audio, aborts never surfaced as errors.
 *
 *   createTtsClient() → {
 *     speak(text, emotion, {
 *       voice?: string|null,         // catalog voice; null/undefined → emotion bank
 *       onFirstAudio?: () => void,   // fires when the first audio actually plays
 *       onDone?:       () => void,   // fires when PLAYBACK finishes (not just download)
 *       onError?:      (Error) => void,
 *       signal?:       AbortSignal,  // external cancel, chained to ours
 *     }) → Promise<{ stop(): void }>
 *     stop(): void                   // stop whatever is currently playing
 *   }
 */

import CONFIG from "./config.js";
import { playResponseStream } from "./streaming-wav-player.js";

export function createTtsClient() {
  const base = CONFIG.api.base;

  // Only one utterance may play at a time. Track the live player + the
  // AbortController driving its fetch so stop()/a new speak() can cancel it.
  let currentPlayer = null;
  let currentController = null;
  let currentDoneTimer = null;

  /** Tear down whatever is currently playing (fetch + audio). */
  function stop() {
    if (currentDoneTimer) {
      clearTimeout(currentDoneTimer);
      currentDoneTimer = null;
    }
    if (currentController) {
      try { currentController.abort(); } catch (_) {}
      currentController = null;
    }
    if (currentPlayer) {
      try { currentPlayer.stop(); } catch (_) {}
      currentPlayer = null;
    }
  }

  /**
   * Speak `text` with the given EXPRESSED emotion. Stops any current playback
   * first. Unknown emotions are the server's problem per contract (it falls
   * back to neutral) — we pass through whatever validated value we're given.
   * `voice` (catalog name) pins one identity for the whole utterance; when
   * null/undefined the field is omitted and the emotion bank is used.
   */
  async function speak(text, emotion, { voice, onFirstAudio, onDone, onError, signal } = {}) {
    stop(); // one voice at a time

    const controller = new AbortController();
    currentController = controller;

    // Honor an externally-supplied AbortSignal by chaining it to ours.
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", () => controller.abort(), { once: true });
    }

    // Omit `voice` entirely in emotion-bank mode, per contract.
    const payload = { text, emotion };
    if (voice) payload.voice = voice;

    let response;
    try {
      response = await fetch(`${base}/tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      // Aborts are intentional — don't surface them as errors.
      if (controller.signal.aborted || err?.name === "AbortError") {
        return { stop: () => {} };
      }
      const helpful = new Error(
        `Couldn't reach the TTS endpoint at ${base}/tts — is the emote-chat ` +
          `server running on this origin? Underlying error: ${err?.message ?? err}`
      );
      helpful.cause = err;
      if (typeof onError === "function") onError(helpful);
      else throw helpful;
      return { stop: () => {} };
    }

    if (!response.ok) {
      const err = new Error(
        `TTS endpoint returned ${response.status} ${response.statusText} from ${base}/tts`
      );
      if (typeof onError === "function") onError(err);
      else throw err;
      return { stop: () => {} };
    }

    // Stream the response into a player. playResponseStream resolves when the
    // whole stream has been CONSUMED; scheduled audio may still be sounding,
    // so "done" fires when the playback clock actually runs out.
    playResponseStream(response, { onFirstAudio, signal: controller.signal })
      .then((player) => {
        // If a newer utterance started meanwhile, this one was already stopped.
        if (currentController !== controller) return;
        currentPlayer = player;
        const remaining = Math.max(
          0,
          player.nextStartTime - player.audioContext.currentTime
        );
        currentDoneTimer = setTimeout(() => {
          currentDoneTimer = null;
          if (currentController !== controller) return;
          if (typeof onDone === "function") onDone();
        }, Math.ceil(remaining * 1000) + 50);
      })
      .catch((err) => {
        if (controller.signal.aborted || err?.name === "AbortError") return;
        if (typeof onError === "function") onError(err);
        else console.error("TTS playback error:", err);
      });

    return {
      stop() {
        if (currentController === controller) stop();
        else controller.abort();
      },
    };
  }

  return { speak, stop };
}

export default createTtsClient;
