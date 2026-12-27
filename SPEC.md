# SlimTrim – core browser design spec

This document describes the original core browser editor contract. It predates
the CLI, Electron add-on manager, Lite/Pro variants, and hosted web runtime; see
`README.md` for the current product overview and status. For features outside
the core editor interfaces below, the implementation is the source of truth.

## Non-negotiables

- No build step, no CDN, no frameworks, no npm packages at runtime. The one
  sanctioned third-party file is the vendored LAME encoder
  (`js/vendor/lamejs.iife.js`, LGPL-3.0) for MP3 export.
- Plain classic `<script>` files (NOT ES modules) – the app must work from `file://`.
  (`package.json` exists only for the optional Electron desktop build.)
- Each JS file exposes exactly one global (see Interfaces). No other globals.
- Target: modern Chrome/Edge/Firefox. Dev machine is Windows.
- Style: 2-space indent, semicolons, `const`/`let`, JSDoc on every public function,
  no dead code, no debug `console.log` left behind.
- Never touch files you don't own (see File ownership).

## Product summary

Open any audio file the browser can decode (wav/mp3/ogg/flac/m4a/opus/…), see a
zoomable waveform down to sample level, make a sample-precise selection, trim or cut it,
then export as WAV or MP3 with a full conversion matrix (sample rate, channels,
bit depth for WAV / bitrate for MP3) and optional fade in/out.

## Layout (designed by Lead, implemented in index.html)

```
┌ menubar: brand · File · Edit · View · Help (dropdown menus) ┐
├ toolbar: open · undo redo · trim cut · play stop · zoom − + fit · snap ┤
│                                                          │
│  waveform canvas          │ inspector: File · Selection  │
│  (ruler band on top,      │              · Export panels │
│   selection, playhead)    │              (labeled rows)  │
│                                                          │
└ statusbar: status message · cursor readout · zoom readout ┘
```

Dialogs (modal, opened from the Help menu): `#dialog-shortcuts` (keyboard
shortcut table), `#dialog-about` (app info). Menu items carry `data-action`
attributes wired in `main.js`; the same actions are reachable from the toolbar
and inspector buttons.

Empty state shows a drop hint inside the waveform area. Dragging a file over the
window shows `#drop-overlay`.

## DOM contract (ids used by main.js / waveform.js)

Menubar: `.menu[data-menu]` + `.menu-item[data-action]` (no ids required).

Toolbar: `btn-open`, `file-input` (hidden `<input type=file>`), `btn-undo`,
`btn-redo`, `btn-trim`, `btn-cut`, `btn-play` (contains `btn-play-label` span),
`btn-stop`, `btn-zoom-out`, `btn-zoom-in`, `btn-zoom-fit`, `snap-zero` (checkbox).

Waveform: `wave-wrap` (container), `wave-canvas`, `empty-state`, `drop-overlay`.

Inspector – File: `file-name`, `file-meta`.

Inspector – Selection: `sel-start`, `sel-end`, `sel-length`, `unit-select`
(options `ms` | `samples`), `btn-select-all`, `btn-clear-sel`.

Inspector – Export: `export-format` (wav|mp3), `field-bitdepth` + `export-bitdepth`,
`field-bitrate` + `export-bitrate`, `export-samplerate`, `export-channels`,
`fade-in`, `fade-out`, `btn-export` (contains `btn-export-label` span; label reads
"Export WAV" / "Export MP3").

Statusbar: `status`, `time-cursor`, `zoom-label`.

Dialogs: `dialog-shortcuts`, `dialog-about` (close via `[data-close]`).

Utility class `.hidden { display: none !important; }` lives in style.css.

## Theme contract – CSS custom properties on `:root`

`css/style.css` must define exactly these names; `waveform.js` reads them at draw
time via `getComputedStyle(document.documentElement)` (with sane fallbacks):

```
--bg --bg-panel --bg-raised --border --text --text-dim
--accent --accent-2 --danger
--wave --wave-out --selection-fill --selection-edge --grid --ruler-text
```

Intent: dark, compact, DAW-like. `--accent` = teal waveform/primary, `--accent-2` =
amber playhead/selection edges. Numbers use tabular numerals, monospace stack.

## Interfaces

### js/wav-encoder.js  (global: `encodeWAV`)

```js
/**
 * Encode an AudioBuffer as a RIFF/WAVE Blob.
 * Supports PCM 8/16/24/32-bit and 32-bit IEEE float.
 * @param {AudioBuffer} buffer
 * @param {{ bitDepth?: 8|16|24|32|'float32' }} [opts]
 * @returns {Blob} audio/wav
 */
function encodeWAV(buffer, opts) { … }
```

Rules: correct RIFF sizes, `fmt ` chunk (PCM tag 1, float tag 3 + `fact` chunk),
`data` chunk padded to even byte count, interleaved channels, 8-bit is unsigned
(offset 128), 16/24/32-bit are signed little-endian, clamp integers to range,
float32 passes values through untouched.

### js/mp3-encoder.js  (global: `encodeMP3`)

Thin wrapper over the vendored `lamejs` IIFE (`js/vendor/lamejs.iife.js`, LGPL-3.0,
the one sanctioned third-party file — no network fetch ever).

```js
/**
 * Encode an AudioBuffer as a constant-bitrate MP3 Blob.
 * @param {AudioBuffer} buffer  1–2 channels, rate in SUPPORTED_RATES (8000–48000)
 * @param {{ bitrate?: number, onProgress?: (fraction: number) => void }} [opts]
 * @returns {Promise<Blob>} audio/mpeg
 */
async function encodeMP3(buffer, opts) { … }
encodeMP3.SUPPORTED_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
encodeMP3.BITRATES = [32, 48, 56, 64, 96, 128, 160, 192, 256, 320];
encodeMP3.allowedBitrates(sampleRate) // → number[] (MPEG caps: >=32k:320, 16-24k:160, 8-12k:56)
```

Encoding is chunked (32 frames ≈ 37 ms at 44.1 kHz) with a `setTimeout(0)` yield
between chunks so the page stays responsive; `onProgress` reports 0..1.
Float samples are clipped to 16-bit PCM (`[-1,1)` → `[-32768,32767]`).
The UI clamps output rate ≤ 48 kHz and folds 3+ channel sources to stereo
before encoding; the wrapper throws on unsupported channels/rates.

### js/audio-engine.js  (global: `AudioEngine`)

```js
class AudioEngine {
  constructor() {}
  /** Decode a File via AudioContext.decodeAudioData. Resets history. */
  async loadFile(file) {}        // → { name: string, buffer: AudioBuffer }
  get buffer() {}               // current edited AudioBuffer | null
  get name() {}                 // file name | ''
  get canUndo() {} get canRedo() {}
  /** Keep only [startSample, endSample). Pushes history op. */
  trimTo(startSample, endSample) {}
  /** Delete [startSample, endSample) and join. Pushes history op. */
  cut(startSample, endSample) {}
  undo() {}                     // → boolean
  redo() {}                     // → boolean
  /** Nearest upward zero crossing on channel 0 within ±maxDistance samples. */
  findZeroCrossing(sampleIndex, maxDistance = 2048) {}  // → number
  /**
   * Render an export buffer:
   * slice to [startSample, endSample) (default whole buffer) → fades (ms, source
   * rate) → resample (OfflineAudioContext) → channel conversion.
   * @param {{ startSample?: number, endSample?: number, fadeInMs?: number,
   *           fadeOutMs?: number, sampleRate?: number, channels?: 'keep'|'mono'|'stereo' }} opts
   * @returns {Promise<AudioBuffer>}
   */
  async render(opts) {}
}
```

History is op-based: keep the original decoded buffer plus a list of
`{ type: 'trim'|'cut', start, end }` ops; `buffer` is derived by replaying ops on
the original. Undo/redo move ops between stacks. This keeps memory flat.
Fades are linear ramps applied per channel. `channels`: `mono` averages all
channels, `stereo` duplicates mono or keeps the first two. Resample through
`new OfflineAudioContext(channels, Math.ceil(length * target / source), target)`
with a buffer source; if target === source, skip.

### js/waveform.js  (global: `WaveformView`)

```js
class WaveformView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ onSelectionChange?: (sel: {start:number,end:number}|null) => void,
   *           onViewChange?: (view: {start:number, samplesPerPixel:number}) => void,
   *           onCursorMove?: (samplePos: number|null) => void }} [opts]
   */
  constructor(canvas, opts) {}
  setBuffer(buffer) {}          // AudioBuffer | null
  setSelection(start, end) {}   // samples; null clears
  getSelection() {}            // {start,end} | null
  setView(startSample, samplesPerPixel) {}
  getView() {}                 // {start, samplesPerPixel}
  fit() {}
  zoomAt(clientX, factor) {}
  setPlayhead(samplePos) {}    // number | null
  getSampleAtClientX(clientX) {} // → sample index (float ok)
}
```

Rendering:
- Canvas is DPR-aware (resize to `clientWidth*dpr`), redraw via `requestAnimationFrame`.
- Ruler band (~22px) at the top: adaptive "nice" tick steps (1/5/10/50/100/500 ms,
  1/5/10/30 s …), labels `m:ss.mmm` (or `m:ss` for steps ≥ 1 s), minor ticks + faint grid.
- Waveform: min/max envelope per pixel column from channel 0 (aggregate all
  channels is fine). Zoomed beyond 1 sample/pixel, draw individual samples
  (polyline + dots, plus zero-line). Precompute a coarse min/max pyramid on
  `setBuffer` so a 10-minute file stays 60 fps.
- Selection: dim outside via `--wave-out`, fill `--selection-fill`, draw 2px
  `--selection-edge` handles with small grips in the ruler band. Normalize
  start/end. No selection → full-strength waveform.
- Playhead line (`--accent-2`), hover cursor line (dim).
- Center line at zero, background `--bg-panel`.
- Interactions: drag = new selection; drag within 6px of an edge = resize;
  middle-drag or shift+drag = pan; wheel = zoom at cursor; shift+wheel = pan;
  hover fires `onCursorMove`, leaving canvas fires `null`; click without drag
  moves the playhead via `setPlayhead` + no selection change. Double-click clears
  selection? No – double-click = `fit()`.
- Zoom limits: `samplesPerPixel` ∈ [0.02, buffer.length / canvasWidth] (fit).
  Clamp pan so the view stays inside the buffer (allow the fit edge exactly).
- `onViewChange` fires after every zoom/pan/fit.

### js/main.js  (Lead)

Wires DOM, file open/drag-drop, playback (AudioBufferSourceNode + gain ramps,
playhead via rAF), selection inputs (ms ↔ samples), trim/cut/undo/redo,
zero-snap, zoom buttons, export pipeline, keyboard shortcuts, status messages.

## Keyboard shortcuts (Lead implements, README documents)

`Space` play/stop · `Ctrl+O` open · `Ctrl+Z` undo · `Ctrl+Shift+Z` / `Ctrl+Y` redo ·
`Ctrl+A` select all · `T` trim · `C` cut · `Ctrl+E` export WAV · `Ctrl+Shift+E`
export MP3 · `+`/`-` zoom · `0` fit · `Esc` close menu/dialog, else clear selection ·
`←`/`→` nudge selection start edge by 1 sample (also `Shift+←/→` nudges the end
edge). Shortcuts must be ignored while typing in inputs/selects.

## Definition of done

- Files load in the browser with zero console errors.
- The full flow works: open file → select → trim/cut → undo → export.
- 60 fps waveform on a 10-minute file; no memory blowups on undo.
- Code is self-contained, documented, and consistent with this spec.
