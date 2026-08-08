#!/usr/bin/env python3
"""Build the emote-chat voice bank: voices/<emotion>.safetensors + manifest.json.

Contract emotions: neutral | happy | sad | calm | excited
(see ARCHITECTURE.md "Voice bank").

Two build paths:

1. DEFAULT (no flags) — commercial-safe catalog bank. Official pre-exported
   voice states from `kyutai/pocket-tts-without-voice-cloning`
   (languages/english/embeddings/), the only public safetensors in pocket-tts
   state format. The catalog has no emotional variants of one speaker, so each
   contract emotion maps to the commercially-licensed catalog voice whose
   measured prosody (F0 median/variance, RMS energy, speaking rate) best
   matches the emotion. Different speakers per emotion; speaker and license
   are recorded per manifest entry. All five voices are CC BY 4.0 (VCTK /
   Alba MacKenna) — commercial use OK with attribution.

2. OPT-IN (`--expresso`) — Expresso emotional styles, same speaker ex03 for
   every emotion. The Expresso dataset is CC BY-NC 4.0: the resulting bank is
   NON-COMMERCIAL and must not be redistributed. The safetensors that sit next
   to the Expresso clips in kyutai/tts-voices (`*.wav.1e68beda@240.safetensors`)
   are voice embeddings for kyutai's OLDER moshi/delayed-streams TTS (single
   `speaker_wavs` tensor) and DO NOT load in pocket-tts (`_import_model_state`
   expects `module/tensor` keys). To get true pocket-tts states for the
   Expresso styles we must encode the .wav prompts, which requires the gated
   voice-cloning model `kyutai/pocket-tts`: accept the terms at
   https://huggingface.co/kyutai/pocket-tts and log in (`uvx hf auth login`).

Every produced state is verified by actually generating audio with the
(no-cloning) model before the manifest is written.

Run with uv (no project venv needed):

    uvx --with pocket-tts --with huggingface_hub python scripts/build_voice_bank.py
"""

import argparse
import json
import shutil
import sys
import tempfile
from pathlib import Path

VOICES_DIR = Path(__file__).resolve().parent.parent / "voices"
VERIFY_TEXT = "Testing one two three"
SAMPLE_RATE = 24000
MIN_DURATION_S, MAX_DURATION_S = 0.4, 15.0

# --- Opt-in path (--expresso): Expresso styles, speaker ex03 throughout -----
# File names are `exA-exB_<style>_NNN_channelC_...s.wav`; channel1 is speaker
# exA, channel2 speaker exB. All five prompts below are speaker ex03.
# LICENSE: Expresso is CC BY-NC 4.0 — non-commercial, do not redistribute.
EXPRESSO_LICENSE = "CC-BY-NC-4.0"
EXPRESSO_REPO = "kyutai/tts-voices"
EXPRESSO = {
    # emotion: (wav path in repo, speaker, style)
    "neutral": ("expresso/ex04-ex03_default_002_channel2_239s.wav", "ex03", "default"),
    "happy": ("expresso/ex03-ex01_happy_001_channel1_334s.wav", "ex03", "happy"),
    "sad": ("expresso/ex03-ex02_sad-sympathetic_001_channel1_454s.wav", "ex03", "sad"),
    "calm": ("expresso/ex03-ex01_calm_001_channel1_1143s.wav", "ex03", "calm"),
    "excited": ("expresso/ex03-ex01_laughing_001_channel1_188s.wav", "ex03", "laughing"),
}

# --- Default path: official no-cloning catalog states ------------------------
# Chosen from a prosody survey of all 22 English catalog voices (fixed sentence,
# measured F0 median/std, RMS, speaking rate). Rationale in voices/manifest.json.
# Only commercially-licensed voices (CC BY 4.0) are used so the default bank is
# safe to redistribute (with attribution).
CATALOG_REPO = "kyutai/pocket-tts-without-voice-cloning"
CATALOG_PATH = "languages/english/embeddings/{name}.safetensors"
CATALOG = {
    # emotion: (catalog voice name, speaker/source id, license)
    # All five are female voices in a similar register so the assistant keeps a
    # coherent persona even though the un-gated catalog has no single speaker
    # with multiple emotional styles. Measured prosody (fixed sentence):
    #   azelma  F0 229 Hz, F0 std 48, RMS .143          -> highest arousal
    #   eve     F0 209 Hz (clearly female, bright register) -> cheerful
    #   alba    F0 139 Hz, F0 std 36, RMS .229 (pocket-tts default voice)
    #   vera    F0 171 Hz, F0 std 25 (flattest contour) -> even, calm
    #   eponine F0 162 Hz, RMS .109 (softest), 18.6 chars/s (slow) -> subdued
    # (happy was previously cosette — Expresso, CC BY-NC — replaced by eve to
    # keep the default bank commercial-safe.)
    "neutral": ("alba", "alba-mackenna (casual)", "CC-BY-4.0"),
    "happy": ("eve", "vctk p361", "CC-BY-4.0"),
    "sad": ("eponine", "vctk p262", "CC-BY-4.0"),
    "calm": ("vera", "vctk p229", "CC-BY-4.0"),
    "excited": ("azelma", "vctk p303", "CC-BY-4.0"),
}


def wav_duration_ok(audio) -> tuple[bool, float]:
    duration = audio.numel() / SAMPLE_RATE
    return MIN_DURATION_S <= duration <= MAX_DURATION_S, duration


def verify_states(model, bank: dict[str, Path]) -> dict[str, float]:
    """Render VERIFY_TEXT with every state; raise if any render is implausible."""
    durations = {}
    for emotion, path in bank.items():
        state = model.get_state_for_audio_prompt(path)
        audio = model.generate_audio(state, VERIFY_TEXT)
        ok, duration = wav_duration_ok(audio)
        if not ok:
            raise RuntimeError(
                f"{emotion}: generated {duration:.2f}s from {path.name}, "
                f"outside plausible range"
            )
        durations[emotion] = duration
        print(f"  verify {emotion:8s} -> {duration:.2f}s of audio  OK")
    return durations


def build_from_expresso(model) -> dict | None:
    """Export pocket-tts states from Expresso wav prompts (needs cloning model)."""
    if not model.has_voice_cloning:
        return None
    from huggingface_hub import hf_hub_download
    from pocket_tts import export_model_state

    print("Voice-cloning model available: exporting Expresso ex03 states…")
    manifest, bank = {}, {}
    for emotion, (wav_path, speaker, style) in EXPRESSO.items():
        local_wav = hf_hub_download(EXPRESSO_REPO, wav_path)
        state = model.get_state_for_audio_prompt(Path(local_wav), truncate=True)
        dest = VOICES_DIR / f"{emotion}.safetensors"
        export_model_state(state, dest)
        print(f"  exported {emotion:8s} <- {wav_path} ({style})")
        bank[emotion] = dest
        manifest[emotion] = {
            "file": dest.name,
            "source": f"hf://{EXPRESSO_REPO}/{wav_path}",
            "speaker": speaker,
            "license": EXPRESSO_LICENSE,
        }
    return {"manifest": manifest, "bank": bank}


def build_from_catalog() -> dict:
    """Copy official pre-exported no-cloning states into the bank."""
    from huggingface_hub import hf_hub_download

    print("Using official no-cloning catalog states…")
    manifest, bank = {}, {}
    for emotion, (name, speaker, license_id) in CATALOG.items():
        repo_path = CATALOG_PATH.format(name=name)
        local = hf_hub_download(CATALOG_REPO, repo_path)
        dest = VOICES_DIR / f"{emotion}.safetensors"
        shutil.copyfile(local, dest)
        print(f"  fetched {emotion:8s} <- {name}")
        bank[emotion] = dest
        manifest[emotion] = {
            "file": dest.name,
            "source": f"hf://{CATALOG_REPO}/{repo_path}",
            "speaker": speaker,
            "license": license_id,
        }
    return {"manifest": manifest, "bank": bank}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Build the emote-chat voice bank "
            "(voices/<emotion>.safetensors + manifest.json)."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Build paths:\n"
            "  default      Commercial-safe bank from the public pocket-tts\n"
            "               catalog (kyutai/pocket-tts-without-voice-cloning).\n"
            "               Five CC BY 4.0 voices (VCTK / Alba MacKenna), one\n"
            "               per emotion, mapped by measured prosody. Safe to\n"
            "               use and redistribute commercially with attribution.\n"
            "  --expresso   Same-speaker (ex03) emotional bank from the Expresso\n"
            "               clips in kyutai/tts-voices. Requires access to the\n"
            "               GATED voice-cloning model kyutai/pocket-tts (accept\n"
            "               terms + `uvx hf auth login`). Expresso is\n"
            "               CC BY-NC 4.0: the resulting bank is NON-COMMERCIAL\n"
            "               and must not be redistributed.\n"
        ),
    )
    parser.add_argument(
        "--expresso",
        action="store_true",
        help=(
            "build the same-speaker Expresso bank (CC BY-NC 4.0, non-commercial; "
            "requires the gated kyutai/pocket-tts voice-cloning model)"
        ),
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()

    from pocket_tts import TTSModel

    VOICES_DIR.mkdir(exist_ok=True)
    # load_model() tries the gated voice-cloning weights first and silently
    # falls back to kyutai/pocket-tts-without-voice-cloning.
    model = TTSModel.load_model()

    if args.expresso:
        print(
            "=" * 72 + "\n"
            "WARNING: building the Expresso emotion bank.\n"
            "The Expresso dataset is licensed CC BY-NC 4.0 (NON-COMMERCIAL).\n"
            "The resulting voice bank is for personal/research use only and\n"
            "MUST NOT be redistributed or used commercially.\n"
            + "=" * 72
        )
        result = build_from_expresso(model)
        if result is None:
            print(
                "No access to gated kyutai/pocket-tts (voice cloning) — cannot\n"
                "build the Expresso bank. Accept the terms at\n"
                "https://huggingface.co/kyutai/pocket-tts, run `uvx hf auth login`,\n"
                "then re-run with --expresso. Or run without --expresso to build\n"
                "the commercial-safe catalog bank."
            )
            sys.exit(1)
    else:
        result = build_from_catalog()

    print("Verifying every state renders…")
    verify_states(model, result["bank"])

    manifest_path = VOICES_DIR / "manifest.json"
    with tempfile.NamedTemporaryFile(
        "w", dir=VOICES_DIR, suffix=".tmp", delete=False
    ) as tmp:
        json.dump(result["manifest"], tmp, indent=2)
        tmp.write("\n")
    Path(tmp.name).replace(manifest_path)
    print(f"Wrote {manifest_path}")


if __name__ == "__main__":
    sys.exit(main())
