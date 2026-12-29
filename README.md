# SlimTrim (Rust)

Local-first, sample-accurate audio trimmer. A lightweight Rust rewrite of the legacy Electron/JavaScript app.

- **GUI:** `egui` / `eframe` (pure Rust, no Chromium/WebView)
- **Decode:** `symphonia` (WAV, MP3, FLAC, OGG/Opus/Vorbis, M4A/AAC, more)
- **Encode:** WAV 8/16/24/32-bit PCM and 32-bit float
- **Playback:** `cpal`
- **History:** op-based trim/cut undo/redo (no full-buffer snapshots)

## Build

```bash
cargo build --release
```

Release binaries (Windows):
- `target/release/slimtrim.exe` — GUI (~6.3 MB)
- `target/release/slimtrim-cli.exe` — headless CLI (~2.9 MB)

## GUI usage

Drop an audio file onto the window or click **Open…**.
Drag on the waveform to select; drag selection edges to resize; Shift+drag or middle-drag to pan; mouse wheel to zoom at cursor.

| Key | Action |
| --- | --- |
| `Space` | Play / Stop (honours selection and fade ramps) |
| `T` | Trim to selection |
| `C` | Cut selection |
| `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`, `Ctrl/Cmd+Y` | Undo / Redo |
| `Ctrl/Cmd+A`, `Esc` | Select all / Clear selection |
| `+` / `-` / `0` | Zoom in / Zoom out / Fit |
| `←` / `→` (`+Shift`) | Nudge selection start / end by 1 sample |
| `Ctrl/Cmd+Shift+E` | Export selection as 16-bit WAV |

## CLI usage

```bash
slimtrim-cli analyze --input song.wav
slimtrim-cli trim --input song.wav --output out.wav --start 1.5 --end 4.0
slimtrim-cli cut --input song.wav --output out.wav --start 1.5 --end 4.0
slimtrim-cli export --input song.wav --output out.wav
```

`analyze` prints JSON with duration, sample rate, channel count, peak dBFS, RMS dBFS, and clipped sample count.

## Status

Phase 1 (vertical slice) + core decode/analyze/edit/history/WAV encode + CLI are implemented and tested (`cargo test --workspace`).
Planned later: MP3 encoding, normalization/gain/noise-gate DSP, optional AI add-ons and video import behind feature flags.
No GitHub Actions workflows are used; builds are local.

Legacy v1.0.0 source and documentation are preserved under the `v1.0.0-legacy` tag and in `docs/`.
