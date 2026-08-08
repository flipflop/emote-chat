# Emote Standalone Research

> **North star (owner's words): a self-contained executable — low end-user complexity,
> great developer experience.** Every trade-off resolves toward this: one artifact to
> install, zero runtime prerequisites, works from any folder, first run "just talks".
> Elegance of implementation is subordinate to simplicity of use. If a capability (e.g.
> the full emotion bank) conflicts with self-containment, the default ships simple and
> the capability becomes opt-in.

**Goal:** determine how to turn `emote` (see `DESIGN.md` in
[emote-cli](https://github.com/flipflop/emote-cli)) into a truly
standalone, run-from-anywhere CLI — single distributable binary, embedded local TTS, no
Python runtime, no emote-chat server required (server optionally used as a richer
backend when detected). Working hypothesis: **Go + sherpa-onnx**, to be confirmed or
refuted by this research. Learnings feed a future stable implementation.

## Questions to answer

1. **Engine (primary candidate):** does sherpa-onnx's pocket-tts support match our needs —
   arbitrary/custom voice states (our `jane` + Expresso emotion bank safetensors), quality
   and latency parity on Apple Silicon, model artifact licensing?
2. **Engine landscape:** if sherpa-onnx pocket-tts falls short, what embedded-TTS
   alternatives exist for a Go binary (kokoro, piper/VITS, matcha, others)? Voice licensing
   for open source, expressiveness/emotion options, disk/RAM/latency budgets.
3. **Go shell:** audio playback library vs shelling out; cgo implications of sherpa-onnx
   bindings for cross-compilation and static binaries; first-run model download pattern;
   config/hooks/JSON parity with the Python reference; distribution (brew/releases).

## Deliverables

- `findings/01-sherpa-onnx.md` — engine deep dive (hands-on if feasible)
- `findings/02-tts-landscape.md` — comparative table + recommendation per criterion
- `findings/03-go-shell.md` — architecture, risks, build/distribution plan
- `RECOMMENDATION.md` — synthesis (written by the director after review)

## Constraints carried over from emote

Five expressed emotions (neutral/happy/sad/calm/excited) or graceful degradation to
text-driven prosody; default voice must be commercially clean (CC BY/CC0); M1 Mac 32 GB
is the reference machine; hook latency budget: first audio within ~2 s of hook fire.
