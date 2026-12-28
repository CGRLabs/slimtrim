# SlimTrim Rust Rewrite — Plan

## 0. The "famous Rust GUI" question

| Option | What it is | Binary / weight | Fit for SlimTrim |
|---|---|---|---|
| **egui / eframe** (recommended) | Pure-Rust immediate-mode GUI by Emil Ernerfeldt; the most famous Rust-native GUI. Custom `Painter` API for waveforms | ~3–8 MB Lite; no WebView, no browser runtime | **Best fit.** Full control over a 60 fps waveform canvas, custom DAW look, tiny binary, same look on Windows/Linux/macOS. Needs `rfd` for native file/save dialogs; widgets look custom rather than OS-native |
| **Slint** | Declarative `.slint` UI language + Rust logic, native-looking widgets | ~5–15 MB | Good if you want native-looking controls and declarative layout; waveform still needs a custom canvas/image element |
| **iced** | Elm-style pure-Rust GUI on wgpu | ~10–20 MB | Clean architecture, but heavier dependency graph and less direct low-level canvas control than egui |
| **Tauri** | Rust backend + system WebView + HTML/JS UI | ~3–10 MB Rust side, but **still a JS/HTML app** | Small installer, but does *not* satisfy "rewrite it all in Rust" and still depends on WebView2; heaviest developer setup |

**Recommendation: eframe/egui.** It directly solves the "super heavy" complaint (no Electron, no Chromium, no WebView2, no bundled FFmpeg in core) and gives the waveform exactly the pixel-level control it needs.

## 1. Target architecture (Cargo workspace)

```
slimtrim-rs/
├── Cargo.toml              # workspace
├── crates/
│   ├── slimtrim-core/      # pure Rust, no GUI deps
│   │   ├── audio.rs        # AudioBuffer (Vec<Vec<f32>>), sample rate, channels
│   │   ├── decode.rs       # symphonia: wav/mp3/ogg/opus/flac/m4a
│   │   ├── history.rs      # op-based undo/redo replay engine
│   │   ├── edit.rs         # trim, cut, zero-crossing & silence snapping
│   │   ├── dsp.rs          # normalize, gain, fade, gate, reverse, remove-silence
│   │   ├── analyze.rs      # peak/RMS/clipping/silence, peak+RMS pyramid
│   │   ├── resample.rs     # rubato
│   │   ├── encode/
│   │   │   ├── wav.rs      # 8/16/24/32 PCM + f32
│   │   │   └── mp3.rs      # `lame` crate (LGPL), CBR 32–320
│   │   ├── presets.rs      # podcast / music / video
│   │   └── ai/             # feature `ai`: ort (ONNX Runtime) add-on manager
│   ├── slimtrim-gui/       # eframe/egui
│   │   ├── app.rs          # menus, toolbar, inspector, statusbar, dialogs
│   │   ├── waveform.rs     # egui Painter waveform, ruler, fades, selection
│   │   ├── playback.rs     # cpal output + playhead
│   │   └── shortcuts.rs    # key/mouse bindings from FEATURES.md
│   └── slimtrim-cli/       # clap, mirrors current CLI JSON contract
└── scripts/
    └── build-release.ps1   # local builds + NSIS/portable packaging, no Actions
```

**Crate choices (all mature, Windows MSVC friendly):**
- `symphonia` — pure-Rust decoding for WAV/MP3/OGG/Opus/FLAC/MP4-AAC (replaces browser `AudioContext` and FFmpeg for decode).
- `rubato` — high-quality resampling (replaces `OfflineAudioContext` resampling).
- `lame` — CBR MP3 encoding via LAME bindings (same LGPL-3.0 encoder as today's vendored `lamejs`).
- `cpal` — cross-platform audio playback; avoid `rodio` if we want direct sample-accurate fade preview and playhead sync.
- `eframe` + `egui` + `rfd` — GUI and native Open/Save dialogs.
- `clap` + `serde_json` — CLI parsing and JSON output.
- `dirs` — app data / add-on cache location.
- Optional, behind `ai`: `ort` (ONNX Runtime Rust bindings) + `reqwest`/`ureq` for model downloads + tokenizers for Whisper. **Deferred to last phase.**
- Optional, behind `video`: call system `ffmpeg` (or `ffmpeg-next` bindings) only if video audio import is required.

**Features/editions:** `lite` = core + GUI + CLI; `pro` adds DSP/presets/snapping/AI dialog; `ai` adds ONNX inference. Two small binaries or one binary with a variant flag.

## 2. Size & performance budget

| Metric | Current (Electron) | Rust target |
|---|---|---|
| Main .exe | ~250 MB | 4–10 MB (Lite), 10–20 MB (Pro, no models) |
| Setup installer | ~354 MB | < 20 MB |
| `dist/` build folder | ~7.9 GB | < 200 MB |
| `node_modules` | 1.8 GB | ~0 (Cargo cache shared globally) |
| Bundled FFmpeg | yes | no (unless optional video feature) |
| GitHub Actions | 0 workflows | still 0; local `build-release.ps1` only |

Waveform performance: build a multi-level min/max + RMS mipmap pyramid on load (e.g. 256-sample leaf buckets) so painting any viewport is O(pixels), keeping 60 fps on 10-minute files and low memory.

## 3. Phase plan (each phase ends with a working, testable binary)

**Phase 0 — Document & preserve (do this first, already started)**
- [x] `docs/FEATURES.md`, `docs/CONCEPT.md`, `docs/REWRITE-PLAN.md`
- [ ] Commit docs to `master` — they must survive any later wipe.
- [ ] Tag current state `v1.0.0-legacy` on GitHub (so the JS version stays recoverable even if `.git` is removed).
- [ ] Decide: publish the old draft release as a fallback, or retire it (README links currently 404).
- [ ] Explicit confirmation before any deletion.

**Phase 1 — Skeleton + vertical slice**
- [ ] Cargo workspace + `slimtrim-core` with `decode` + `AudioBuffer`.
- [ ] egui window: open WAV → waveform → drag selection → trim → playback → export WAV.
- [ ] Measure actual .exe size early; validate the lightweight premise before investing further.

**Phase 2 — Core parity**
- [ ] Full decode format matrix (`symphonia`), resampling (`rubato`), channel conversion.
- [ ] WAV encoder (8/16/24/32 PCM + f32) and MP3 CBR (`lame`) with MPEG bitrate caps.
- [ ] Op-based undo/redo + zero-crossing & silence snapping.
- [ ] DSP: normalize, gain, fade in/out, gate, reverse, remove silence; analysis readout.
- [ ] Presets and render pipeline parity (`FEATURES.md` §4–5).
- [ ] `slimtrim-cli`: `analyze`, `trim`, `cut`, `export` with exact JSON and error contract.
- [ ] Unit/integration tests hosted by `cargo test` with generated WAV fixtures.

**Phase 3 — GUI parity**
- [ ] Peak + RMS waveform pyramid, adaptive vertical zoom, sample-level polyline, adaptive ruler.
- [ ] Draggable selection edges, draggable corner fade handles + fade editor, pan/zoom mouse+wheel.
- [ ] Inspector (File / Selection / Export / Pro tools), menubar, statusbar, dialogs, drag & drop, native Save As (`rfd`).
- [ ] All keyboard shortcuts from `FEATURES.md` §3, Lite/Pro variants.

**Phase 4 — Packaging & cutover**
- [ ] `scripts/build-release.ps1`: local `cargo build --release`, portable .exe, NSIS installer (e.g. `cargo-wix` or NSIS), checksum.
- [ ] Parity pass against `FEATURES.md`; `cargo test`; clean-Windows smoke test.
- [ ] Publish new GitHub release with real assets, fix README, then archive/delete the old folder.

**Phase 5 — Optional (AI add-ons & video)**
- [ ] Behind `ai` feature: download-on-demand ONNX add-on manager (Silero VAD, UL-UNAS, Whisper Tiny/Base) using `ort`, speech resampling, cached sessions, timestamp markers.
- [ ] Video audio import: prefer optional system FFmpeg integration to avoid bundling ~100 MB; decide whether to keep this feature at all.
- [ ] Only enable `pro`+`ai` builds once the Lite core is proven small and stable.

## 4. Deletion policy (important)

"Delete everything and rewrite from scratch" can be done safely in two ways:

- **Recommended — in-place rewrite, preserve history:** commit the docs, `git tag v1.0.0-legacy`, then remove the old source/build files (`index.html`, `css/`, `js/`, `electron/`, `cli/`, `test/`, `dist/`, `web-dist/`, `node_modules/`, `package.json`, `vite.config.mjs`, `SPEC.md` → archived) in a single commit and add the Rust workspace. Git history and the legacy tag remain.
- **Clean-slate repo:** create a brand-new repo/folder for Rust and delete the old folder only *after* `v1.0.0-legacy` tag and docs are safely on GitHub. Note this deletes ~7.9 GB of local installers that are **not** on GitHub (the current release draft has 0 assets).

No deletion happens without your explicit go-ahead after Phase 0 is committed and tagged.
