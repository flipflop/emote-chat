# 02 — Embedded TTS Landscape for a Go Single-Binary CLI

*Research spike, question 2 of BRIEF.md. Survey date: 2026-08-04. Web-sourced; no hands-on
benchmarks were run in this spike (01-sherpa-onnx covers hands-on work). Numbers marked ~
are vendor/community claims, not our measurements.*

**Constraints being scored against:** CPU-only inference, no Python at runtime, embeddable
in a Go binary (ONNX or native lib), 5 emotions (neutral/happy/sad/calm/excited) or
graceful degradation, CC BY/CC0-clean default voice, first audio ≤ ~2 s on M1 32 GB.

---

## Comparison table

| | pocket-tts (Kyutai) | kokoro-82M | piper (VITS) | supertonic 3 | matcha-icefall | KittenTTS nano |
|---|---|---|---|---|---|---|
| Params | ~100 M | 82 M | ~15–60 M/voice | ~99 M | ~18 M + vocoder | ~15 M |
| Disk (model) | ~200 MB bf16 safetensors (weights); voice states are tiny per-voice files | ONNX fp32 ~310 MB + voices ~27 MB; **q8 ~80–90 MB** | ~20 MB (low) / ~63 MB (medium) / ~110 MB (high) per voice | ONNX ~few hundred MB fp32; int8 port exists (sherpa-onnx, 2026-03); exact sizes not published | 71 MB acoustic + 51 MB vocos vocoder | ~25 MB (INT8) |
| RAM (est., thin data) | few hundred MB | ~250–500 MB (q8 vs fp32) | ~100–200 MB | not published; likely 300–600 MB | ~300 MB | <100 MB |
| CPU speed (claims) | ~6× RT on M4 Air, ~200 ms first chunk, **streaming**; Rust port ~3× RT on M4 Max CPU | ~5× RT on M3 Pro CPU; faster-than-RT on plain CPUs | Fastest of the set; comfortably faster than RT on a Raspberry Pi 4 | "167× RT on M4 Pro" (vendor); sub-second for long text | RTF 0.41–0.94 on RPi 4 (1–4 threads) → est. ≪0.1 on M1 | RT+ on modest CPUs |
| Meets ~2 s first-audio on M1? | Yes (streams, best of set) | Yes (per-sentence chunks) | Yes, easily | Yes, easily | Yes | Yes |
| Quality tier | High for size; natural, conversational | **High** — #1 on TTS Arena among small models; best quality/size ratio here | Mid — clean but flat/robotic vs kokoro | High (vendor demos); 44.1 kHz output | Mid-high, single voice, 22 kHz | Low-mid — dev preview, some metallic artifacts |
| Weights license | **CC-BY-4.0** ✅ | **Apache-2.0** ✅ | Engine now GPL-3.0 (see notes); voices per-voice MODEL_CARD — some clean (LJSpeech PD, LibriTTS-R/VCTK CC BY), some restricted | **OpenRAIL-M** ⚠️ (use-restriction license, not CC-clean) | Not stated for en_US (LJSpeech-trained → effectively unencumbered); zh model is NC | Apache-2.0 ✅ |
| Stock voices, commercial-safe? | Voice bank mixed: CC0 (voice-donations, voice-zero), CC BY 4.0 (VCTK, alba-mackenna, cml-fr) ✅ — **but Expresso + EARS emotion voices are CC BY-NC 4.0** ❌ | Yes, shipped under Apache-2.0 (54+ voices; some trained on synthetic audio — legally fine, provenance note) | Must check per voice; clean options exist | OpenRAIL-M presets only | en_US: yes (LJSpeech) | Yes (8 voices) |
| **Emotion support** | **Best-in-class for the size: per-emotion voice states of the *same speaker*** (EARS emo_* embeddings prove the mechanism); voice cloning from ~10 s reference | None. Degrade: per-emotion *different* voice presets/blends + speed control + punctuation prosody | None. Degrade: length/noise-scale knobs (crude), multi-speaker swap | Partial: 10 inline tags (`<laugh>`, `<sigh>`, `<breath>`…) + 10 voice presets; not per-emotion states | None (temperature/speed knobs only) | None (8 "expressive" voices, no control) |
| Runtime → Go path | sherpa-onnx (official Go bindings, cgo) — see 01; or Rust crate via subprocess/FFI (below) | sherpa-onnx Go bindings (bundles espeak-ng G2P) | Voices run under sherpa-onnx VITS (Apache runtime, avoids GPL engine) | Official repo has a **`go/` example** (onnxruntime); sherpa-onnx int8 port exists | sherpa-onnx Go bindings | sherpa-onnx supports it |
| Maintenance | Kyutai released Jan 2026, active; Rust port active (v0.6.2 Feb 2026, ~2k dl/mo, 7 contributors, young) | Very active, large ecosystem | ⚠️ In flux: rhasspy/piper archived Oct 2025; successor OHF-Voice/piper1-gpl (v1.4.2 Apr 2026) is **seeking maintainers** | 🔴 **Repo to be archived; "no further development or official support" after 2026-08-31** | sherpa/icefall actively maintained | Dev preview (v0.8), single-vendor |

---

## Per-candidate notes

### pocket-tts (Kyutai, Jan 2026) — the only small model with real emotion states
100 M params, CC-BY-4.0 weights, English-only for now, 24 kHz, streams with ~200 ms first
chunk and runs ~6× real-time on 2 CPU cores — the only candidate designed around
*streaming*, which is the strongest fit for the 2 s hook budget. Voices are cheap
per-voice embedding files ("voice states", exportable to safetensors) rather than separate
models, and Kyutai ships EARS speakers with per-emotion `emo_*` embeddings — exactly the
5-emotion mechanism emote needs, same speaker across emotions.

**The licensing catch (cross-cutting, affects finding 01 too):** in `kyutai/tts-voices`,
the emotion-labelled sources — **Expresso and EARS — are CC BY-NC 4.0** (non-commercial).
The Expresso emotion bank the current emote design uses is therefore *not* CC-clean.
CC0/CC-BY voices exist in the bank (voice-donations, voice-zero, VCTK, alba-mackenna) but
none of those are emotion-labelled. Mitigation: build our own 5-emotion bank by extracting
voice states from CC0/CC-BY emotional recordings (or ~10 s self-recorded clips per
emotion). Note the HF repo gates voice-cloning access behind an auto-approved consent
form. No voice named "jane" appears in the public bank docs — its provenance/license needs
checking in finding 01.

**Ports other than sherpa-onnx:**
- **Rust/Candle port** (`pocket-tts` crate, lib.rs): community port (maintainer
  babybirdprd), MIT/Apache-2.0 dual, pure-CPU, no Python; ~3× RT on M4 Max CPU, ~6× with
  Metal; ships a CLI (`generate`, `serve` with OpenAI-compatible `/v1/audio/speech`).
  Active (v0.6.2, Feb 2026) but young and unofficial.
  **Can a Rust lib be linked from Go?** Yes, but only via a hand-written C-ABI shim: build
  the crate as `staticlib`, wrap the API in `extern "C"` functions, link with cgo. Nobody
  has published such a shim for this crate, and it adds a Rust toolchain to every release
  build and complicates cross-compilation. The pragmatic integrations are (a) subprocess
  the crate's CLI/serve binary, or (b) skip Rust entirely and use sherpa-onnx's PocketTTS
  support, which is now listed in the sherpa-onnx TTS docs (finding 01's territory).
- **CoreML/iOS port** exists (community "PocketTTS for iOS", Swift/CoreML). Evidence of
  portability, but irrelevant for a cross-platform Go CLI — CoreML is macOS/iOS-only and
  has no sane Go story.

### kokoro-82M — best quality-per-megabyte, zero emotion control
Apache-2.0 weights *and* voices (54+ voices, several languages). ONNX community builds:
fp32 ~310 MB + 27 MB voices; **q8 ~80–90 MB** with minor quality loss. Community-measured
~5× real-time on M3 Pro CPU; comfortably within budget on M1 when synthesizing
per-sentence. Ranked #1 on TTS Arena among small open models — the best raw voice quality
in this table. Runs today under sherpa-onnx's official Go bindings. **No emotion or style
control of any kind** — StyleTTS2-derived, prosody is text/punctuation-driven only.
Degradation story for emote: map the 5 emotions to different voice presets or voice
*blends* (kokoro supports voice-vector mixing) plus speed changes — audible variation, but
it changes *speaker identity*, not emotion of one speaker. Note sherpa-onnx's kokoro
pipeline bundles espeak-ng for G2P (GPL-3.0 data/code — fine for an open-source emote, a
consideration if the binary's license ever matters).

### piper (VITS) — fastest and smallest, but flat, emotionless, and in governance flux
The embedded-TTS workhorse: per-voice ONNX models 20–110 MB, real-time on a Raspberry Pi,
30+ languages, 100+ voices. Quality is a clear tier below kokoro (flat prosody). No
emotion control; only crude length/noise-scale knobs. Two 2025–26 developments matter:
(1) the MIT rhasspy/piper repo was archived Oct 2025; the successor **piper1-gpl** is
GPL-3.0 and the Open Home Foundation is openly looking for maintainers; (2) the *voice
files* are separate artifacts and run fine under sherpa-onnx's Apache-2.0 VITS runtime, so
the GPL engine can be bypassed. Voice licensing is per-voice (MODEL_CARD): LJSpeech-based
(public domain), LibriTTS-R/VCTK (CC BY 4.0) voices are commercially clean; several
audiobook-sourced voices carry "personal use/research" caveats — must pick carefully.

### supertonic 3 (Supertone) — technically impressive, strategically dead
99 M params, ONNX-native, 31 languages, 44.1 kHz, vendor-claimed 167× real-time on M4 Pro,
10 voice presets, and the only candidate with inline expression tags (`<laugh>`,
`<breath>`, `<sigh>` — nuance tags, not a 5-emotion state system). Uniquely, the official
repo ships a **Go example**, and a sherpa-onnx int8 port appeared 2026-03. Two
disqualifiers for a default engine: weights are **OpenRAIL-M** (use-restriction license —
not CC BY/CC0, fails the brief's cleanliness bar), and the README carries a service
notice: **repo archived, no further development or official support after Aug 31, 2026**
(i.e., this month). Voice Builder (custom voices) also shuts down then.

### matcha-icefall (via sherpa-onnx) — solid, but strictly dominated here
Matcha-TTS acoustic model (71 MB) + vocos vocoder (51 MB), 22 kHz, single female English
voice (LJSpeech — effectively unencumbered). RTF 0.41–0.94 on a Raspberry Pi 4, so M1 is
trivially within budget. First-class sherpa-onnx support including Go. No emotion, one
voice, quality below kokoro at similar disk cost → no scenario where it beats kokoro for
emote.

### KittenTTS nano — size floor, quality floor
~15 M params, ~25 MB, Apache-2.0, 8 voices, 24 kHz, CPU-only, sherpa-onnx-supported.
Still developer preview (v0.8) with reported INT8 artifacts; quality is noticeably
synthetic. No emotion control. Only interesting as an ultra-small "tiny install" fallback
tier, not as the default voice.

### Notable 2025–26 emotion-capable models that don't fit the budget
- **NeuTTS Air** (Neuphonic, ~0.5 B LLM backbone, GGML/CPU-capable, permissive): instant
  voice cloning from ~3 s reference — one *could* clone 5 emotional references. Borderline
  on the 2 s/M1 budget and ~10× our disk/RAM budget; a stretch option, not a
  recommendation.
- **IndexTTS-2** (explicit emotion vectors), **Chatterbox** (MIT, emotion-exaggeration
  knob, 0.5 B), **Fish S2 / Qwen3-TTS / VibeVoice / Voxtral (4 B)** (natural-language
  emotion instructions): all genuinely emotional, all GPU-class or GB-scale — out of scope
  for an embedded single-binary CLI.

---

## Ranked shortlist for emote

1. **pocket-tts** (via sherpa-onnx if finding 01 confirms it; else Rust-crate subprocess).
   Only option delivering the actual requirement — 5 emotions of *one speaker* — at 100 M
   params with streaming ~200 ms first audio. CC-BY-4.0 weights. **Action item:** replace
   the Expresso/EARS emotion bank (CC BY-NC) with a self-built bank from CC0/CC-BY or
   self-recorded emotional clips; verify "jane" voice provenance.
2. **kokoro-82M q8 via sherpa-onnx** — the graceful-degradation champion and safest
   all-Apache fallback: best voice quality here, ~90 MB, proven Go path. Emotions degrade
   to voice-blend + speed presets (identity shifts, not true emotion).
3. **piper voices under sherpa-onnx** — ultra-light low tier / extra languages only. Pick
   PD/CC-BY voices; avoid the GPL engine by using sherpa's VITS runtime. Flat prosody, no
   emotion, upstream governance shaky.
4. **supertonic 3** — would rank #2 on capability (expression tags, Go example, speed) but
   OpenRAIL-M weights + imminent repo archival make it unshippable as the default.
5. **matcha-icefall** — fine, but dominated by kokoro on every axis that matters here.
6. **KittenTTS nano** — only if a <30 MB install tier is ever wanted.

**Bottom line for the working hypothesis:** the landscape supports Go + sherpa-onnx —
sherpa-onnx now covers pocket-tts, kokoro, piper-VITS, matcha, kitten and even supertonic
behind one Apache-2.0 runtime with official Go bindings, so emote can ship pocket-tts as
the emotional default and kokoro as the degradation/quality fallback without changing
runtimes. The real risk is not the engine but the *voice licensing of the emotion bank*.

### Honest data gaps
- RAM figures are estimates; almost nobody publishes RSS numbers. Measure in 01/03.
- Supertonic ONNX file sizes and M1 (not M4) numbers unpublished.
- Pocket-tts quality vs kokoro has no formal side-by-side (arena rankings predate it);
  subjective reports only. Worth a 30-minute listening test during 01.
- KittenTTS/pocket-tts sherpa-onnx support is newly added; maturity unverified here.

### Sources
- [onnx-community/Kokoro-82M-v1.0-ONNX](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) · [Kokoro CPU benchmark write-ups](https://heyneo.com/blog/kokoro-tts-vs-supertonic-3-tts) · [kokoro local setup notes](https://localaimaster.com/blog/kokoro-tts-local-setup)
- [OHF-Voice/piper1-gpl](https://github.com/OHF-Voice/piper1-gpl) · [rhasspy/piper (archived)](https://github.com/rhasspy/piper) · [piper voice licensing discussion](https://github.com/rhasspy/piper/discussions/271)
- [kyutai/pocket-tts (HF)](https://huggingface.co/kyutai/pocket-tts) · [kyutai/tts-voices README (per-dataset licenses)](https://huggingface.co/kyutai/tts-voices/blob/main/README.md) · [pocket-tts Rust/Candle crate](https://lib.rs/crates/pocket-tts) · [kyutai-labs/pocket-tts](https://github.com/kyutai-labs/pocket-tts) · [PocketTTS for iOS (CoreML port)](https://medium.com/@sirfifer/using-ai-to-port-an-incredible-new-tts-model-to-ios-pockettts-for-ios-c40a2fbf308b)
- [supertone-inc/supertonic (incl. archive notice, Go example)](https://github.com/supertone-inc/supertonic) · [Supertone/supertonic-3 (HF, OpenRAIL-M)](https://huggingface.co/Supertone/supertonic-3) · [sherpa-onnx supertonic int8 port](https://huggingface.co/csukuangfj2/sherpa-onnx-supertonic-tts-int8-2026-03-06)
- [sherpa-onnx TTS pretrained models](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/index.html) · [matcha-icefall specs/RTF](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/matcha.html)
- [KittenML/KittenTTS](https://github.com/KittenML/KittenTTS) · [kitten-tts-nano (HF)](https://huggingface.co/KittenML/kitten-tts-nano-0.1)
- Landscape/emotion surveys: [GetStream on-device TTS roundup](https://getstream.io/blog/best-on-device-tts-models/) · [BentoML open-source TTS 2026](https://www.bentoml.com/blog/exploring-the-world-of-open-source-text-to-speech-models) · [Picovoice on-device TTS benchmark](https://picovoice.ai/blog/on-device-tts/)
