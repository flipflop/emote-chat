# Vendored: MoonshineJS

- **Source:** https://github.com/moonshine-ai/moonshine-js (`dist/moonshine.min.js`)
- **Version:** 0.2.0 (`@moonshine-ai/moonshine-js`, from its `package.json`)
- **License:** MIT (English STT model) — see `LICENSE` in this folder.

On-device speech-to-text used by the Voice Notes feature
(`assets/voice-notes.js`, lazily `import()`ed on first use). All **audio
processing happens locally** in the browser — no audio ever leaves the device
and none is stored; only transcript text is kept.

Note: at runtime the library fetches the ONNX runtime, the audio worklet, and
the Moonshine model weights from CDNs (`cdn.jsdelivr.net`,
`download.moonshine.ai`) — so the **first** use of voice notes needs a network
connection; the browser caches those assets, after which it works offline.

## Note — `assets/` is git-ignored

The mirrored `assets/` (model weights, ONNX-runtime wasm, TEN-VAD wasm, audio worklet — ~85 MB)
is **excluded from git** (see the repo-root `.gitignore`). On a fresh clone it will be missing; the
on-device STT (`stt-service.js` points `Settings.BASE_ASSET_PATH` at these local files) won't load
until they're restored. Restore by copying an existing local `assets/` back in, or by re-fetching
each file from the upstream URLs recorded in `assets/manifest.json`
(`download.moonshine.ai` / `cdn.jsdelivr.net`). Not required for the game's current
TTS-instruction mode, which runs with speech off.
