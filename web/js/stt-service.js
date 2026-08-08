/**
 * stt-service.js — createSttService(): on-device speech-to-text for emote-chat.
 *
 * Ported from the PROVEN Enfabulator wrapper
 * (Reference/Super-Enfabulator-Game/game/stt-service.js) — same MoonshineJS
 * MicrophoneTranscriber, same hard-won lessons, re-pointed at THIS app's
 * vendored bundle (web/lib/moonshine/) via CONFIG.stt.
 *
 * WHY THIS SHAPE (lessons preserved from the working implementation):
 *
 *   - SELF-HOSTED ASSETS: model weights, ONNX-runtime wasm, TEN-VAD wasm and
 *     audio worklet are mirrored in-repo (config.assetsPath). We override
 *     Moonshine's Settings.BASE_ASSET_PATH to those local paths BEFORE the
 *     transcriber is constructed — MoonshineModel snapshots those paths in its
 *     constructor, so configuring them late does nothing. This keeps STT fully
 *     offline: no runtime request to download.moonshine.ai / jsdelivr.
 *
 *   - SINGLE-THREADED WASM PIN: this origin is not cross-origin isolated (no
 *     SharedArrayBuffer), so we pin ort.env.wasm.numThreads=1, proxy=false when
 *     the bundle exposes ort.env.
 *
 *   - VAD TUNING: Moonshine's defaults fragment one spoken phrase into many
 *     segments — every extra boundary is another chance for the model to
 *     mis-guess a fragment. We widen the pause tolerance
 *     (VAD_PROBABILITY_WINDOW_SIZE) and set TEN_VAD_THRESHOLD BEFORE
 *     construction, both from config.vad. Effective values are logged once.
 *
 *   - NEAR-DUPLICATE COMMIT GUARD: a commit landing within
 *     config.dedupe.windowMs of the previous one AND ≥ config.dedupe.similarity
 *     (Levenshtein ratio) is dropped as a VAD double-fire re-guess.
 *
 *   - STREAMING MODE: constructed with the streaming flag so
 *     onTranscriptionUpdated fires live partials while the user is speaking
 *     (drives the live-transcript bubble).
 *
 *   - PRELOAD ONCE & REUSE: preload() constructs and .load()s exactly ONE
 *     MicrophoneTranscriber and keeps it; record() reuses that same instance
 *     across start()/stop() cycles. preload() is idempotent.
 *
 *   - DUPLICATE-COMMIT GUARD + _appendSegment JOIN: an exact repeat of the
 *     previous accepted segment is dropped; segments join with a single space,
 *     with duplicate seam punctuation stripped.
 *
 *   createSttService(config = CONFIG.stt) → {
 *     isSupported()                      → boolean   mic + secure context present
 *     preload()            → Promise     warms module + model + VAD once (idempotent)
 *     isReady()                          → boolean
 *     onReady(fn)          fn() once ready (immediately if already)
 *     record({onPartial, onCommitted, onError}) → { stop() }
 *       - onPartial(text)   live in-progress segment text
 *       - onCommitted(text) ACCUMULATED committed transcript so far
 *       - onError(message)  human-readable failure string
 *   }
 */

import CONFIG from "./config.js";

export function createSttService(config = CONFIG.stt) {
  // ------------------------------------------------- lazy module import
  // The ~2 MB Moonshine bundle is `import()`ed on FIRST use so it never sits on
  // the app's load path. The specifier comes from config (config.modulePath),
  // resolved against the PAGE url (document.baseURI) — index.html lives at the
  // web root, so "lib/moonshine/…" lands on web/lib/moonshine/.
  let _modulePromise = null;

  function _loadModule() {
    if (!_modulePromise) {
      const href = new URL(config.modulePath, document.baseURI).href;
      _modulePromise = import(href).catch((err) => {
        _modulePromise = null; // allow a retry
        throw err;
      });
    }
    return _modulePromise;
  }

  // ------------------------------------------------- self-hosted asset paths
  // Absolute base URL for the mirrored assets. Absolute because the library
  // resolves TEN_VAD_WASM via `new URL("ten_vad.wasm", base)` (needs an absolute
  // base) and imports the ONNX .mjs from inside its own module (a relative path
  // would resolve against lib/moonshine/, not the page).
  function _assetBase() {
    return new URL(config.assetsPath, document.baseURI).href;
  }

  // Point Settings.BASE_ASSET_PATH at the local mirror BEFORE the transcriber is
  // constructed. Guarded: a stubbed/foreign module without Settings is left alone.
  function _configureAssetPaths(M) {
    try {
      const S = M.Settings || (M.default && M.default.Settings);
      if (!S || !S.BASE_ASSET_PATH) return;
      const base = _assetBase();
      S.BASE_ASSET_PATH.MOONSHINE = base + "moonshine/";              // + model/…/quantized/*.ort
      S.BASE_ASSET_PATH.ONNX_RUNTIME = base + "onnx/";                // ort-wasm-*.{mjs,wasm}
      S.BASE_ASSET_PATH.TEN_VAD_WASM = base + "moonshine/scripts/";   // + ten_vad.wasm
      S.BASE_ASSET_PATH.AUDIO_WORKLET = base + "moonshine/scripts/audio-capture.worklet.js";

      // Force SINGLE-THREADED wasm — no SharedArrayBuffer (this origin is not,
      // and must not be, cross-origin isolated).
      const ortEnv = (M.ort && M.ort.env) || (M.default && M.default.ort && M.default.ort.env);
      if (ortEnv && ortEnv.wasm) { ortEnv.wasm.numThreads = 1; ortEnv.wasm.proxy = false; }
    } catch (_) { /* non-browser / stubbed module — nothing to do */ }
  }

  // ------------------------------------------------- VAD tuning
  // Widen the pause tolerance so a mid-phrase thinking pause doesn't read as
  // "segment over". Both values come from config.vad; applied BEFORE construction.
  function _tuneVad(M) {
    try {
      const S = M.Settings || (M.default && M.default.Settings);
      if (!S) return;
      const vad = config.vad || {};
      if (typeof S.VAD_PROBABILITY_WINDOW_SIZE === "number" && typeof vad.windowSize === "number") {
        S.VAD_PROBABILITY_WINDOW_SIZE = vad.windowSize;
      }
      if (typeof S.TEN_VAD_THRESHOLD === "number" && typeof vad.threshold === "number") {
        S.TEN_VAD_THRESHOLD = vad.threshold;
      }
      // SPEECH_MAX_DURATION_MS intentionally left at the vendor default.
      // Surface the EFFECTIVE VAD settings once, for calibration by eye.
      const frame = typeof S.VAD_FRAME_SIZE === "number" ? S.VAD_FRAME_SIZE : 256;
      const secs = ((S.VAD_PROBABILITY_WINDOW_SIZE * frame) / 16000).toFixed(2);
      console.info(
        `[STT] VAD tuned: windowSize=${S.VAD_PROBABILITY_WINDOW_SIZE} (~${secs}s silence tolerated), ` +
          `threshold=${S.TEN_VAD_THRESHOLD}. Adjust via CONFIG.stt.vad.`
      );
    } catch (_) { /* non-browser / stubbed module — nothing to do */ }
  }

  // Levenshtein similarity ratio (0–1), case-insensitive. Used to spot a
  // near-duplicate re-guess of the same audio (VAD double-fire) that the
  // exact-repeat guard misses.
  function _similarity(a, b) {
    a = String(a).toLowerCase();
    b = String(b).toLowerCase();
    const m = a.length, n = b.length;
    if (!m || !n) return m === n ? 1 : 0;
    const d = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      let prev = d[0];
      d[0] = i;
      for (let j = 1; j <= n; j++) {
        const tmp = d[j];
        d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return 1 - d[n] / Math.max(m, n);
  }

  // ------------------------------------------------- human-readable errors
  const MSG_OFFLINE =
    "Speech recognition couldn't load its model. Check that the app was served " +
    "with its lib/moonshine assets, then reload and try again.";
  const MSG_MIC =
    "Microphone access was denied. Allow microphone access for this site to use voice chat.";

  function _humanError(err) {
    const s = String((err && err.message) || err || "");
    if (/permission|denied|notallowed/i.test(s)) return MSG_MIC;
    return MSG_OFFLINE;
  }

  // STT needs mic access (mediaDevices) and a secure context (getUserMedia is
  // blocked on plain http / file:// — localhost counts as secure).
  function isSupported() {
    try {
      return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) &&
        window.isSecureContext !== false;
    } catch (_) { return false; }
  }

  // ------------------------------------------------- preload (once & reuse)
  let _transcriberPromise = null; // in-flight/settled preload promise
  let _transcriber = null;        // the ONE persistent transcriber, once ready
  let _ready = false;
  let _onReadyCbs = [];

  function _fireReady() {
    const cbs = _onReadyCbs; _onReadyCbs = [];
    cbs.forEach((fn) => { try { fn(); } catch (_) {} });
  }

  function preload() {
    if (_transcriberPromise) return _transcriberPromise;
    _transcriberPromise = _loadModule().then((M) => {
      _configureAssetPaths(M);   // local BASE_ASSET_PATH BEFORE construction
      _tuneVad(M);               // VAD pause tolerance BEFORE construction
      const Transcriber = M.MicrophoneTranscriber ||
        (M.default && M.default.MicrophoneTranscriber);
      if (!Transcriber) throw new Error("MicrophoneTranscriber not found in module");
      const t = new Transcriber(config.model, {}, config.streaming);
      // Explicitly load() once so VAD + model are ready before ANY start()
      // (start() otherwise parks the mic stream before the VAD exists).
      const ready = (typeof t.load === "function") ? t.load() : Promise.resolve();
      return ready.then(() => {
        _transcriber = t;
        _ready = true;
        _fireReady();
        return t;
      });
    }).catch((err) => {
      _transcriberPromise = null; // allow a retry
      throw err;
    });
    return _transcriberPromise;
  }

  function isReady() { return _ready; }

  function onReady(fn) {
    if (typeof fn !== "function") return;
    if (_ready) { fn(); return; }
    _onReadyCbs.push(fn);
  }

  // ------------------------------------------------- segment join
  // One spoken utterance with thinking pauses between segments, not separate
  // sentences — join with a plain space. If the accumulated text already ends
  // in sentence-final punctuation, drop a duplicate leading mark from the new
  // segment rather than stacking marks at the seam.
  function _appendSegment(acc, seg) {
    if (!acc) return seg;
    const cleaned = /[.!?]\s*$/.test(acc) ? seg.replace(/^[.!?]+\s*/, "") : seg;
    return cleaned ? acc + " " + cleaned : acc;
  }

  /**
   * Start a recording session. Returns immediately with a { stop() } handle; the
   * model load + mic permission happen asynchronously, reusing whatever preload()
   * already warmed. Committed segments are ACCUMULATED — each onCommitted call
   * receives the full committed transcript so far. Audio is never retained here
   * (utterance capture for /api/emotion is audio-capture.js's job).
   */
  function record(cb) {
    cb = cb || {};
    let stopped = false;
    let transcriber = null;
    let joined = "";        // accumulated phrase text so far (one utterance)
    let lastCommitted = ""; // last ACCEPTED raw segment — guards a repeat commit
    let lastCommitAt = 0;   // when it was accepted (ms) — gates the near-dup guard
    let erred = false;      // surface ONE human error per session, not a cascade

    function fail(err) {
      if (erred) return;
      erred = true;
      if (cb.onError) cb.onError(_humanError(err));
    }

    preload().then((t) => {
      if (stopped) return;
      transcriber = t;
      // Rebind THIS session's callbacks on the shared/preloaded instance — it's
      // never re-constructed, so its loaded model + VAD are never paid for twice.
      transcriber.callbacks = Object.assign({}, transcriber.callbacks, {
        onTranscriptionUpdated: (text) => {
          if (!stopped && cb.onPartial) cb.onPartial(text || "");
        },
        onTranscriptionCommitted: (text) => {
          const raw = (text || "").trim();
          if (!raw) return;
          const now = Date.now();
          if (lastCommitted) {
            // (a) Exact-repeat guard: same segment committed twice.
            if (raw.toLowerCase() === lastCommitted.toLowerCase()) return;
            // (b) Near-duplicate guard: the VAD double-fired on the same audio
            //     and the model guessed it slightly differently. Only within a
            //     short window of the previous commit and above the similarity
            //     floor.
            const dd = config.dedupe || {};
            if (
              dd.windowMs && now - lastCommitAt < dd.windowMs &&
              _similarity(raw, lastCommitted) >= (dd.similarity ?? 1)
            ) {
              return;
            }
          }
          lastCommitted = raw;
          lastCommitAt = now;
          joined = _appendSegment(joined, raw);
          if (!stopped && cb.onCommitted) cb.onCommitted(joined);
        },
        onError: (err) => { fail(err); },
      });
      return transcriber.start();
    }).catch((err) => {
      fail(err);
    });

    return {
      stop() {
        stopped = true;
        if (transcriber) { try { transcriber.stop(); } catch (_) {} }
        transcriber = null;
      },
    };
  }

  return {
    isSupported,
    preload,
    isReady,
    onReady,
    record,
  };
}

export default createSttService;
