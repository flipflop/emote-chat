# emote-chat — integration contract

Local, mobile-responsive AI voice chat with emotion detection and emotional TTS.
Target: M1 Mac 32 GB. Everything runs locally. No build step, no npm — vanilla ES modules.

## Topology

```
Browser (phone or Mac, same LAN)
 ├─ STT: Moonshine Tiny WASM, in-page (web/lib/moonshine/) — offline
 ├─ Utterance audio captured in parallel → POST /api/emotion
 └─ Streaming WAV playback (Web Audio, ported from Enfabulator)
        │ same-origin fetch
 FastAPI server, port 8123 (server/app.py) — serves web/ at / and API at /api/*
 ├─ /api/emotion → emotion2vec_plus (FunASR, CPU)
 ├─ /api/chat    → Ollama HTTP localhost:11434 (default model in server/config.py)
 └─ /api/tts     → pocket-tts Python API, voice state chosen from voices/ bank
```

## Directory layout

- `web/index.html` — single-page chat UI, mobile-first responsive
- `web/js/` — `config.js` (single config surface), `stt-service.js`, `streaming-wav-player.js`,
  `emotion-client.js`, `chat-client.js`, `tts-client.js`, `app.js`, UI components
- `web/lib/moonshine/` — vendored Moonshine bundle (already present; do not re-download)
- `server/` — `app.py` (FastAPI + static), `emotion_engine.py`, `tts_engine.py`, `chat_engine.py`,
  `config.py`, `requirements.txt`
- `voices/` — emotion voice bank: `<emotion>.safetensors` pre-exported pocket-tts voice states
  plus `manifest.json` `{ "<emotion>": {"file": "...", "source": "...", "speaker": "..."} }`
- `scripts/` — `build_voice_bank.py`, `benchmark_emotion.py`
- `run.sh` — creates/uses `.venv`, starts server on 0.0.0.0:8123
- `README.md`

## API contract (all JSON unless stated)

### POST /api/emotion
Request: raw `audio/wav` body (16 kHz mono PCM16 WAV, 0.3–10 s).
Response: `{"label": "happy|surprised|negative|neutral", "raw_label": "<one of 9>",
"confidence": 0.0-1.0, "scores": {"angry":..,"disgusted":..,"fearful":..,"happy":..,
"neutral":..,"other":..,"sad":..,"surprised":..,"unknown":..}}`
Coarse mapping (per ATHENA calibration): angry/disgusted/fearful/sad → `negative`;
selection = best NON-neutral class if it clears its per-class floor, else `neutral`.
Floors live in `server/config.py` (start: happy 0.30, surprised 0.10, negative 0.35).

### POST /api/chat
Request: `{"messages": [{"role": "user|assistant", "content": "..."}], "user_emotion": "happy|surprised|negative|neutral"}`
Response: `{"reply": "...", "emotion": "neutral|happy|sad|calm|excited"}`
Server prompts Ollama to return strict JSON `{reply, emotion}`; `emotion` is the VOICE
emotion for TTS (bank set, below), chosen by the LLM as an empathetic response to
`user_emotion`. Non-streaming in v1. Validate/repair the JSON server-side; on failure
fall back to `emotion: "neutral"` with the raw text as reply.

### POST /api/tts
Request: `{"text": "...", "emotion": "neutral|happy|sad|calm|excited", "voice": "<catalog name, optional>"}`
Response: chunked `StreamingResponse` of `audio/wav` (same pattern as pocket-tts
`main.py` `/tts`, which the browser player already understands). Unknown emotion → neutral.
`voice` (optional): a pocket-tts catalog voice name. When present and valid, that ONE
voice is used regardless of emotion (consistent identity). When absent/null/invalid,
the per-emotion voice bank is used (current behaviour). Catalog states are loaded
lazily by name via `get_state_for_audio_prompt(name)` and cached in memory.

### GET /api/models
`{"models": ["batiai/qwen3.6-35b:iq3", ...], "default_model": "<config.OLLAMA_MODEL>"}` —
locally installed models from Ollama `GET /api/tags`, EXCLUDING remote `:cloud` entries
(they execute off-machine, breaking the fully-local premise). If Ollama is unreachable,
`{"models": [], "default_model": ...}` with HTTP 200.

### POST /api/chat — model override
Optional `"model"` field. When present and in the installed-models list, it is used for
that request; absent/invalid → `config.OLLAMA_MODEL`. Response unchanged.

### Model selection UX (web)
Second dropdown "Model" in the existing settings panel (below Voice), populated from
GET /api/models, preselecting localStorage value else `default_model`. Persisted in
localStorage; sent as `model` on /api/chat only when it differs from `default_model`.
Panel shows a small note that the first reply after switching models can take ~20-60 s
while the model loads into RAM.

### GET /api/voices
`{"catalog": ["alba", ...], "default_voice": "jane"}` — catalog is the pocket-tts
predefined voice list (`_ORIGINS_OF_PREDEFINED_VOICES`); `default_voice` from config.

### GET /api/health
`{"tts": bool, "emotion": bool, "ollama": bool, "voices": ["neutral", ...]}`

### Voice selection UX (web)
Settings control (gear) with a "Voice" dropdown: first entry "Emotion bank — voice
varies with mood", then each catalog voice. Default: `jane` (consistent single voice,
per user preference). Persisted in localStorage; sent as `voice` on /api/tts
(omitted in emotion-bank mode). Populated from GET /api/voices at load.

## Emotion vocabularies (two distinct sets — do not conflate)

- DETECTED (user, from emotion2vec): `happy | surprised | negative | neutral`
- EXPRESSED (assistant voice, from bank): `neutral | happy | sad | calm | excited`

## Voice bank

States come from `kyutai/tts-voices` Expresso styled clips (pre-exported safetensors on HF —
no gated cloning model needed). Same speaker across all emotions where possible.
`voices/manifest.json` is the single source of truth; `server/tts_engine.py` loads it at startup.

## Reference implementations to port from (read, then adapt — do not import across projects)

*Historical note: `Reference/…` paths below were local source checkouts sitting beside
this project during development; they are not part of this repository.*

- STT wrapper + VAD tuning + dedupe: `Reference/Super-Enfabulator-Game/game/stt-service.js`
- Streaming WAV player: `Reference/Super-Enfabulator-Game/game/streaming-wav-player.js`
- TTS client fetch pattern: `Reference/Super-Enfabulator-Game/game/tts-service.js`
- pocket-tts server-side streaming: `Reference/pocket-tts-main/pocket_tts/main.py` (l.101–178)
- pocket-tts Python API: `pocket_tts/models/tts_model.py` (`load_model`, `get_state_for_audio_prompt`,
  `generate_audio_stream`)
- emotion2vec FunASR usage: `Reference/emotion2vec-main/README.md` l.93–131
- Floor/collapse selection rule: `Reference/athena-emotion2vec/patches/talk-llama/talk-llama.cpp` l.1652–1662

## Conventions

- Python 3.11 venv at `emote-chat/.venv`; torch CPU wheels; deps in `server/requirements.txt`.
- Ollama chat model name in `server/config.py` (`OLLAMA_MODEL`, default `qwen3:4b`).
- Browser code: ES modules, no framework, no bundler; config via `web/js/config.js` only.
- Port 8123 everywhere (avoids pocket-tts's 8000 and Enfabulator's 3000).
