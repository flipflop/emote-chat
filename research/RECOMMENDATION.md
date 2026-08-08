# Recommendation: build standalone emote in Go on sherpa-onnx

*Director's synthesis of findings/01–03 (2026-08-05). North star: self-contained
executable, low end-user complexity, great DX.*

## Verdict: GO — proceed, with the architecture below

The hypothesis survived contact with the evidence. sherpa-onnx added pocket-tts in
v1.12.24 with a Go API from day one; hands-on on this machine (int8, 98 MB model):
model load 0.64 s, **first audio 0.25–0.8 s**, RTF ≈ 0.17 — four times inside our 2 s
hook budget. Engine Apache-2.0, model + conversion CC BY 4.0. Commercially clean.

## The voice story (the decisive finding)

sherpa-onnx does NOT load pocket-tts safetensors voice states. It does **zero-shot
cloning from a reference WAV** (`GenerationConfig.ReferenceAudio`, Mimi-encoded, cached).
This looked like the deal-breaker; it is actually the clean solution:

- **jane ships.** Her source is `kyutai/tts-voices/vctk/p339_023_enhanced.wav` —
  CC BY 4.0, a few hundred KB. The binary's first-run download fetches the model
  (98 MB) + jane's reference wav, and the default voice matches the rest of the
  emote/emote-chat family. (Finding 02's "no jane" concern resolved: it searched for
  *states*; sherpa wants *wavs*, and jane's wav is public.)
- **The Expresso emotion bank cannot ship** (CC BY-NC, both Expresso and EARS). Per the
  north star, the default is jane with text-driven prosody, and emotional-range packs
  are opt-in: `emote voices add-emotional` fetches NC-licensed reference wavs behind an
  explicit non-commercial acknowledgment (mirrors emote-chat's `--expresso`), or the
  user points at any 10 s reference wavs of their own (`emote voices add <emotion> <wav>`
  — self-recorded clips are licensing-free and genuinely fun).
- Long-term nicety: source/commission CC0 emotional reference clips → a shippable
  default emotion pack. Tracked as an open wish, not a blocker.

## Architecture

One Go binary, three tiers discovered at runtime, invisible to the user:
1. **Embedded** (default): sherpa-onnx pocket-tts int8, models in `~/.cache/emote/`
   (sha256, resume, progress bar; downloaded on first interactive run — NEVER from a
   hook; hooks stay silent until provisioned).
2. **Server** (auto-enrichment): if emote-chat responds on :8123, use it — always-warm
   model, full local emotion bank, shared voice config.
3. **None**: friendly message, hooks no-op silently.

Playback: ebitengine/oto v3 (pure Go) in a detached `emote __play` self-exec child,
preserving the pidfile/interrupt contract; `afplay` fallback by config. CLI: stdlib
`flag`. Text engine, sentiment, hooks, config: direct port from the Python reference,
with the shared `testdata/` fixtures run through a Python-vs-Go `--quiet` diff harness
for behavioral parity.

## Top risks (ranked, from findings/03 + 01)

1. **cgo dylib rpath** — sherpa dylibs link with module-cache rpaths; shipped naively the
   binary crashes on user machines. Mitigation: per-OS CI builds, `@loader_path` rpath
   rewrite, quill sign+notarize including dylibs; Homebrew formula sidesteps most of it.
2. **Zero-shot jane fidelity** — cloned-from-wav jane may not sound identical to
   state-based jane. Mitigation: A/B listening test in the first prototype week.
3. **Sentence-level LM pass** — long summaries pay per-sentence latency. Mitigation:
   summarised mode's max_sentences cap already bounds this.
4. **sherpa API stability** — pocket-tts support is 6 months old. Mitigation: pin
   versions; the Python emote remains the reference fallback.
5. **NC leakage** — emotional packs must never end up in the repo/release artifacts.
   Mitigation: packs are runtime downloads with acknowledgment, never build inputs.

## Build plan (phases, from findings/03 adjusted)

- **P1 — engine spike (2–3 days):** Go binary that renders jane from her VCTK wav via
  sherpa-onnx on macOS; A/B vs Python jane; validate the dylib-shipping fix on a clean
  machine/user account.
- **P2 — port (5–8 days):** config/extract/sentiment/hooks/logo/main in Go; parity
  harness green against the 110-test Python behavior; oto playback + interrupt.
- **P3 — packaging (3–4 days):** goreleaser matrix, own Homebrew tap, quill notarization,
  first-run model provisioning UX.
- **P4 — emotion packs (2–3 days):** `emote voices add/add-emotional`, server-tier
  auto-detection polish.

Total ≈ 12–18 focused days. The Python [emote-cli](https://github.com/flipflop/emote-cli)
stays as reference implementation and test oracle; the Go project should start as a fresh
sibling folder (this became [emote-go](https://github.com/flipflop/emote-go)) once the P1
spike is approved.
