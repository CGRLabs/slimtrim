# SlimTrim — Product Concept & Design Principles

## What SlimTrim is

A **local-first, sample-accurate audio trimmer**: open a file, see a high-resolution waveform, make an exact selection, clean it up, trim/cut, and export to WAV or MP3 — on your own machine, without uploading audio or installing a DAW.

It is deliberately *not* a full multi-track DAW. The whole product fits around one waveform, one selection, and one export panel.

## Why it exists

Most quick audio edits (clip a recording, remove dead air, trim a podcast intro, normalize/export) are buried inside heavyweight editors or browser sites that upload your files. SlimTrim's niche is **fast, private, exact, small**.

## Principles to carry into the Rust rewrite

1. **Small is a feature.** The current Electron build ships ~250 MB of executable and ~7.9 GB of build output. A native Rust binary should target single-digit MB for Lite, ~15–30 MB for Pro without models, and zero bundled browser/WebView/FFmpeg runtime.
2. **Local-first, offline core.** No server, no telemetry, no audio upload. Optional AI models are explicit, download-on-demand, cached locally, removable.
3. **Sample precision.** Everything is indexed in samples; ms is a display unit. Zoom down to individual samples; zero-crossing and silence snapping are opt-in, never forced.
4. **Flat-memory undo.** Keep the decoded source once + replay an ordered list of edit/DSP operations. Never duplicate the whole buffer per undo step.
5. **One core, multiple frontends.** A pure Rust library (`slimtrim-core`) holds decoding, editing, DSP, analysis, and encoding; the GUI and CLI are thin consumers of the same core. This removes the current split between a browser engine and a separate FFmpeg-driven CLI that only approximate each other.
6. **Progressive complexity.** Lite stays minimal; advanced DSP, presets, and AI add-ons are feature-gated (`pro`, `ai`) so the default build stays small and fast.
7. **No GitHub Actions.** Builds and releases are produced locally with a repeatable script; the repo has no Actions workflows.

## What must survive the rewrite (parity contract)

See `FEATURES.md` for the full checklist. The essential core:

- Open audio (WAV/MP3/OGG/Opus/FLAC/M4A/AAC) and drag & drop; video audio import (at least optional).
- Peak + RMS waveform with pyramid, sample-level zoom, adaptive ruler, pan/zoom.
- Sample-precise selection (ms/samples), resize, keyboard sample nudge.
- Trim, cut, undo/redo (op-based), zero-crossing + smart silence snapping.
- Playback with fade preview; playhead.
- DSP: normalize, gain, fade in/out (draggable handles), gate, reverse, remove silence.
- Quality readout: peak, RMS, clipping, silence %.
- WAV (8/16/24/32 PCM + f32, 8–192 kHz, keep/mono/stereo) and MP3 (CBR 32–320 kbps), presets podcast/music/video.
- Lite/Pro editions; headless CLI with the existing JSON contract; optional on-device AI add-ons (VAD, noise reduction, Whisper transcription) with timestamp markers.

## What is explicitly up for reconsideration

- **Browser `file://` edition**: a native Rust GUI replaces the need for a no-build browser editor. If a web build is still wanted, it can be a separate future target (e.g. WASM), not a constraint on the desktop rewrite.
- **FFmpeg bundling**: the main source of bulk today. Rust-native decoding (`symphonia`) + encoding (`lame` crate) removes it from the core; video audio import can be dropped or gated behind an optional external/system FFmpeg.
- **Hosted browser transcription**: WASM Whisper adds a large runtime; desktop-only optional ONNX add-ons may be sufficient.
