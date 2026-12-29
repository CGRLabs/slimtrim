# SlimTrim

SlimTrim is a local-first audio editor with a browser app, Windows desktop
editions, and a command-line interface. The browser editor uses plain JavaScript
and can be opened directly from `index.html`; the desktop app and CLI use the
dependencies installed with npm.

## Features

- **Desktop-app shell** – menu bar (File / Edit / View / Help with dropdowns and
  shortcut hints), grouped toolbar, inspector sidebar, status bar, and modal
  dialogs (keyboard shortcuts, about).
- **Waveform view** with smooth zoom from whole-file overview down to *individual
  samples*, panning, and an adaptive time ruler. The waveform draws an exact
  per-pixel peak envelope with an RMS core (across all channels), and expands
  vertically when zoomed in so quiet sample-level detail stays readable.
- **Fade handles on the waveform** – drag the handles at the top corners of the
  waveform to pull out linear fade-ins / fade-outs, tap a handle to open its
  editor beside it (exact value in ms, or Clear). Fades apply to export and the
  playback preview.
- **Sample-precise selection** – drag on the waveform, resize edges, or type exact
  values. Readouts in **milliseconds or samples** (switchable).
- **Trimming & cutting** with op-based undo/redo (memory stays flat no matter how
  big the file).
- **Zero-crossing snap** and optional **smart silence snap** for cleaner edit boundaries.
- **Playback** of the selection (or the whole file) with optional fade preview.
- **Audio tools**: normalize, fade in/out, noise gate, reverse, and remove silence.
- **AI tools (on-device, optional models)**:
  - **Smart voice activity** (Silero VAD, ~2.1 MB) – finds speech regions so you
    can jump straight to the talking.
  - **Noise reduction** (UL-UNAS, ~0.8 MB) – cleans steady background noise in
    the selection or whole file. Processing is local and reversible via undo.
  - **Speech transcription** (English) – Whisper Tiny (~41 MB, fast) or Whisper
    Base (~80 MB, higher accuracy) on the desktop app; Whisper Tiny runs in the
    hosted web build. Produces text plus timestamp markers on the waveform.
- **Audio quality readout** for peak level and clipping.
- **WAV export with a full conversion matrix**:
  - bit depth: 8 / 16 / 24 / 32-bit PCM or 32-bit float
  - sample rate: keep, or resample to 8 / 11.025 / 16 / 22.05 / 32 / 44.1 / 48 / 88.2 / 96 / 192 kHz
  - channels: keep, mono mixdown, or stereo
  - linear fade in / fade out from the waveform handles
- **Export presets** for podcast/voice, music, and video/social.
- **MP3 export** (constant bitrate, vendored pure-JS LAME port):
  - bitrate: 32–320 kbps, automatically limited per MPEG rules (≤160 kbps at
    16–24 kHz, ≤56 kbps at 8–12 kHz)
  - sample rates up to 48 kHz; progress shown on the export button
- **Formats in**: anything your browser can decode – wav, mp3, ogg, opus, flac, m4a/aac …
  **Formats out**: WAV (PCM/float) or MP3.
- Drag & drop files straight onto the window.
- **Video audio import** in the Electron app and hosted web build (audio track only).
- **Optional local AI**: models are installed on demand from the add-ons dialog,
  run entirely on your device, and never upload audio.

## Quick start

1. Open `index.html` in a modern browser (Chrome, Edge or Firefox).
2. Load an audio file – drag it in or click **Open** (or `Ctrl+O`).
3. Select a region on the waveform.
4. **Trim to selection** (keep it) or **Cut selection** (remove it).
5. Pick your export settings in the inspector and hit **Export WAV**.

No server or npm install is needed for basic audio editing in the browser.
Some browser-only advanced features (video import and transcription) require the
hosted web build; the desktop app provides these features without relying on a
browser-hosted copy.

To build the hosted static site, install dependencies and run Vite:

```powershell
npm install
npm run build:web      # or: npx vite build
npm run preview:web    # serve the built site locally at /slimtrim/
```

The build output is written to `web-dist/`; the configured base path is
`/slimtrim/` (for example, a GitHub Pages project site). The build copies the
classic editor scripts into `web-dist/js/` and bundles the optional browser
runtime (`web-runtime.js` + transcription worker).

## Keyboard shortcuts

| Key | Action |
|---|---|
| `Space` | play / stop |
| `Ctrl+O` | open audio file |
| `Ctrl+Z` | undo |
| `Ctrl+Shift+Z` / `Ctrl+Y` | redo |
| `Ctrl+A` | select all |
| `T` | trim to selection |
| `C` | cut selection |
| `Ctrl+E` | export WAV |
| `Ctrl+Shift+E` | export MP3 |
| `+` / `-` | zoom in / out |
| `0` | fit whole file |
| `Esc` | close menu / dialog, else clear selection |
| `←` / `→` | nudge selection start edge by 1 sample |
| `Shift+←` / `Shift+→` | nudge selection end edge by 1 sample |

Mouse: drag to select · drag a selection edge to resize · drag the corner
handles to set fades · middle-drag or `Shift`+drag to pan · wheel to zoom at
the cursor · `Shift`+wheel to pan · double-click to fit.

## Good to know

- **Two export formats**: lossless WAV and constant-bitrate MP3. MP3 is encoded
  by a vendored, dependency-free JavaScript port of LAME
  (`js/vendor/lamejs.iife.js`, LGPL-3.0 — see `js/vendor/lamejs.LICENSE.txt`).
  No network code is involved; everything still runs offline from `file://`.
- MP3 has no bit-depth choice (16-bit internally) and caps at 48 kHz; the UI
  greys out limits automatically. The rest of the app is unchanged.
- **Input formats** depend on what your browser can decode (wav, mp3, ogg, opus,
  flac, m4a/aac in Chrome/Firefox/Edge).
- Decoding goes through the browser's `AudioContext`, so the working buffer can be
  resampled to your output device's rate (often 48 kHz). *keep* exports at that
  working rate; pick an explicit target rate to convert.
- Undo history is **op-based**: the decoded buffer is kept once and trim/cut steps
  are replayed on it, so even hundreds of edits do not copy the audio repeatedly.
- The ruler switches to sub-millisecond ticks (unique labels from 0.1 ms) once you
  zoom in to the sample level.
- Audio editing and model inference run locally. Optional models are downloaded
  from their upstream providers when installed (desktop) or first used (browser
  transcription); model downloads require an internet connection.
- AI noise reduction and speech-region detection require the desktop app.
  Transcription runs in the desktop app (Tiny or Base) and the hosted browser
  build (Tiny via WebAssembly). If both desktop transcription models are
  installed, Transcribe uses Whisper Base.
- The desktop add-on manager supports Smart voice activity, Speech transcription
  (fast and higher accuracy), and UL-UNAS noise reduction. Model files are
  cached in the app data folder and reused across runs.
- The CLI uses FFmpeg (provided by `@ffmpeg-installer/ffmpeg` when installed via
  npm) and is separate from the browser app.

## Project layout

```
slimtrim/
├── index.html            # app shell / layout
├── css/
│   └── style.css         # dark DAW-style theme (CSS custom properties)
├── js/
│   ├── audio-engine.js   # decode, editing history, DSP, and render pipeline
│   ├── waveform.js       # canvas waveform renderer and selection interactions
│   ├── wav-encoder.js    # WAV encoder (PCM 8/16/24/32 + float32)
│   ├── mp3-encoder.js    # chunked MP3 encoder wrapper
│   ├── web-runtime.js    # optional hosted-browser video/transcription runtime
│   ├── browser-ai-worker.js # browser transcription worker
│   ├── video-audio.js    # browser video audio extraction
│   ├── media-types.js    # audio/video file type helpers
│   ├── main.js           # app controller: UI, playback, export, shortcuts
│   └── vendor/           # vendored LAME encoder and its license
├── electron/
│   ├── main.js           # desktop window, save dialog, video audio extraction
│   ├── preload.js        # isolated renderer APIs
│   ├── addon-manager.js  # optional local AI model downloads and inference
│   └── noise-reducer.js  # UL-UNAS ONNX audio pipeline
├── cli/
│   └── slimtrim-cli.js   # FFmpeg-powered analyze/trim/cut/export commands
├── test/
│   ├── addon-manager.test.js      # add-on install/remove + resampling tests
│   ├── cli.test.js                # CLI and model integration tests
│   ├── noise-reducer.test.js      # UL-UNAS noise reduction tests
│   ├── web-build.test.js          # hosted build asset integrity test
│   └── electron-*.js              # manual Electron CDP smoke scripts
├── build/
│   └── icon.ico          # app icon (multi-size)
├── package.json          # app dependencies, scripts, and packaging config
├── vite.config.mjs       # hosted static web build configuration
├── SPEC.md               # original core-browser design contract
└── README.md
```

The browser editor loads classic scripts directly from `index.html`; Vite is
used only to build the hosted web version and its optional runtime.

## Desktop app (Windows x64)

The same page runs as a desktop app via Electron — one window, custom icon, and a
native **Save As** dialog on every export:

```powershell
npm install
npm start          # run SlimTrim Pro
npm run start-lite # run SlimTrim Lite
npm run package    # build both Windows editions
```

Individual packaging commands are `npm run package-lite` and
`npm run package-pro`. They produce NSIS installers and portable executables in
`dist/lite` and `dist/pro`.

## Command-line usage

SlimTrim exposes a headless CLI for automation and AI agents:

```powershell
npm run slimtrim -- analyze --input input.wav --json
npm run slimtrim -- trim --input input.wav --start 1.25 --end 4.75 --output trimmed.wav --json
npm run slimtrim -- cut --input input.wav --start 1.25 --end 4.75 --output cut.wav --json
npm run slimtrim -- export --input input.wav --preset podcast --output output.mp3 --json
```

The CLI requires npm dependencies and FFmpeg. `npm run slimtrim -- --help` lists
commands and options. Useful details:

- Output format follows `--format wav|mp3`, then the output extension, then the
  export preset.
- `--channels mono|stereo|keep`, `--rate <Hz>`, `--bitdepth`, `--bitrate`,
  `--normalize`, `--gate <dB>`, `--reverse`, `--fade-in <s>`, `--fade-out <s>`
  work with `trim`, `cut`, and `export`; filters are applied after the edit.
- Fade-out is anchored to the end of the audio, so presets such as `podcast`
  and `video` stay audible.
- Invalid ranges or options exit with code 1 and a JSON error on stderr.

Tests: `npm test` runs everything, `npm run test:cli` runs the CLI/model tests,
and `npm run test:web` rebuilds and validates the hosted site.

## Lite and Pro releases

The app provides two editions from the same source:

- **SlimTrim Lite** – open, trim, cut, undo/redo, playback, WAV/MP3 export.
  Advanced tools and add-on models are hidden.
- **SlimTrim Pro** – all Lite features plus Smart snapping, reversible DSP tools,
  remove-silence, adjustable gate/silence thresholds, audio quality analysis,
  export presets, and the add-on catalog.

Browser variants:

```text
index.html?variant=lite
index.html?variant=pro
```

Windows development:

```powershell
npm run start-lite
npm run start-pro
```

Windows release packaging:

```powershell
npm run package-lite
npm run package-pro
```

Each command creates an NSIS setup installer and a portable `.exe` under
`dist/lite` or `dist/pro`. Optional model add-ons are downloaded separately,
with package size and provider shown before installation. This keeps Lite and
base Pro releases small.

Windows v1.0.0 downloads:

- **Lite:** [Setup installer](https://github.com/CGRLabs/slimtrim/releases/download/v1.0.0/SlimTrim.Lite-1.0.0-Setup-x64.exe) · [Portable](https://github.com/CGRLabs/slimtrim/releases/download/v1.0.0/SlimTrim.Lite-1.0.0-Portable-x64.exe)
- **Pro:** [Setup installer](https://github.com/CGRLabs/slimtrim/releases/download/v1.0.0/SlimTrim.Pro-1.0.0-Setup-x64.exe) · [Portable](https://github.com/CGRLabs/slimtrim/releases/download/v1.0.0/SlimTrim.Pro-1.0.0-Portable-x64.exe)

## Project status

The core editor, both desktop editions, export presets, CLI, hosted web build,
and optional transcription, speech-detection, and noise-reduction integrations
are implemented. Automated tests cover the CLI, the hosted build, the add-on
installer, and the noise-reduction model (`npm test`).

Before publishing a new release:

- Re-run `npm test` and `npm run build:web`, and publish `web-dist/` if the
  hosted site changed.
- Rebuild the Windows installers with `npm run package` and smoke-test them on
  a clean Windows machine (install, video import, model download/inference,
  export). The Electron UI cannot be launched in headless CI, so those steps
  remain manual.
- Model downloads depend on Hugging Face / GitHub availability; the add-on
  dialog reports download progress and surfaces network errors.

## Optional model downloads

Downloads are available from the SlimTrim Pro Add-ons dialog. Packages are stored
inside the Electron application data folder and can be removed individually.

- **Smart voice activity:** Silero VAD, MIT license, float ONNX, ~2.1 MB
  - https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx
  - License: https://huggingface.co/onnx-community/silero-vad/resolve/main/LICENSE
- **Speech transcription (fast):** Whisper Tiny English, Apache-2.0, quantized ONNX bundle, ~41 MB
  - https://huggingface.co/Xenova/whisper-tiny.en
  - Runtime bundle: https://huggingface.co/Xenova/whisper-tiny.en/tree/main/onnx
  - Base model: https://huggingface.co/openai/whisper-tiny.en
- **Speech transcription (higher accuracy):** Whisper Base English, Apache-2.0,
  quantized ONNX bundle, ~80 MB (desktop only)
  - https://huggingface.co/Xenova/whisper-base.en
  - Runtime bundle: https://huggingface.co/Xenova/whisper-base.en/tree/main/onnx
  - Base model: https://huggingface.co/openai/whisper-base.en
- **Noise reduction:** UL-UNAS streaming speech enhancement, MIT, ~0.8 MB
  - https://github.com/Xiaobin-Rong/ul-unas
  - The app downloads the pinned ONNX model from the official upstream repository.

The app downloads model files directly from Hugging Face. Editing and inference
are local; using optional downloads requires an internet connection.

## License

SlimTrim's own code is MIT licensed; see [LICENSE](LICENSE). The vendored LAME
encoder retains its LGPL-3.0 license in `js/vendor/lamejs.LICENSE.txt`.
