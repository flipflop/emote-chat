# Findings 01 — sherpa-onnx as the embedded TTS engine (pocket-tts focus)

Research spike, 2026-08-04. Hands-on tested on this machine (Apple **M1 Max**, macOS,
`pip install sherpa-onnx` v1.13.4, int8 pocket model). Sources linked inline; C++/Go
sources read at `k2-fsa/sherpa-onnx` master (Jul 2026, v1.13.4).

**Overall call: VIABLE-WITH-CAVEATS.** Performance, Go API, and streaming are all better
than we hoped; the one real gap is that sherpa-onnx's pocket-tts takes **reference audio
(wav), not precomputed voice-state safetensors** — our `jane`/Expresso `.safetensors`
files cannot be loaded as-is, but any reference wav (incl. the wavs those states were
exported from) reproduces the same voice, and the Expresso wavs are CC BY-NC anyway.

---

## Q1 — pocket-tts support & custom voices

**Verdict: supported since v1.12.24; voices are arbitrary reference wavs (zero-shot
cloning), NOT bundled speaker IDs — but precomputed embedding files are NOT loadable.**

- **Release history:** PocketTTS (C++/Python + a language-API blitz incl. **Go, PR
  [#3153](https://github.com/k2-fsa/sherpa-onnx/pull/3153)**) landed in
  [v1.12.24](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.12.24) (2026-02-10),
  headline "streaming voice cloning on CPU" ([PR #3083](https://github.com/k2-fsa/sherpa-onnx/pull/3083)).
  Voice-embedding LRU cache + `seed` came in
  [v1.12.26](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.12.26).
- **Model artifacts** ([tts-models release tag](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models)):
  - `sherpa-onnx-pocket-tts-int8-2026-01-26.tar.bz2` — **98 MB** (unpacked ~198 MB:
    `lm_main.int8.onnx` 76 MB, `encoder.onnx` 73 MB fp32, `decoder.int8.onnx` 23 MB,
    `text_conditioner.onnx` 16 MB, `lm_flow.int8.onnx` 10 MB, vocab/token-scores JSON)
  - `sherpa-onnx-pocket-tts-2026-01-26.tar.bz2` — **168 MB** fp32.
  - ONNX export source: [KevinAHM/pocket-tts-onnx](https://huggingface.co/KevinAHM/pocket-tts-onnx)
    (also has DE/FR/IT/PT/ES bundles, fp32+int8), from Kyutai's 100M-param
    [kyutai/pocket-tts](https://huggingface.co/kyutai/pocket-tts).
- **How voices work** (read `sherpa-onnx/csrc/offline-tts-pocket-impl.h`):
  `NumSpeakers() == 1`; the `sid` int is ignored. The voice comes from
  `GenerationConfig.reference_audio` (+ `reference_sample_rate`) — raw PCM samples of any
  wav, first 10 s used by default (`max_reference_audio_len`). The bundled Mimi
  `encoder.onnx` turns it into a voice embedding at runtime (LRU-cached by audio hash,
  capacity `voice_embedding_cache_capacity`, default 50). **Reference audio is mandatory:
  empty reference ⇒ generation fails.**
- **Custom/arbitrary voices: YES** — any wav works (true zero-shot cloning; verified
  hands-on with their `bria.wav`).
- **Our safetensors states: NO direct path.** The C API `SherpaOnnxGenerationConfig`
  (c-api.h, `reference_audio`/`reference_text`/`num_steps`/`extra` only) has no field for
  a precomputed embedding or safetensors state. pocket-tts's `export-voice` safetensors
  are exactly the cached Mimi-encoder conditioning that sherpa computes internally, so a
  small C++ fork (inject embedding, skip encoder) is technically easy — but unsupported
  upstream.
  - Practical route: keep **reference wavs** per emotion instead of safetensors. If the
    Emotion-bank states came from [kyutai/tts-voices](https://huggingface.co/kyutai/tts-voices)
    `expresso/` wavs, those wavs are fetchable — but CC BY-NC (see Q4). If `jane` was
    cloned from a local recording, that wav drops straight in.
- **Emotion consequence:** 5 expressed emotions = 5 short reference wavs (one per
  emotion), embedding computed once each and cached. Deterministic output via
  `extra: {"seed": N}`.

## Q2 — Go bindings

**Verdict: real and current — pocket-tts is in the Go API with a maintained example; cgo
is mandatory and macOS libs are dylibs, so "single static binary" needs a custom static
build.**

- Package: [`github.com/k2-fsa/sherpa-onnx-go`](https://github.com/k2-fsa/sherpa-onnx-go)
  (import `.../sherpa_onnx`), tagged in lockstep with core releases (latest **v1.13.4**).
  It's a thin wrapper selecting per-OS modules `sherpa-onnx-go-{macos,linux,windows}`
  that vendor prebuilt native libs. Source of truth: `scripts/go/sherpa_onnx.go` in the
  main repo (also on [pkg.go.dev](https://pkg.go.dev/github.com/k2-fsa/sherpa-onnx/scripts/go)).
- Pocket surface (verified in source): `OfflineTtsPocketModelConfig{LmFlow, LmMain,
  Encoder, Decoder, TextConditioner, VocabJson, TokenScoresJson,
  VoiceEmbeddingCacheCapacity}`; `GenerationConfig{ReferenceAudio []float32,
  ReferenceSampleRate, NumSteps, Extra json.RawMessage, ...}`;
  `tts.GenerateWithConfig(text, cfg, callback)` with a per-chunk `func(samples []float32,
  progress float32) bool` callback (return false to cancel). Official example:
  [`go-api-examples/zero-shot-pocket-tts`](https://github.com/k2-fsa/sherpa-onnx/tree/master/go-api-examples/zero-shot-pocket-tts)
  (+ `-play` variant with live playback).
- **cgo caveats:** always cgo (wraps the C API). `sherpa-onnx-go-macos` ships **dylibs**
  (`libonnxruntime.dylib` 28 MB + `libsherpa-onnx-c-api.dylib` 4 MB per arch,
  aarch64 + x86_64), Linux ships `.so` — so the stock binding gives a binary with dylib
  deps, not a self-contained executable, and cross-compilation needs the per-target cgo
  toolchain. For a true single-file distributable we'd build sherpa-onnx +
  onnxruntime statically (`BUILD_SHARED_LIBS=OFF`) and link via our own cgo LDFLAGS —
  known-doable (sherpa-onnx supports static builds) but it's our build engineering, per
  platform. Alternative: ship dylibs alongside the binary in a tarball/brew keg (brew
  handles this fine; "single file" relaxed to "single formula").

## Q3 — Latency / quality on Apple Silicon (measured here, M1 Max, 4 threads, int8, num_steps=5)

**Verdict: comfortably inside the ~2 s budget — first audio in 0.25–0.8 s, RTF ≈ 0.17.**

| case | total gen | first audio callback | audio out | RTF |
|---|---|---|---|---|
| model load (cold) | 0.64 s | — | — | — |
| short sentence (1st call, embed computed) | 0.34 s | 0.32 s | 1.44 s | 0.23 |
| short sentence (embed cached) | 0.28 s | **0.25 s** | 1.68 s | 0.17 |
| ~7 s sentence | 0.99 s | 0.78 s | 5.92 s | 0.17 |

- **Streaming model:** per sentence, all LM latents are generated first, then the Mimi
  decoder streams audio in chunks (`chunk_size` 15 frames) through the callback — so
  "first audio" waits for the sentence's LM pass (fast), not the whole utterance. Long
  input is auto-split on punctuation (`min/max_char_in_sentence` 30/200), so sentence 1
  plays while later sentences generate. Output 24 kHz mono.
- Quality: 24 kHz Mimi-codec speech, subjectively solid modern-neural for a 100M model
  (Kyutai's demos and the [pocket-tts repo](https://github.com/kyutai-labs/pocket-tts)
  cover quality; int8 vs fp32 tradeoff untested here). Independent context: sherpa-onnx
  is CPU-only on Macs (no Metal/CoreML win for TTS —
  [issue #2910](https://github.com/k2-fsa/sherpa-onnx/issues/2910)), but at RTF 0.17 on
  4 CPU threads that's a non-issue for our use.

## Q4 — Licensing

**Verdict: engine and model are commercially clean; the *reference voices* are where
licenses bite.**

- **sherpa-onnx**: Apache-2.0 ([repo](https://github.com/k2-fsa/sherpa-onnx)). Go
  bindings likewise.
- **pocket-tts weights**: [kyutai/pocket-tts](https://huggingface.co/kyutai/pocket-tts)
  = **CC BY 4.0** (+ acceptable-use language: no non-consensual voice impersonation /
  deceptive content).
- **ONNX conversion**: by KevinAHM via
  [pocket-tts-onnx-export](https://github.com/KevinAHM/pocket-tts-onnx-export);
  [HF model card](https://huggingface.co/KevinAHM/pocket-tts-onnx): models **CC BY 4.0**
  (inherited from Kyutai — derivative-work terms carry), code Apache-2.0. The sherpa
  tarball bundles the full CC BY 4.0 text as `LICENSE` (verified locally).
- **Gotcha:** the sherpa tarball README says "It is for non-commercial" — this
  contradicts the bundled CC BY 4.0 LICENSE and appears to refer to the bundled
  **test_wavs** (bria/loona, from Kyutai's delayed-streams-modeling demo audio) rather
  than the models. Treat the demo wavs as non-redistributable; attribute Kyutai + the
  converter and ship our own reference voice.
- **Reference-voice licenses** ([kyutai/tts-voices](https://huggingface.co/kyutai/tts-voices)):
  `expresso/` and `ears/` = **CC BY-NC 4.0** (blocks the Expresso emotion bank for a
  commercially-clean default); `vctk/`, `cml-tts/fr`, `alba-mackenna` = CC BY 4.0;
  `voice-donations/`, `voice-zero/` = **CC0**. → Default voice should come from
  CC0/CC-BY sets or our own recording; Expresso stays an opt-in.

## Q5 — Hands-on notes

Done (see Q3 table). venv + `pip install sherpa-onnx==1.13.4` + 98 MB int8 tarball; ~5
min total; bench script at scratchpad `bench.py`; produced valid 24 kHz/16-bit wav.
API exactly as documented; zero build friction on this M1 Max.

---

## Bottom line for emote

**Viable-with-caveats.** sherpa-onnx pocket-tts on an M1 beats the latency budget by
~4x (first audio ≤0.8 s vs 2 s target), streams via callback, has first-party Go
support with a maintained example, and the whole stack (Apache-2.0 + CC BY 4.0) is
commercially clean. Caveats to carry into the design:

1. **Voice states:** safetensors emotion states don't load — replace with per-emotion
   reference wavs (5 wavs ≤10 s). Expresso wavs are CC BY-NC ⇒ need a CC0/CC-BY (or
   self-recorded) emotion set for the default voice, or accept per-emotion degradation.
2. **Distribution:** stock Go binding ⇒ binary + 32 MB of dylibs, not a single static
   file; a static build of sherpa-onnx/onnxruntime is the extra engineering line-item
   if "single binary" is hard requirement (brew formula sidesteps it).
3. Model download at first run: 98 MB (int8) from GitHub releases — fine for a
   first-run fetch pattern.
