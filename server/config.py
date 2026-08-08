"""Single config surface for the emote-chat backend.

Everything env-overridable so run.sh / operators can tweak without edits.
"""

import os
from pathlib import Path

# --- Paths -------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent.parent  # emote-chat/
WEB_DIR = BASE_DIR / "web"
VOICES_DIR = BASE_DIR / "voices"
VOICES_MANIFEST = VOICES_DIR / "manifest.json"

# --- Server ------------------------------------------------------------------
HOST = os.environ.get("EMOTION_CHAT_HOST", "0.0.0.0")  # LAN-reachable (phone)
PORT = int(os.environ.get("EMOTION_CHAT_PORT", "8123"))

# --- Ollama chat -------------------------------------------------------------
# Model upgrade (2026-08-04): 35B MoE (~3B active params) — benchmarked at
# 1.3-1.5s warm replies (matches the old 4B) with clearly better multi-turn
# coherence and emotion choices. Costs ~13 GB RAM while resident and ~19s
# first load; keep_alive below avoids paying the reload mid-conversation.
OLLAMA_MODEL = os.environ.get("OLLAMA_MODEL", "batiai/qwen3.6-35b:iq3")
OLLAMA_KEEP_ALIVE = os.environ.get("OLLAMA_KEEP_ALIVE", "30m")
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://localhost:11434")
OLLAMA_TIMEOUT_S = float(os.environ.get("OLLAMA_TIMEOUT_S", "60"))

# --- Emotion detection (emotion2vec via FunASR) ------------------------------
# Switchable to "iic/emotion2vec_plus_large" for better accuracy (slower, bigger).
EMOTION_MODEL = os.environ.get("EMOTION_MODEL", "iic/emotion2vec_plus_base")
EMOTION_HUB = os.environ.get("EMOTION_HUB", "hf")
# Eager-load the emotion model in a startup thread ("1") or lazily on first
# request ("0"). Either way the server comes up immediately.
EMOTION_EAGER_LOAD = os.environ.get("EMOTION_EAGER_LOAD", "1") == "1"

# Save the most recent /api/emotion utterance to disk for diagnosis (local
# only, single file, overwritten each turn). Disable with EMOTION_DEBUG_SAVE=0.
EMOTION_DEBUG_SAVE = os.environ.get("EMOTION_DEBUG_SAVE", "1") == "1"
EMOTION_DEBUG_PATH = BASE_DIR / "debug_last_utterance.wav"

# The 9 raw emotion2vec classes, in model output order.
RAW_EMOTION_CLASSES = [
    "angry", "disgusted", "fearful", "happy", "neutral",
    "other", "sad", "surprised", "unknown",
]

# Coarse mapping (ATHENA calibration): these raw classes collapse to "negative".
NEGATIVE_CLASSES = {"angry", "disgusted", "fearful", "sad"}
# Raw classes never eligible for selection (per talk-llama reference rule).
SKIP_CLASSES = {"neutral", "other", "unknown"}

# Per-class floors on the COARSE label: the best non-neutral raw class is
# emitted only if its score clears the floor of its coarse label; otherwise
# the utterance is "neutral". Start values per ARCHITECTURE.md.
EMOTION_FLOORS = {
    "happy": float(os.environ.get("FLOOR_HAPPY", "0.30")),
    "surprised": float(os.environ.get("FLOOR_SURPRISED", "0.10")),
    "negative": float(os.environ.get("FLOOR_NEGATIVE", "0.35")),
}

# --- TTS ---------------------------------------------------------------------
# Voice-bank (EXPRESSED) emotion set; unknown emotion falls back to "neutral".
EXPRESSED_EMOTIONS = ["neutral", "happy", "sad", "calm", "excited"]
# Built-in pocket-tts voice used for every emotion when the voice bank is
# missing/empty (state ships with kyutai/pocket-tts-without-voice-cloning).
TTS_FALLBACK_VOICE = os.environ.get("TTS_FALLBACK_VOICE", "jane")
# Default catalog voice advertised by GET /api/voices (consistent identity).
TTS_DEFAULT_VOICE = os.environ.get("TTS_DEFAULT_VOICE", "jane")

# --- Voice licensing ---------------------------------------------------------
# License per pocket-tts catalog voice, inherited from each voice's source
# dataset as documented in kyutai/tts-voices (see README "Voice licensing").
# "commercial": False means CC BY-NC or undocumented — such voices are hidden
# from the catalog by default (see ALLOW_NC_VOICES below).
VOICE_LICENSES = {
    # VCTK corpus — CC BY 4.0 (commercial use OK with attribution)
    **{
        name: {"license": "CC-BY-4.0", "commercial": True}
        for name in (
            "anna", "azelma", "charles", "eponine", "eve", "fantine",
            "george", "jane", "mary", "michael", "paul", "vera",
        )
    },
    # Alba MacKenna recording — CC BY 4.0
    "alba": {"license": "CC-BY-4.0", "commercial": True},
    # CC0 (voice donations, LibriVox / Voice-Zero, Kyutai's own recording,
    # Mozilla Common Voice) — unconditional
    **{
        name: {"license": "CC0", "commercial": True}
        for name in (
            "javert", "marius", "bill_boerst", "caro_davy", "peter_yearsley",
            "stuart_bell", "estelle", "giovanni", "lola",
        )
    },
    # Expresso (cosette) / EARS (jean) — CC BY-NC 4.0, non-commercial only
    "cosette": {"license": "CC-BY-NC-4.0", "commercial": False},
    "jean": {"license": "CC-BY-NC-4.0", "commercial": False},
    # No license documented upstream — treated as non-commercial to be safe
    "juergen": {"license": "undocumented", "commercial": False},
    "rafael": {"license": "undocumented", "commercial": False},
}

# Opt-in: expose non-commercial/undocumented voices in the catalog anyway
# (personal/research use only — see README "Voice licensing").
ALLOW_NC_VOICES = os.environ.get("EMOTION_ALLOW_NC_VOICES", "0") == "1"
