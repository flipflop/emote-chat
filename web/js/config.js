/**
 * config.js — the SINGLE config surface for the emote-chat frontend.
 *
 * Everything tunable lives here: Moonshine STT paths/model/VAD, the API base
 * path, utterance-capture limits and UI timings. No other module hard-codes
 * any of these.
 *
 * Paths are relative to the PAGE (document.baseURI). index.html sits at the
 * web root and the FastAPI server serves web/ at "/", so "lib/moonshine/…"
 * resolves to /lib/moonshine/… . The API is same-origin at /api/*.
 */

const CONFIG = {
  // ---------------------------------------------------------------- STT (in-page)
  stt: {
    // Vendored Moonshine bundle + mirrored assets — fully offline, no CDN.
    modulePath: "lib/moonshine/moonshine.min.js",
    assetsPath: "lib/moonshine/assets/",
    model: "model/tiny",
    streaming: true, // live partials while the user is speaking
    // VAD tuning (applied BEFORE the transcriber is constructed).
    // windowSize is in 256-sample frames @16 kHz: 100 ≈ 1.6 s pause tolerance —
    // conversational turn-taking (the read-aloud reference used 160 ≈ 2.5 s).
    vad: { windowSize: 100, threshold: 0.3 },
    // Near-duplicate commit guard (VAD double-fire re-guess of the same audio).
    dedupe: { similarity: 0.6, windowMs: 1500 },
  },

  // ---------------------------------------------------------------- API (same-origin)
  api: {
    base: "/api", // FastAPI on this origin: /api/emotion /api/chat /api/tts /api/health
  },

  // ---------------------------------------------------------------- Utterance capture
  capture: {
    maxSeconds: 12,        // ring-buffer cap while recording
    trimSeconds: 10,       // /api/emotion accepts 0.3–10 s → keep the LAST 10 s
    minSeconds: 0.3,       // shorter than this → skip emotion analysis
    targetSampleRate: 16000, // WAV sent to /api/emotion: 16 kHz mono PCM16
  },

  // ---------------------------------------------------------------- Timings
  timings: {
    autoCommitMs: 1500,    // silence after a committed STT segment → end the turn
    healthPollMs: 10000,   // status-strip refresh interval
    emotionTimeoutMs: 8000, // give up on /api/emotion after this (badge shows "?")
  },

  // ---------------------------------------------------------------- Voice (TTS identity)
  voice: {
    // localStorage key for the chosen /api/tts voice. Stored value "" means
    // emotion-bank mode (voice varies with mood); absent means "never chosen"
    // (fall back to the API's default_voice); anything else is a catalog name.
    storageKey: "emotion-chat-voice",
    // Spoken by the settings panel's "Preview" button.
    previewText: "Hi there — this is how I sound.",
    previewEmotion: "neutral", // from the EXPRESSED set below
  },

  // ---------------------------------------------------------------- Model (chat LLM)
  model: {
    // localStorage key for the chosen /api/chat model. Absent means "never
    // chosen" (fall back to the API's default_model); a stored name that is
    // no longer installed also falls back to default_model.
    storageKey: "emotion-chat-model",
  },

  // ---------------------------------------------------------------- Emotion vocabularies
  // Two DISTINCT sets (see ARCHITECTURE.md) — do not conflate.
  emotions: {
    detected: ["happy", "surprised", "negative", "neutral"],          // user, from emotion2vec
    expressed: ["neutral", "happy", "sad", "calm", "excited"],        // assistant voice bank
  },
};

export { CONFIG };
export default CONFIG;
