/**
 * streaming-wav-player.js — low-latency streaming playback of a chunked WAV response.
 *
 * WHY this exists (and why it's not just `audio.src = blobUrl`):
 * the server streams speech as it synthesises it — a 44-byte WAV header, then a
 * continuous run of int16 PCM samples, delivered as many small `audio/wav` network
 * chunks. The whole point is *time-to-first-audio* (~200ms): we must start playing
 * the first samples while the rest are still arriving. Downloading the entire blob
 * and then handing it to an <audio> element would throw that latency away.
 *
 * So this player parses the header on the fly, accumulates PCM, and schedules
 * successive Web Audio `AudioBufferSourceNode`s back-to-back on a shared clock
 * (`nextStartTime`) so playback is gapless. Once enough bytes are buffered
 * (`minBufferSize`) it flushes them into a buffer source and advances the clock.
 *
 * Ported faithfully from the Enfabulator/pocket-tts streaming client
 * (Reference/Super-Enfabulator-Game/game/streaming-wav-player.js) — a
 * dependency-free ES module with a per-player onFirstAudio callback. One
 * addition for iOS Safari: a resume() nudge if the context is suspended when
 * the first samples are ready.
 *
 * Depends only on the Web Audio API + Fetch streams — no libraries, no DOM.
 */

export class StreamingWavPlayer {
  constructor() {
    this.audioContext = new (window.AudioContext || window.webkitAudioContext)(
      { latencyHint: "playback" }
    );
    this.sampleRate = 0;
    this.numChannels = 0;
    this.headerParsed = false;
    this.headerBuffer = new Uint8Array(44);
    this.headerBytesReceived = 0;
    this.nextStartTime = 0;
    this._isPlaying = false;
    this.minBufferSize = 16384;
    this.pcmData = new Uint8Array(0);
    this.firstAudioPlayed = false;
    // Called once, the first time audio actually starts playing.
    this.onFirstAudio = null;
  }

  /** True once the first buffer source has been scheduled. */
  get isPlaying() {
    return this._isPlaying;
  }

  /** Parse the 44-byte canonical WAV header: validate RIFF/WAVE, read format. */
  parseWavHeader(header) {
    const view = new DataView(header.buffer);

    const riff = String.fromCharCode.apply(null, Array.from(header.slice(0, 4)));
    const wave = String.fromCharCode.apply(null, Array.from(header.slice(8, 12)));

    if (riff !== "RIFF" || wave !== "WAVE") {
      throw new Error("Invalid WAV file");
    }

    this.numChannels = view.getUint16(22, true);
    this.sampleRate = view.getUint32(24, true);
    const bitsPerSample = view.getUint16(34, true);

    console.log(
      `WAV Format: ${this.sampleRate}Hz, ${this.numChannels} channels, ${bitsPerSample} bits`
    );

    this.headerParsed = true;
  }

  /** Append freshly-arrived PCM bytes to the pending buffer. */
  appendPcmData(newData) {
    const newBuffer = new Uint8Array(this.pcmData.length + newData.length);
    newBuffer.set(this.pcmData);
    newBuffer.set(newData, this.pcmData.length);
    this.pcmData = newBuffer;
  }

  /**
   * Flush as many whole samples as we have buffered into a scheduled buffer
   * source, advancing the playback clock so chunks play back-to-back with no gap.
   */
  async tryPlayBuffer() {
    if (!this.headerParsed || this.pcmData.length < this.minBufferSize) {
      return;
    }

    // iOS Safari: a context constructed outside a user gesture may start
    // suspended — nudge it awake before scheduling (usually a prior gesture
    // in the session makes this succeed).
    if (this.audioContext.state === "suspended") {
      try { this.audioContext.resume(); } catch (e) { /* retry next flush */ }
    }

    const bytesPerSample = this.numChannels * 2;
    const samplesToPlay = Math.floor(this.pcmData.length / bytesPerSample);
    const bytesToPlay = samplesToPlay * bytesPerSample;

    if (bytesToPlay === 0) return;

    const dataToPlay = this.pcmData.slice(0, bytesToPlay);
    this.pcmData = this.pcmData.slice(bytesToPlay);

    const audioBuffer = this.audioContext.createBuffer(
      this.numChannels,
      samplesToPlay,
      this.sampleRate
    );

    const int16Data = new Int16Array(
      dataToPlay.buffer,
      dataToPlay.byteOffset,
      samplesToPlay * this.numChannels
    );

    for (let channel = 0; channel < this.numChannels; channel++) {
      const channelData = audioBuffer.getChannelData(channel);
      for (let i = 0; i < samplesToPlay; i++) {
        channelData[i] = int16Data[i * this.numChannels + channel] / 32768;
      }
    }

    const source = this.audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.audioContext.destination);

    const currentTime = this.audioContext.currentTime;
    const startTime = Math.max(currentTime, this.nextStartTime);

    source.start(startTime);

    // Fire the first-audio callback exactly once, when audio truly starts.
    if (!this.firstAudioPlayed) {
      this.firstAudioPlayed = true;
      if (typeof this.onFirstAudio === "function") {
        try {
          this.onFirstAudio();
        } catch (e) {
          console.error("onFirstAudio callback threw:", e);
        }
      }
    }

    this.nextStartTime = startTime + audioBuffer.duration;
    this._isPlaying = true;

    if (this.pcmData.length >= this.minBufferSize) {
      setTimeout(() => this.tryPlayBuffer(), 10);
    }
  }

  /** Feed one network chunk (Uint8Array). Consumes header bytes first, then PCM. */
  addChunk(chunk) {
    if (!this.headerParsed) {
      const headerBytesNeeded = 44 - this.headerBytesReceived;
      const bytesToCopy = Math.min(headerBytesNeeded, chunk.length);

      this.headerBuffer.set(chunk.slice(0, bytesToCopy), this.headerBytesReceived);

      this.headerBytesReceived += bytesToCopy;

      if (this.headerBytesReceived >= 44) {
        this.parseWavHeader(this.headerBuffer);

        if (chunk.length > bytesToCopy) {
          this.appendPcmData(chunk.slice(bytesToCopy));
        }
      }
    } else {
      this.appendPcmData(chunk);
    }

    this.tryPlayBuffer();
  }

  /** Stop playback and release the AudioContext. */
  stop() {
    this._isPlaying = false;
    try {
      if (this.audioContext && this.audioContext.state !== "closed") {
        this.audioContext.close();
      }
    } catch (e) {
      console.error("Error closing AudioContext:", e);
    }
  }
}

/**
 * Drain a streamed `audio/wav` fetch Response into a fresh StreamingWavPlayer.
 *
 * Reads `response.body` chunk-by-chunk and feeds each into the player so audio
 * starts as early as possible. Resolves with the player (so the caller can
 * `.stop()` it) once the stream is fully consumed. `onFirstAudio` fires once,
 * the moment the first samples begin playing. An optional AbortSignal cancels
 * the read and stops the player.
 *
 * @param {Response} response - a streamed audio/wav fetch response
 * @param {{ onFirstAudio?: () => void, signal?: AbortSignal }} [opts]
 * @returns {Promise<StreamingWavPlayer>}
 */
export async function playResponseStream(response, { onFirstAudio, signal } = {}) {
  if (!response || !response.body) {
    throw new Error(
      "playResponseStream: response has no readable body (streaming unsupported or empty response)"
    );
  }

  const player = new StreamingWavPlayer();
  if (typeof onFirstAudio === "function") {
    player.onFirstAudio = onFirstAudio;
  }

  const reader = response.body.getReader();

  const onAbort = () => {
    try {
      reader.cancel();
    } catch (e) {
      /* already closed */
    }
    player.stop();
  };

  if (signal) {
    if (signal.aborted) {
      onAbort();
      return player;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        player.addChunk(value);
      }
    }
    // End of stream: flush any tail smaller than minBufferSize (it would
    // otherwise never be scheduled and the last syllable would be clipped).
    if (!signal || !signal.aborted) {
      player.minBufferSize = 1;
      player.tryPlayBuffer();
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
  }

  return player;
}

export default StreamingWavPlayer;
