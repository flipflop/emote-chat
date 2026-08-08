/**
 * audio-capture.js — createAudioCapture(): record the user's utterance in
 * parallel with STT so it can be POSTed to /api/emotion as a WAV.
 *
 * Moonshine keeps its mic stream internal, so this module opens its OWN
 * getUserMedia stream on the same (default) microphone and taps it with the
 * Web Audio API:
 *
 *   mic stream → MediaStreamSource → AudioWorklet (or ScriptProcessor fallback)
 *              → mono float32 chunks → ring buffer (~12 s cap)
 *
 * On utterance commit, takeUtteranceWav() concatenates the ring buffer,
 * resamples to 16 kHz (linear interpolation), trims to the LAST
 * config.trimSeconds (the /api/emotion contract accepts 0.3–10 s) and encodes
 * a 16 kHz mono PCM16 WAV Blob. Returns null if less than config.minSeconds
 * was captured — the caller then skips emotion analysis.
 *
 * iOS Safari notes:
 *   - ONE AudioContext, created lazily on the first start() (a user gesture)
 *     and resumed there — iOS suspends contexts created outside a gesture and
 *     limits how many may exist, so we never close/recreate it.
 *   - AudioWorklet is used when available (iOS 14.5+); older engines fall back
 *     to ScriptProcessorNode. Both routes feed the same ring buffer.
 *   - The tap is kept alive by routing through a zero-gain node to
 *     destination (Safari garbage-collects unconnected processing graphs).
 *
 *   createAudioCapture(config = CONFIG.capture) → {
 *     isSupported() → boolean
 *     start()       → Promise<void>   begin capturing (requests mic; call from a gesture)
 *     stop()        → void            stop capturing, release the mic
 *     takeUtteranceWav() → Blob|null  16 kHz mono PCM16 WAV of the buffered utterance
 *                                     (clears the buffer; callable after stop())
 *   }
 */

import CONFIG from "./config.js";

// Inline AudioWorklet processor, loaded from a Blob URL so the app stays
// dependency- and extra-file-free. Posts each mono float32 render quantum
// (128 samples) back to the main thread.
const WORKLET_SOURCE = `
  class EmotionCaptureProcessor extends AudioWorkletProcessor {
    process(inputs) {
      const ch = inputs[0] && inputs[0][0];
      if (ch && ch.length) this.port.postMessage(new Float32Array(ch));
      return true;
    }
  }
  registerProcessor("emotion-capture", EmotionCaptureProcessor);
`;

export function createAudioCapture(config = CONFIG.capture) {
  let ctx = null;           // the ONE AudioContext (never closed — iOS)
  let workletLoaded = false;
  let stream = null;        // live MediaStream while capturing
  let sourceNode = null;
  let tapNode = null;       // AudioWorkletNode or ScriptProcessorNode
  let sinkNode = null;      // zero-gain keep-alive
  let capturing = false;

  // Ring buffer: array of Float32Array chunks, capped at maxSeconds of audio
  // AT THE CONTEXT RATE (we resample to 16 kHz only on take).
  let chunks = [];
  let totalSamples = 0;
  let maxSamples = Infinity;

  function isSupported() {
    try {
      return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) &&
        !!(window.AudioContext || window.webkitAudioContext) &&
        window.isSecureContext !== false;
    } catch (_) { return false; }
  }

  function _push(samples) {
    if (!capturing || !samples || !samples.length) return;
    chunks.push(samples);
    totalSamples += samples.length;
    // Ring cap: drop oldest whole chunks once over budget (chunks are small —
    // 128–4096 samples — so granularity is fine).
    while (totalSamples > maxSamples && chunks.length > 1) {
      totalSamples -= chunks.shift().length;
    }
  }

  async function _ensureContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error("Web Audio API not available");
    if (!ctx) ctx = new AC();
    // iOS: resume inside the user gesture that triggered start().
    if (ctx.state === "suspended") {
      try { await ctx.resume(); } catch (_) { /* will retry on next gesture */ }
    }
    return ctx;
  }

  async function _makeTap() {
    // Preferred: AudioWorklet (off-main-thread, no deprecation warnings).
    if (ctx.audioWorklet && typeof AudioWorkletNode === "function") {
      try {
        if (!workletLoaded) {
          const url = URL.createObjectURL(
            new Blob([WORKLET_SOURCE], { type: "application/javascript" })
          );
          try {
            await ctx.audioWorklet.addModule(url);
          } finally {
            URL.revokeObjectURL(url);
          }
          workletLoaded = true;
        }
        const node = new AudioWorkletNode(ctx, "emotion-capture", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: "explicit",
        });
        node.port.onmessage = (e) => _push(e.data);
        return node;
      } catch (err) {
        console.warn("[capture] AudioWorklet unavailable, falling back to ScriptProcessor:", err);
      }
    }
    // Fallback: ScriptProcessorNode (deprecated but universally supported).
    const node = ctx.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = (e) => {
      // Copy — the engine reuses the underlying buffer between callbacks.
      _push(new Float32Array(e.inputBuffer.getChannelData(0)));
    };
    return node;
  }

  /**
   * Begin capturing. Requests the microphone (call from a user gesture the
   * first time). Clears any previous utterance. Idempotent while capturing.
   */
  async function start() {
    if (capturing) return;
    await _ensureContext();
    maxSamples = Math.max(1, Math.round((config.maxSeconds || 12) * ctx.sampleRate));

    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    chunks = [];
    totalSamples = 0;
    capturing = true;

    sourceNode = ctx.createMediaStreamSource(stream);
    tapNode = await _makeTap();
    // Keep the graph alive without audible output: source → tap → gain(0) → out.
    sinkNode = ctx.createGain();
    sinkNode.gain.value = 0;
    sourceNode.connect(tapNode);
    tapNode.connect(sinkNode);
    sinkNode.connect(ctx.destination);
  }

  /** Stop capturing and release the mic. The buffered audio is KEPT until
   *  takeUtteranceWav() is called (commit happens after stop in the app flow). */
  function stop() {
    capturing = false;
    try { if (sourceNode) sourceNode.disconnect(); } catch (_) {}
    try { if (tapNode) { tapNode.disconnect(); if (tapNode.port) tapNode.port.onmessage = null; } } catch (_) {}
    try { if (sinkNode) sinkNode.disconnect(); } catch (_) {}
    sourceNode = tapNode = sinkNode = null;
    if (stream) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      stream = null;
    }
    // ctx intentionally NOT closed — reused across sessions (iOS context limit).
  }

  // ------------------------------------------------- take → 16 kHz PCM16 WAV

  function _concat() {
    const out = new Float32Array(totalSamples);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  function _resample(input, fromRate, toRate) {
    if (fromRate === toRate) return input;
    const outLen = Math.max(1, Math.round((input.length * toRate) / fromRate));
    const out = new Float32Array(outLen);
    const ratio = fromRate / toRate;
    const last = input.length - 1;
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.min(Math.floor(pos), last);
      const i1 = Math.min(i0 + 1, last);
      const f = pos - i0;
      out[i] = input[i0] * (1 - f) + input[i1] * f;
    }
    return out;
  }

  function _encodeWav(samples, sampleRate) {
    const dataBytes = samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);        // fmt chunk size
    view.setUint16(20, 1, true);         // PCM
    view.setUint16(22, 1, true);         // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); // byte rate (mono, 16-bit)
    view.setUint16(32, 2, true);         // block align
    view.setUint16(34, 16, true);        // bits per sample
    writeStr(36, "data");
    view.setUint32(40, dataBytes, true);
    let off = 44;
    for (let i = 0; i < samples.length; i++, off += 2) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buffer], { type: "audio/wav" });
  }

  /**
   * Encode the buffered utterance as a 16 kHz mono PCM16 WAV Blob and clear
   * the buffer. Returns null if less than config.minSeconds was captured
   * (too short for /api/emotion). Callable after stop().
   */
  function takeUtteranceWav() {
    if (!ctx || totalSamples === 0) { chunks = []; totalSamples = 0; return null; }
    const raw = _concat();
    chunks = [];
    totalSamples = 0;

    const targetRate = config.targetSampleRate || 16000;
    let samples = _resample(raw, ctx.sampleRate, targetRate);

    // Contract: /api/emotion accepts 0.3–10 s. Keep the most recent trimSeconds…
    const maxLen = Math.round((config.trimSeconds || 10) * targetRate);
    if (samples.length > maxLen) samples = samples.subarray(samples.length - maxLen);
    // …and skip clips too short to analyse.
    const minLen = Math.round((config.minSeconds || 0.3) * targetRate);
    if (samples.length < minLen) return null;

    return _encodeWav(samples, targetRate);
  }

  return { isSupported, start, stop, takeUtteranceWav };
}

export default createAudioCapture;
