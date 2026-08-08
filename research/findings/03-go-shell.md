# Findings 03 — Go shell: playback, cgo, model download, porting parity, distribution

Research spike for question 3 of `../BRIEF.md`. Reference implementation examined:
[emote-cli](https://github.com/flipflop/emote-cli) (Python stdlib, ~1,600 LOC source +
~1,360 LOC tests; contract in its `DESIGN.md`). Date: 2026-08-04.

---

## 1. Audio playback: library vs shelling out

### Library landscape (2026)

| Option | Status | cgo? | Notes |
|---|---|---|---|
| [ebitengine/oto v3](https://github.com/ebitengine/oto) | Active, v3, 1.9k★, the Ebitengine engine's audio layer | **No** on macOS/Win/Linux | macOS: AudioToolbox/AVFoundation via purego. Windows: WASAPI/WinMM. Linux: pure-Go PulseAudio ([jfreymuth/pulse](https://github.com/jfreymuth/pulse)) with ALSA fallback (`libasound.so.2` dlopen'd at runtime). Raw PCM in via `io.Reader`; no decoders bundled. |
| [gopxl/beep](https://github.com/gopxl/beep) | Maintained community fork of faiface/beep (original [unmaintained since 2022](https://github.com/faiface/beep)) | No (uses oto) | High-level: WAV/MP3/FLAC decoders, mixing, volume, seek. Thin (~1k LOC core) over oto. |
| malgo (miniaudio binding) | Maintained | **Yes** | Full-duplex capture+playback; overkill for play-only, and re-introduces cgo. |

oto is the clear library choice: pure Go on all three target OSes, actively maintained,
and WAV-PCM16 header parsing is ~50 lines of code (or take beep's WAV decoder), so beep
is optional sugar.

### But: emote's process model argues against naive in-process playback

The Python reference (`emote_cli/tts.py`) is deliberately **fire-and-forget**: the hook
process writes WAVs, spawns one detached `/bin/sh -c "afplay a && afplay b; rm -f …"`
session (`start_new_session=True`), records the child pid in
`~/.config/emote/afplay.pid`, and **exits immediately**. Interrupt = `killpg(pid)` from
the next invocation; `interrupt:false` = skip if pidfile pid is alive. DESIGN.md hard
requirement: hook entrypoints "finish fast".

In-process oto playback breaks this: audio dies when the process exits, so `emote hook
stop` would have to stay alive for the whole utterance (10–30 s), holding Claude Code's
hook slot open. Unacceptable.

### Recommended strategy: **self re-exec player child, oto inside the child**

1. `emote` synthesizes WAV(s) to `$TMPDIR`, then re-execs **itself** detached:
   `emote __play file1.wav file2.wav …` with `Setsid: true`
   (`syscall.SysProcAttr{Setsid: true}` on Unix; `CREATE_NEW_PROCESS_GROUP |
   DETACHED_PROCESS` on Windows), stdio to `/dev/null`, and writes the child pid to the
   pidfile. Parent exits immediately — identical semantics to today.
2. The hidden `__play` mode decodes WAV headers, streams PCM through oto sequentially,
   deletes the files, exits. Single binary, no external player dependency, works the
   same on macOS/Linux/Windows.
3. Interrupt/pidfile logic ports verbatim: `syscall.Kill(-pid, SIGTERM)` (process
   group) on Unix, `TerminateProcess`/taskkill on Windows; stale-pid probe via
   `syscall.Kill(pid, 0)` / `OpenProcess`.
4. **Escape hatch:** keep a config key `player` (default `"builtin"`). `player:
   "afplay"` (or any command template) shells out exactly like the Python version —
   zero-risk fallback on macOS and a debugging aid. Shelling out remains the right
   *fallback*, not the primary path, because Linux has no universally present player
   (`aplay` = ALSA-only, `paplay` = Pulse-only, neither guaranteed) and Windows
   PowerShell `Media.SoundPlayer` is slow to start and awkward to kill.

This keeps hook latency at "synthesis time + ~10 ms spawn", preserves the exact
interrupt contract, and stays one static-ish binary.

---

## 2. cgo reality check

### The facts

- **sherpa-onnx Go bindings require cgo.** The official structure
  ([docs](https://k2-fsa.github.io/sherpa/onnx/go-api/index.html)) is one wrapper
  ([sherpa-onnx-go](https://github.com/k2-fsa/sherpa-onnx-go)) over three per-OS
  packages (`sherpa-onnx-go-macos` / `-linux` / `-windows`) that ship **prebuilt
  libraries** — you never compile the C++ yourself.
- **They are dynamic, not static.** `sherpa-onnx-go-macos/build_darwin_arm64.go` links
  `-lsherpa-onnx-c-api -lonnxruntime` with
  `-Wl,-rpath,${SRCDIR}/lib/aarch64-apple-darwin` — i.e. the rpath points into the **Go
  module cache on the build machine**. A binary copied to another machine won't find
  the dylibs. Windows docs explicitly say "copy the DLLs next to the exe". So
  distribution requires shipping `libsherpa-onnx-c-api.dylib` + `libonnxruntime.dylib`
  (~15–25 MB) and rewriting the install name/rpath (`install_name_tool -add_rpath
  @executable_path/../lib` or, better, `@loader_path`-relative), or rebuilding
  sherpa-onnx from source with `BUILD_SHARED_LIBS=OFF` + static onnxruntime to get a
  genuinely self-contained binary (supported by sherpa-onnx's CMake; this is what its
  own release binaries do).
- **cgo kills easy cross-compilation.** `CGO_ENABLED` defaults to 0 when
  cross-compiling; external/static linking cross-OS needs a full foreign toolchain
  ([GoReleaser's own docs call cgo cross-compiles "tricky… won't work out of the
  box"](https://goreleaser.com/limitations/cgo/)).

### Patterns real projects use (in order of practicality for us)

1. **Per-OS native CI builds** (the boring, reliable one): a GitHub Actions matrix —
   `macos-14` (arm64), `macos-13` (x86_64), `ubuntu` (amd64 + arm64 via
   qemu/self-hosted), `windows` — each building natively with cgo, then a merge step
   collects artifacts into one release. GoReleaser Pro has split/merge built in; OSS
   GoReleaser can do it with per-job `--single-target` + a final publish job. **This is
   the recommendation.**
2. **`zig cc` as cross C compiler** ([goreleaser example
   repo](https://github.com/goreleaser/goreleaser-example-zig-cgo)): works well
   Linux↔Linux-arches and for Windows, but **cannot target macOS from Linux** — Apple
   doesn't redistribute the Darwin SDK/system libs — and macOS is our primary platform.
   Useful only as an optimization for the Linux matrix rows later.
3. **Prebuilt dylibs + runtime loading (no build-time link at all):** see "pure-Go
   path" below.

### Is a pure-Go path possible?

- **Truly pure-Go ONNX inference** (no native lib at all): no. onnx-go/gorgonia are
  abandoned/incomplete for modern opsets; the ONNX-in-Go reimplementations can't run
  VITS/Kokoro-class graphs. Not viable.
- **Pure-Go *binary*, native lib loaded at runtime:** yes, and it's interesting.
  [onnxruntime-purego](https://github.com/shota3506/onnxruntime-purego) and
  [amikos-tech/pure-onnx](https://github.com/amikos-tech/pure-onnx) call the ONNX
  Runtime C API through [purego](https://github.com/ebitengine/purego) (dlopen, no
  cgo); [yalue/onnxruntime_go](https://pkg.go.dev/github.com/yalue/onnxruntime_go)
  does the same with a thin cgo shim but no build-time linking. The binary is then
  fully cross-compilable, and `libonnxruntime.{dylib,so,dll}` can be **downloaded at
  first run alongside the models** (same downloader, same checksums). The same purego
  trick works against `libsherpa-onnx-c-api` (its C API passes config structs by
  pointer, which purego handles), but you'd be hand-mirroring C struct layouts in Go —
  brittle across sherpa-onnx versions.
- **The catch even without sherpa-onnx:** TTS is not just ONNX. Piper/VITS and Kokoro
  need a phonemizer text frontend (espeak-ng — C), which sherpa-onnx bundles. Raw
  onnxruntime-in-Go means reimplementing/embedding phonemization. Only viable if
  finding 01/02 lands on a model with a simple (char/grapheme or bundled-lexicon)
  frontend.

**Recommendation:** accept cgo, use the official `sherpa-onnx-go` per-OS packages, do
per-OS CI builds, and ship the two dylibs inside the release archive with
`@loader_path`-relative rpaths (macOS) / same-dir loading (Windows) / `$ORIGIN` rpath
(Linux). Budget a stretch task to build sherpa-onnx static and drop the dylibs
entirely. Keep the purego route as the documented plan-B if cgo friction dominates.

---

## 3. First-run model download

### The pattern to copy (Ollama-style, industry standard)

- **Location:** `${XDG_CACHE_HOME:-~/.cache}/emote/models/` (macOS: honor
  `~/Library/Caches/emote` OR just use `~/.cache` consistently like Ollama's
  `~/.ollama` — pick one and document it; `EMOTE_MODELS` env override). Content-address
  the files: `blobs/sha256-<digest>`, with a tiny `manifest.json` mapping
  voice/model-name → blob digests + version. This makes upgrades and integrity checks
  trivial and dedupes shared files (e.g. tokenizer shared by voices).
- **Integrity:** publish SHA-256 in the manifest (served from the GitHub release
  itself); verify while streaming (hash the stream, not a re-read); write to
  `*.partial` then atomic-rename only after the hash matches.
- **Resume:** HTTP `Range` request when a `*.partial` exists (GitHub releases and
  Hugging Face both support Range); re-hash from zero on resume completion (hash state
  can't be resumed → just re-read the finished file once, it's local and fast).
- **Progress:** human progress bar on TTY (`schollz/progressbar` or hand-rolled — bytes,
  %, ETA), plain periodic log lines when not a TTY. **Never trigger the download from a
  hook**: hooks must stay silent/fast, so a hook that finds models missing logs one line
  and exits 0; the download runs only from interactive commands (`emote`, `emote
  doctor`, or an explicit `emote setup`), which also gives the ~2 s first-audio budget a
  fighting chance afterwards.
- **Locking:** `flock` on a lockfile in the cache dir so two concurrent invocations
  don't double-download.

Effort: this is a well-trodden ~300-line module; 1–2 days including tests against
`httptest` with Range simulation.

### How Homebrew handles multi-hundred-MB model deps

Survey result: **they don't put models in the formula.** Three observed patterns:

1. **App downloads at first use** — Ollama (`brew install ollama` installs the binary
   only; models pulled on demand into `~/.ollama`). This is the norm for model-hungry
   CLIs and what users now expect.
2. **Formula ships a helper script** —
   [whisper-cpp](https://formulae.brew.sh/formula/whisper-cpp) installs
   `whisper-cpp-download-ggml-model`; the user fetches models explicitly.
3. Formula `resource` blocks for big blobs exist but are frowned on for 100 MB+ payloads
   (slows `brew install`/CI, bloats bottles, and homebrew-core reviewers push back);
   only reasonable in a private tap, and still worse UX than (1).

**Recommendation:** pattern 1 — brew installs the ~10–30 MB binary (+dylibs); first
interactive run offers/performs the model download with checksum + resume + progress.
`emote doctor` reports model presence and re-verifies hashes.

---

## 4. Porting parity: Python → Go

### Module map

| Python (LOC src/test) | Go equivalent | Notes / gotchas | Effort |
|---|---|---|---|
| `emote` launcher | — | `main` package; single binary replaces launcher | 0 |
| `main.py` argparse (254) | **stdlib `flag` + hand-rolled subcommand dispatch** — the surface (9 subcommands, 5 flags) doesn't justify cobra's weight/deps; cobra is fine too, but stdlib keeps the binary lean and dependency-audit trivial. Exit codes 0/1/2 contract ports directly. | 1 d |
| `config.py` (105/122) | `config.go`: struct + `encoding/json`, env overrides (`EMOTE_SERVER/MODE/ENABLED`), `os.UserConfigDir()`-based path with `~/.config/emote` kept for parity | 0.5 d |
| `extract.py` (460/331) | `extract.go`: the **hardest parity item** — regex-heavy markdown→utterance pipeline (ANSI strip, fence→code_summary, tables, URL/path shortening, per-mode selection). Go `regexp` is RE2: no backreferences/lookahead — audit every Python regex; a few will need rewrites as scanners. Port test fixtures first (see below). | 2.5–3 d |
| `sentiment.py` (155/170) | `sentiment.go`: weighted word-boundary lexicon; deterministic tie-break. `\b` semantics match RE2; straightforward. | 0.5–1 d |
| `hooks.py` (453/476) | `hooks.go`: two halves. (a) Transcript JSONL: stream with `bufio.Scanner` (**raise the buffer cap** — transcript lines exceed the 64 KB default; use `scanner.Buffer(make([]byte,1<<20), 64<<20)` or `bufio.Reader.ReadString`), accumulate text blocks **per `message.id` preserving first-appearance order, last id with text wins** — port the Python algorithm exactly, incl. `_anon_N` synthesis for id-less lines. (b) settings.json merge: decode into `map[string]any`, mutate only `hooks.Stop`/`hooks.Notification` lists, marker-string (`"emote hook"`) removal, refuse-to-clobber on unparseable file, 2-space indent + trailing newline on write. **Key risk: `encoding/json` maps lose key order** (Python's dict preserves it) — settings.json will be rewritten with keys sorted; acceptable but call it out, or keep order with a custom ordered-map decode if users complain. Non-negotiable: hook path always exits 0, never prints to stderr noise. Log ring-truncation (200 KB, line-aligned halving) ports directly. | 1.5–2 d |
| `tts.py` (157/262) | `tts.go` + `player.go`: engine call is **in-process sherpa-onnx** instead of HTTP POST (the big semantic change); keep the run-merging (`merge_runs`: adjacent same-emotion, punctuation-terminated join) byte-for-byte; pidfile/interrupt per §1; optional HTTP mode retained for "server as richer backend when detected" (health probe → prefer server, fall back to embedded). | 2–3 d (excl. engine eval, covered by findings 01/02) |
| `logo.py` (71) | `logo.go`: truecolor ANSI gradient, TTY detection (`golang.org/x/term.IsTerminal` or `os.Stat` mode on stdout). Trivial. | 0.25 d |
| model downloader (new) | `download.go` per §3 | 1–2 d |
| `tests/` (1,360 LOC) | Go **table tests**; port the synthetic fixtures (transcripts with code fences/ANSI/tables, settings.json corpora, JSONL edge cases) into `testdata/` + `//go:embed`, so the *same fixture files* can be run by both implementations during the transition — a cheap parity harness (run Python `--quiet` vs Go `--quiet` over shared fixtures, diff output). `httptest.Server` replaces the threaded `http.server` mock; `t.TempDir()` replaces tempfile dances. | 2.5–3 d |
| CI / goreleaser / brew / signing | per §5 | 2–3 d |

**Honest total: 14–20 person-days** for a parity port with tests and distribution,
*excluding* TTS-engine bring-up (findings 01/02) and excluding voice/model curation.
The fat tails are `extract.py` regex parity and macOS signing/notarization plumbing.

---

## 5. Distribution

- **goreleaser + GitHub Releases + own Homebrew tap** (`flipflop/homebrew-emote`) is
  the standard stack and fits: goreleaser's `brews:` section auto-generates and pushes
  the formula on release. Because of cgo (§2), use the **matrix-build + merge** layout
  rather than one Linux runner cross-compiling everything.
- **Archive layout (macOS/Linux):** `emote` binary + `lib/` dylibs (until static-link
  stretch goal lands); formula installs both and `bin.install`s a shim or relies on
  `@loader_path/../lib` rpath. Windows: zip with DLLs beside the exe.
- **macOS Gatekeeper:** binaries downloaded by a *browser* get quarantined and, since
  Catalina, must be **signed and notarized** to run. Two mitigations:
  - `brew install` (curl) does **not** set the quarantine xattr, so the brew path works
    even unsigned — this is why many taps get away without notarization. But direct
    GitHub-release downloads won't, and unsigned arm64 binaries can hit the stricter
    Apple-Silicon signature requirement (ad-hoc signature minimum).
  - Proper fix: **[anchore/quill](https://github.com/anchore/quill)** — sign + notarize
    Mach-O binaries from any platform (no Xcode, works in Linux CI), wired into
    goreleaser post-build hooks; ad-hoc-sign snapshots, full sign+notarize on tags
    ([worked examples](https://jaredallard.dev/notarizating-golang-applications-with-goreleaser/),
    [goreleaser discussion #3350](https://github.com/orgs/goreleaser/discussions/3350)).
    Requires a paid Apple Developer ID ($99/yr) for the Developer ID Application cert +
    notary API key. **Recommendation:** ship v0 via brew tap (unsigned but ad-hoc
    signed for arm64 correctness); add quill notarization before promoting direct
    downloads. Remember the **dylibs must be signed too**, not just the main binary.
- Models are *not* in any artifact (§3); the release also hosts the model manifest so
  binary and model versions pin together.

---

## Risk register (top 5, ranked)

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | **cgo + dylib distribution on macOS**: sherpa-onnx-go's rpath points at the build machine's module cache; naive releases crash with `dyld: Library not loaded` on user machines | High (certain if unhandled) | High | Ship dylibs in archive, rewrite rpath to `@loader_path` in CI (`install_name_tool`), sign dylibs too; stretch goal: static rebuild of sherpa-onnx to eliminate class of problem |
| 2 | **Engine shortfall** (owned by findings 01/02 but shapes the shell): if sherpa-onnx can't load the jane/Expresso emotion bank, the whole embedded-TTS premise wobbles | Medium | High | Shell keeps the HTTP client path as first-class (server-preferred mode already in DESIGN); emotion→voice mapping isolated behind one interface so engine swap is contained |
| 3 | **extract.py parity drift**: RE2 vs Python `re` differences produce subtly different speech; users notice regressions immediately | Medium-High | Medium | Port fixtures first; shared-fixture diff harness (Python `--quiet` vs Go `--quiet`) run in CI during transition |
| 4 | **Playback child-process semantics on Windows** (no setsid/killpg; detach + kill-tree differ) | Medium | Medium | `__play` re-exec design isolates all platform quirk in one file; Windows can slip to "best effort interrupt" v0 (macOS is the reference platform) |
| 5 | **Notarization/signing friction** (Apple account, cert handling in CI, dylib signing order) delays release | Medium | Low-Medium | Brew-tap-first launch (no quarantine xattr) decouples shipping from notarization; quill added on its own track |

---

## Build plan sketch

**Phase 0 — walking skeleton (2–3 d).** `go mod init`; `main.go` + `config.go` +
`logo.go`; `emote hook stop` reading JSONL → print-only (`--quiet` path); shared
`testdata/` fixtures imported from the Python repo; CI running `go test` on
macOS-arm64 + Linux.

**Phase 1 — parity core (4–5 d).** `extract.go` + `sentiment.go` against ported table
tests; `hooks.go` install/uninstall/status with settings.json merge tests; Python↔Go
fixture-diff harness green.

**Phase 2 — sound (4–6 d).** `player.go` (`__play` re-exec, oto, pidfile/interrupt,
afplay fallback); `tts.go` with the engine interface — HTTP backend first (instant
parity with today's server), then embedded sherpa-onnx backend per findings 01;
`download.go` (blobs, sha256, resume, progress, flock); `emote doctor` extended to
models + dylibs.

**Phase 3 — ship it (3–4 d).** goreleaser matrix builds (macos-arm64/x86_64, linux
amd64, windows amd64), rpath fix-up + ad-hoc signing in CI, archives with `lib/`,
Homebrew tap auto-publish, README install docs. Stretch: quill notarization; static
sherpa-onnx build; zig-cc for extra Linux arches.

Total ≈ 14–18 focused days to a brew-installable v0, matching the §4 estimate.

---

### Sources

- [ebitengine/oto](https://github.com/ebitengine/oto) · [gopxl/beep](https://pkg.go.dev/github.com/gopxl/beep) · [faiface/beep (orig.)](https://github.com/faiface/beep)
- [sherpa-onnx Go API docs](https://k2-fsa.github.io/sherpa/onnx/go-api/index.html) · [sherpa-onnx-go-macos build flags](https://github.com/k2-fsa/sherpa-onnx-go-macos)
- [GoReleaser cgo limitations](https://goreleaser.com/limitations/cgo/) · [goreleaser zig-cgo example](https://github.com/goreleaser/goreleaser-example-zig-cgo) · [Bytebase cgo+goreleaser+GHA](https://www.bytebase.com/blog/how-to-cross-compile-with-cgo-use-goreleaser-and-github-action/)
- [onnxruntime-purego](https://github.com/shota3506/onnxruntime-purego) · [amikos-tech/pure-onnx](https://github.com/amikos-tech/pure-onnx) · [yalue/onnxruntime_go](https://pkg.go.dev/github.com/yalue/onnxruntime_go)
- [Homebrew whisper-cpp formula](https://formulae.brew.sh/formula/whisper-cpp) (model-download-script pattern)
- [anchore/quill](https://github.com/anchore/quill) · [Notarizing Go apps with GoReleaser](https://jaredallard.dev/notarizating-golang-applications-with-goreleaser/) · [goreleaser discussion #3350](https://github.com/orgs/goreleaser/discussions/3350)
