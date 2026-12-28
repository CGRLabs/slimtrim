# SlimTrim v1.0.0 — Complete Feature & Behavior Inventory

> Snapshot of the current JavaScript/Electron/CLI implementation (commit `cbabcd8`).
> Written before any rewrite so the new Rust implementation can be checked for parity.
> Sources: `README.md`, `SPEC.md`, `index.html`, `js/*`, `electron/*`, `cli/slimtrim-cli.js`.

## 1. Product shape

Three surfaces share one product concept:

| Surface | How it runs | Notes |
|---|---|---|
| Browser editor | Open `index.html` directly (`file://`), no build/server/npm | Classic `<script>` files, one global per file. Advanced features (video import, transcription) require the hosted build |
| Desktop (Windows x64) | Electron, `SLIMTRIM_VARIANT=lite\|pro` | Adds native Save As dialog, video audio extraction (FFmpeg), optional local ONNX AI add-ons. Two editions from one codebase |
| Hosted static web | `vite build` → `web-dist/`, base `/slimtrim/` | Browser editor + optional WebAssembly transcription worker + browser video extraction |
| Headless CLI | `node cli/slimtrim-cli.js` | FFmpeg-powered `analyze` / `trim` / `cut` / `export`, JSON output for automation and AI agents |

**Editions:** Lite = open, trim, cut, undo/redo, playback, WAV/MP3 export. Pro = all of Lite plus smart snapping, DSP tools, remove silence, quality analysis, export presets, add-on catalog. Browser variants: `index.html?variant=lite` / `?variant=pro`.

## 2. Core concept / invariants

- **Local-first & offline by default**: no server, no upload of audio, no telemetry. Only optional model downloads touch the network (explicit user action).
- **Sample-precise editing**: selection and edits are expressed in sample indices, with ms or sample readouts.
- **Op-based, memory-flat undo**: keep the original decoded buffer plus a replay list of edit operations (`trim`, `cut`, `process`, `remove-silence`); undo/redo move ops between stacks rather than copying audio.
- **Non-destructive preview**: fades apply to both playback preview and export render; original buffer stays intact in history.
- **Lightweight core editor**: no runtime frameworks/CDN; the one vendored third-party file in the browser core is `lamejs` (LGPL-3.0) for MP3.

## 3. UI layout & interactions

```
menubar: brand · File · Edit · View · Help (dropdowns + shortcut hints)
toolbar: open · undo/redo · trim/cut · play/stop · zoom −/+/fit · snap
main:    waveform canvas (adaptive ruler, selection, fade handles, playhead)
         inspector sidebar: File · Selection · Export (+ Pro tools / Add-ons)
statusbar: status message · cursor readout · zoom readout
modal dialogs: keyboard shortcuts, about; drag&drop overlay on window
```

Dark compact DAW-like theme (CSS custom properties `--bg`, `--accent` teal, `--accent-2` amber playhead/selection edges, `--danger`). Tabular numerals, monospace numeric readouts.

**Waveform rendering**
- Exact per-pixel peak envelope + RMS core across all channels; adaptive vertical zoom and sample-level polyline/dots when zoomed below 1 sample/pixel.
- Coarse min/max pyramid precomputed on load for 60 fps on a 10-minute file; DPR-aware canvas, `requestAnimationFrame` redraw.
- Adaptive time ruler (~22 px): nice tick steps (0.1/1/5/10/50/100/500 ms, 1/5/10/30 s…), `m:ss.mmm` or `m:ss` labels, minor ticks and grid.
- Selection dimming outside, edge handles with grips, playhead line, hover cursor line, zero line.

**Mouse / keyboard**
- Drag = new selection; drag edge = resize; corner fade handles = drag to set linear fade-in/out, tap to open editor (exact ms or Clear).
- Middle-drag or Shift+drag = pan; wheel = zoom at cursor; Shift+wheel = pan; double-click = fit.
- Zoom range: `samplesPerPixel` ∈ `[0.02, buffer.length / canvasWidth]`, pan clamped to buffer.
- `Space` play/stop · `Ctrl+O` open · `Ctrl+Z` undo · `Ctrl+Shift+Z`/`Ctrl+Y` redo · `Ctrl+A` select all · `T` trim · `C` cut · `Ctrl+E` export WAV · `Ctrl+Shift+E` export MP3 · `+`/`-` zoom · `0` fit · `Esc` close menu/dialog else clear selection · `←`/`→` nudge start edge 1 sample · `Shift+←`/`Shift+→` nudge end edge 1 sample. Shortcuts ignored while typing in inputs.

## 4. Editing, analysis & DSP

- **Load**: any browser-decodable audio (wav, mp3, ogg, opus, flac, m4a/aac …); drag & drop onto window or file picker. Desktop/hosted web also import **video audio track only** via FFmpeg / browser runtime. Browser decode goes through `AudioContext`, so working rate may follow the output device rate (often 48 kHz).
- **Trim to selection** / **Cut selection** (delete and join), both reversible via op history.
- **Snapping (Pro)**: zero-crossing snap (nearest upward zero crossing on channel 0 within ±2048 samples) and optional smart silence snap (active/silence transition within ±12000 samples, default −45 dB).
- **Selection inputs**: exact start/end/length in **ms or samples**, Select All / Clear.
- **Playback**: selection or whole file, optional fade-in/out preview, moving playhead.
- **DSP tools (Pro, selection or whole file, reversible)**: normalize, gain, fade in, fade out, noise gate, reverse, remove silence.
- **Silence detection**: threshold default −45 dB, min silence 180 ms; reports regions and silence percentage.
- **Quality analysis**: peak level (dBFS), RMS level (dBFS), clipping count/status, silence percentage.

## 5. Export

- **WAV**: bit depth 8 / 16 / 24 / 32-bit PCM or 32-bit float; sample rate keep or 8 / 11.025 / 16 / 22.05 / 32 / 44.1 / 48 / 88.2 / 96 / 192 kHz; channels keep / mono mixdown / stereo; linear fade in/out (ms from waveform handles).
  - RIFF/WAVE details: `fmt ` PCM tag 1, float tag 3 + `fact` chunk, even-padded `data`, interleaved channels, 8-bit unsigned (offset 128), 16/24/32 signed LE, clamped integers, float32 passthrough.
- **MP3**: constant bitrate 32–320 kbps, MPEG rate/bitrate caps (≤160 kbps at 16–24 kHz; ≤56 kbps at 8–12 kHz), rates up to 48 kHz, 1–2 channels (3+ folded to stereo), chunked encoding with progress (vendored `lamejs`, LGPL-3.0).
- **Presets (Pro / CLI)**:
  - `podcast`: MP3 128 kbps, mono, 44.1 kHz, fade-in 0.01 s, fade-out 0.04 s
  - `music`: WAV 24-bit, keep channels
  - `video`: WAV 16-bit, stereo, 48 kHz, fade-in 0.005 s, fade-out 0.02 s
- **Render pipeline**: slice to selection (optional) → fades at source rate → resample (browser `OfflineAudioContext`) → channel conversion → encode. Desktop always opens native **Save As**.

## 6. Optional on-device AI add-ons (Pro, download-on-demand)

Models cached in Electron `userData/addons`, removable individually, progress reported, inference local:

| Add-on | Model | Size | License / source |
|---|---|---|---|
| Smart voice activity | Silero VAD float ONNX | ~2.1 MB | MIT · `huggingface.co/onnx-community/silero-vad` |
| Noise reduction | UL-UNAS streaming speech enhancement ONNX | ~0.8 MB | MIT · `github.com/Xiaobin-Rong/ul-unas` (pinned commit) |
| Transcription (fast) | Whisper Tiny English quantized ONNX | ~41 MB | Apache-2.0 · `huggingface.co/Xenova/whisper-tiny.en` |
| Transcription (accurate) | Whisper Base English quantized ONNX (desktop only) | ~80 MB | Apache-2.0 · `huggingface.co/Xenova/whisper-base.en` |

Behavior: VAD finds speech regions to jump to; UL-UNAS cleans steady noise (reversible via undo); transcription produces English text + timestamp markers on the waveform, cached inference sessions, anti-aliased 16 kHz speech resampling. Both desktop models installed → Base used automatically. Hosted web uses Tiny via WASM.

## 7. CLI contract (`cli/slimtrim-cli.js`)

Commands: `analyze`, `trim`, `cut`, `export`; `--help`. Always prints pretty JSON on stdout; on invalid range/option exits code 1 with `{"ok":false,"error":"..."}` on stderr.

- `--input <file>` required for all commands; `--output <file>` required for edit/export.
- `trim --start <s> --end <s>` (start default 0, end required, end > start); `cut --start <s> --end <s>` (both required).
- Shared flags on `trim`/`cut`/`export`: `--format wav|mp3`, `--bitdepth 8|16|24|32|float32` (default 16), `--rate 1000..384000`, `--channels mono|stereo|keep`, `--bitrate 8..320` (MP3 default 192), `--normalize` (`loudnorm=I=-14:LRA=11:TP=-1`), `--gate -90..0` (`agate` ratio 2, attack 5, release 100), `--reverse`, `--fade-in <s>`, `--fade-out <s>`.
- Order: edit (`trim`/`cut`) → DSP filters (normalize → gate → reverse → fade-in → fade-out anchored to end of audio) → output encoding. Fade-out anchoring via reverse/fade/reverse keeps preset outputs audible.
- Format priority: `--format`, then output extension, then preset default. `--preset podcast|music|video` only on `export`.
- `analyze` output fields: `input`, `duration`, `durationFormatted`, `sampleRate`, `channels`, `rmsDb`, `peakDb`.
- `export` output: `output`, `format`, `bytes`.
- Depends on `@ffmpeg-installer/ffmpeg` (or system `ffmpeg` fallback).

## 8. Non-functional characteristics & current baggage

- Target: 60 fps waveform on a 10-minute file; flat undo memory; no network for core editing.
- Browser core has no build step; Vite only for hosted static build; Electron only for desktop.
- Current packaging is heavy: Electron executable ~250 MB, setup installer ~354 MB, `dist/` ~7.9 GB, `node_modules/` ~1.8 GB, plus FFmpeg binary and ONNX/Transformers.js runtime libs bundled.
- Release state: GitHub release `v1.0.0` is a Draft with 0 assets; README download links 404; no hosted Pages site; no GitHub Actions workflows.
