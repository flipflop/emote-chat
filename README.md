# emote-chat

Local, mobile-friendly AI voice chat with speech-emotion detection and
emotional text-to-speech — fully offline on Apple Silicon. No cloud APIs,
no build step, no npm.

## Why

Voice assistants that understand *how* you said something — not just what you
said — normally live in someone else's datacenter. The goal of this project is
to prove the whole loop can run **locally and privately on modest hardware**
(the reference machine is an M1 Mac with 32 GB): your voice never leaves your
machine, and the assistant both *hears* your emotion and *speaks* with one of
its own.

It began as an experiment in wiring in-browser speech recognition to a
local LLM, and grew into a family of three projects — see
[the emote family](#the-emote-family) below.

## What it does

- **Speech-to-text in the browser** — Moonshine Tiny (WASM) transcribes
  in-page, fully offline; nothing is uploaded for recognition.
- **Speech-emotion detection** — the raw utterance audio is classified by
  emotion2vec (via FunASR, CPU): did you sound happy, surprised, negative, or
  neutral?
- **Emotional chat replies** — transcript + detected emotion prompt a local
  Ollama model, which returns a reply *plus* the voice emotion it wants to
  express.
- **Emotional text-to-speech** — pocket-tts streams back WAV audio, either
  with a single consistent catalog voice or a per-emotion voice bank
  (optional same-speaker Expresso build).
- **Voice and model selection in the UI** — pick the assistant's voice and
  any locally installed Ollama model from the settings gear.

```
Browser (phone or Mac, same LAN)
 ├─ STT: Moonshine Tiny WASM, in-page — offline
 ├─ Utterance audio → POST /api/emotion  (emotion2vec, CPU)
 ├─ Transcript + emotion → POST /api/chat  (Ollama, qwen3.6-35b MoE)
 └─ Streaming WAV playback ← POST /api/tts  (pocket-tts voice bank)
        FastAPI, port 8123 — web/ at /, API at /api/*
```

A FastAPI server on port 8123 serves both the web UI and the API from the
same origin. The default chat model is `batiai/qwen3.6-35b:iq3` — a 35B
mixture-of-experts with ~3B active params: near-4B speed, far better
coherence (any Ollama chat model works via `OLLAMA_MODEL`).

## The emote family

This app is part of the **emote family** of local emotional-voice projects:

- **[emote-cli](https://github.com/flipflop/emote-cli)** — the original
  Python CLI: emotional TTS narration for your terminal.
- **[emote-go](https://github.com/flipflop/emote-go)** — a standalone
  single-binary Go implementation (sherpa-onnx pocket-tts, no Python
  runtime), which can use this server as a richer backend when it is running.
- **emote-chat** (this repo) — the full voice-in/voice-out chat experience
  in the browser.

The Go feasibility research that produced emote-go lives in this repo under
[`research/`](research/) — engine deep dives, a TTS landscape survey, and the
final go/no-go recommendation.

## Limitations

- **macOS / Apple Silicon focus** — developed and tuned on an M1 Mac; other
  platforms are untested.
- **Microphone over LAN needs HTTPS** — browsers block `getUserMedia` on
  plain HTTP for non-localhost origins, so the mic won't work from a phone at
  `http://<mac-ip>:8123` until HTTPS is added. The text input still works,
  and everything works on the Mac itself via `localhost`.
- **Coarse, clip-based emotion detection** — four coarse labels, classified
  only after you release the talk button, with floors tuned against false
  positives; subtle or mixed emotion in ordinary speech usually reads as
  `neutral`.
- **English only** — the vendored Moonshine model and the prompt tuning are
  English.
- **Voice bank speakers differ per emotion** in the default (public catalog)
  build — see the [upgrade path](#upgrade-path-same-speaker-emotional-voices)
  for a same-speaker bank.

## Roadmap

- **HTTPS** (self-signed / local CA) so phone microphones work over the LAN.
- **`emotion2vec_plus_large`** evaluation as the default detector for better
  sensitivity (already usable today via `EMOTION_MODEL`).
- **Streaming emotion detection** — partial classification while you speak,
  instead of one label per finished utterance.

## Usage considerations

**Please read [Voice licensing](#voice-licensing) below before building on
this project.** The short version: the default voice (`jane`, CC BY 4.0) is
commercially safe with attribution, but the same-speaker emotional voice bank
derives from the Expresso dataset (CC BY-NC 4.0 — **non-commercial only**),
is never distributed with this repository, and must be rebuilt locally behind
an explicit acknowledgment flag. **Non-commercial and undocumented voices are
excluded from the voice catalog by default** (`EMOTION_ALLOW_NC_VOICES=1`
re-enables them for local, personal use). Third-party attributions are in
[NOTICE.md](NOTICE.md).

## Requirements

- macOS on Apple Silicon (developed on an M1 Mac, 32 GB)
- Python 3.11 (`run.sh` falls back to `python3` with a warning)
- [Ollama](https://ollama.com) running locally with the chat model pulled:
  `ollama pull batiai/qwen3.6-35b:iq3` (13 GB; any Ollama chat model works via `OLLAMA_MODEL`)
- ~5 GB of disk for the venv and models (first run downloads a few GB)

## Quick start

```sh
./run.sh
```

This creates `.venv`, installs `server/requirements.txt` (skipped when
unchanged), and starts the server. Then open **http://localhost:8123** and
allow microphone access when prompted.

- **Status pills** at the top show readiness of STT, emotion, chat (Ollama)
  and TTS. Wait for them to go green — the emotion model loads in a
  background thread on startup.
- **Push-to-talk:** hold the talk button, speak, release. Your words are
  transcribed locally, your tone is classified, and the assistant replies
  aloud with an emotion of its own.
- **Text fallback:** there is a text input for typing instead of speaking
  (useful when the mic is unavailable — see limitations above).

Sanity checks from the command line:

```sh
# Component readiness
curl http://localhost:8123/api/health
# → {"tts": true, "emotion": true, "ollama": true, "voices": ["neutral", ...]}

# Synthesize speech (streams WAV)
curl -X POST http://localhost:8123/api/tts \
  -H 'Content-Type: application/json' \
  -d '{"text": "Hello there!", "emotion": "happy"}' \
  -o hello.wav
```

## Voice selection

Open the **settings gear** in the web UI to pick the assistant's voice:

- **A single catalog voice** (default: `jane`) — one consistent speaker
  identity regardless of the assistant's mood. The dropdown is populated
  from `GET /api/voices` (the pocket-tts predefined voice catalog) and the
  choice persists in localStorage. It is sent as `voice` on `/api/tts`.
- **Emotion bank** — the voice varies with the emotion the assistant chooses
  to express (`neutral | happy | sad | calm | excited`), using pre-exported
  voice states in `voices/` described by `voices/manifest.json`.

Voice states are local build artifacts (not shipped in this repo): running
`scripts/build_voice_bank.py` without flags builds a commercial-safe bank of
five **different** catalog speakers mapped by measured prosody (the public
catalog has no emotional variants of a single speaker). With gated-model
access it can instead build the preferred same-speaker Expresso bank
(speaker `ex03` performing all five emotions — see the upgrade path below).

## Model selection

The settings gear also has a **Model** dropdown listing your locally installed
Ollama models (fetched from `GET /api/models`; remote `:cloud` models are
excluded to keep the app fully local). The choice persists in localStorage and
is sent as `model` on `/api/chat` when it differs from the server default.
Pull additional models with `ollama pull <name>` and they appear in the list
within ~30 s. The first reply after switching can take up to a minute while
the new model loads into RAM.

## Emotion detection

`/api/emotion` classifies each utterance into a coarse label:
**happy, surprised, negative, or neutral**. The nine raw emotion2vec classes
collapse per the ATHENA calibration — angry / disgusted / fearful / sad all
map to `negative`.

**The floor rule:** the best non-neutral raw class is emitted only if its
score clears its coarse label's floor (defaults: happy 0.30, surprised 0.10,
negative 0.35 — tunable via `FLOOR_*` env vars). Otherwise the utterance is
`neutral`. This is deliberate: mild, ordinary conversational speech reads as
neutral, and an emotion must be **acoustically pronounced** (audibly cheerful,
exasperated, startled) to register. Don't expect subtle sentiment from tone
alone.

**Upgrading detection sensitivity:** the default model is
`iic/emotion2vec_plus_base`. For noticeably better sensitivity at the cost of
speed and size, run with the large model:

```sh
EMOTION_MODEL=iic/emotion2vec_plus_large ./run.sh
```

The first run downloads ~2 GB; afterwards it works fully offline like the base
model.

**Debugging aids:**

- The server logs the full per-utterance score breakdown for every
  `/api/emotion` request — watch the terminal while testing.
- The most recent utterance is saved to `debug_last_utterance.wav` in the
  project root (single file, overwritten each turn) so you can hear exactly
  what the model heard. Disable with `EMOTION_DEBUG_SAVE=0`.

## Upgrade path: same-speaker emotional voices

The preferred voice bank uses the Expresso emotional-style clips (speaker
ex03 for every emotion), but encoding them into pocket-tts voice states
requires the gated voice-cloning model. To enable it:

1. Accept the terms at https://huggingface.co/kyutai/pocket-tts
2. Log in: `hf auth login` (or `uvx hf auth login`)
3. Rebuild the bank — the `--expresso` flag is required, and passing it
   acknowledges the Expresso CC BY-NC 4.0 (non-commercial) terms:

   ```sh
   uvx --with pocket-tts --with huggingface_hub python scripts/build_voice_bank.py --expresso
   ```

With `--expresso` the script requires gated-model access and exits with
instructions if it is unavailable (without the flag it builds the
commercial-safe catalog bank); every produced state is verified by generating
audio before `voices/manifest.json` is written. Expresso-derived states are local build
artifacts — they are gitignored and must not be redistributed.

> **Note:** to check which bank an install has, look at `voices/manifest.json`
> — if every entry lists speaker `ex03`, the emotion bank is the same-speaker
> Expresso build.

## Voice licensing

Each voice's license comes from its source dataset (documented in
[kyutai/tts-voices](https://huggingface.co/kyutai/tts-voices)). Summary:

| License | Commercial use | Voices |
|---|---|---|
| CC BY-NC 4.0 (Expresso) | **No — personal/research only** | **The entire emotion bank** (all five ex03 emotion states), `cosette` |
| CC BY-NC 4.0 (EARS) | **No** | `jean` |
| CC BY 4.0 (VCTK) | Yes, with attribution | `jane` (default), `anna`, `azelma`, `charles`, `eponine`, `eve`, `fantine`, `george`, `mary`, `michael`, `paul`, `vera` |
| CC BY 4.0 (Alba MacKenna) | Yes, with attribution | `alba` |
| CC0 (voice donations) | Yes, unconditional | `javert`, `marius` |
| CC0 (LibriVox / Voice-Zero) | Yes, unconditional | `bill_boerst`, `caro_davy`, `peter_yearsley`, `stuart_bell` |
| CC0 (Kyutai own recording) | Yes, unconditional | `estelle` |
| CC0 (Mozilla Common Voice) | Yes, unconditional | `giovanni`, `lola` |
| Undocumented | **Avoid for commercial use** | `juergen`, `rafael` |

Practical rule: the default single-voice mode (`jane`) is commercially safe
with attribution; switching to **Emotion bank** mode puts you under the
Expresso non-commercial restriction. There is currently no
commercially-licensed source for same-speaker emotional voices (the only
alternative, EARS, is also non-commercial). pocket-tts's own README
additionally prohibits cloning a voice without the speaker's consent.

**Open-source policy:** to keep a public checkout commercially safe by
default, the voice catalog (`GET /api/voices`) offers only the
commercial-safe voices (CC BY / CC0); set `EMOTION_ALLOW_NC_VOICES=1` to
re-enable the non-commercial and undocumented voices for local, personal
use. Voice states under `voices/` are gitignored build artifacts —
`voices/manifest.json` stays tracked, and the states are rebuilt locally
with `scripts/build_voice_bank.py`. The Expresso emotion bank additionally
requires the explicit `--expresso` flag (acknowledging its CC BY-NC 4.0
terms) and must not be redistributed. Third-party attributions are in
[NOTICE.md](NOTICE.md).

## Configuration

All settings live in `server/config.py` and are env-overridable — no code
edits needed:

| Variable | Default | Purpose |
|---|---|---|
| `EMOTION_CHAT_HOST` | `0.0.0.0` | Bind address (LAN-reachable for phones) |
| `EMOTION_CHAT_PORT` | `8123` | Server port |
| `OLLAMA_MODEL` | `batiai/qwen3.6-35b:iq3` | Ollama chat model name |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama endpoint |
| `OLLAMA_KEEP_ALIVE` | `30m` | How long Ollama keeps the chat model in RAM after the last reply (avoids the ~19 s reload; lower it if RAM is tight) |
| `OLLAMA_TIMEOUT_S` | `60` | Chat request timeout (seconds) |
| `EMOTION_MODEL` | `iic/emotion2vec_plus_base` | Emotion model (`iic/emotion2vec_plus_large` for more sensitivity) |
| `EMOTION_HUB` | `hf` | Model hub for FunASR downloads |
| `EMOTION_EAGER_LOAD` | `1` | Load emotion model at startup (`0` = lazily on first request) |
| `EMOTION_DEBUG_SAVE` | `1` | Save last utterance to `debug_last_utterance.wav` (`0` = off) |
| `FLOOR_HAPPY` | `0.30` | Score floor for the `happy` label |
| `FLOOR_SURPRISED` | `0.10` | Score floor for the `surprised` label |
| `FLOOR_NEGATIVE` | `0.35` | Score floor for the `negative` label |
| `EMOTION_ALLOW_NC_VOICES` | `0` | `1` includes the non-commercial (Expresso/EARS) and undocumented voices in `GET /api/voices` — local/personal use only |
| `TTS_FALLBACK_VOICE` | `jane` | Catalog voice used when the voice bank is missing/empty |
| `TTS_DEFAULT_VOICE` | `jane` | Default voice advertised by `GET /api/voices` |

The full API contract (request/response shapes for `/api/emotion`,
`/api/chat`, `/api/tts`, `/api/voices`, `/api/health`) is in
[ARCHITECTURE.md](ARCHITECTURE.md).

## Credits

emote-chat stands on excellent open work:

- **[pocket-tts](https://huggingface.co/kyutai/pocket-tts)** by **Kyutai** —
  the emotional text-to-speech engine (MIT).
- **[Moonshine / MoonshineJS](https://github.com/moonshine-ai/moonshine)**
  by **Moonshine AI / Useful Sensors** — in-browser speech-to-text (MIT for
  the English model used here).
- **[emotion2vec](https://github.com/ddlBoJack/emotion2vec)** and
  **[FunASR](https://github.com/modelscope/FunASR)** — speech-emotion
  representation and its inference runtime (MIT).
- **[CSTR VCTK Corpus](https://datashare.ed.ac.uk/handle/10283/2950)** —
  source of the default `jane` voice and most catalog voices (CC BY 4.0).
- **[Ollama](https://ollama.com)** and the **Qwen** model family — local LLM
  serving and the default chat model.

Full license details and attributions: [NOTICE.md](NOTICE.md).
