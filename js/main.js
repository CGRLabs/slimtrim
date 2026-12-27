'use strict';

/**
 * SlimTrim – app controller.
 * Owns DOM wiring, playback, selection inputs, edit actions, export and shortcuts.
 * Depends on globals from: wav-encoder.js (encodeWAV), audio-engine.js (AudioEngine),
 * waveform.js (WaveformView).
 */
(() => {
  // ---------------------------------------------------------------- DOM refs
  const $ = (id) => document.getElementById(id);

  const params = new URLSearchParams(window.location.search);
  const variant = params.get('variant') === 'lite' ? 'lite' : 'pro';
  document.documentElement.dataset.variant = variant;

  const els = {
    btnOpen: $('btn-open'),
    fileInput: $('file-input'),
    fileName: $('file-name'),
    fileMeta: $('file-meta'),
    fileQuality: $('file-quality'),
    toolbarFileName: $('toolbar-file-name'),
    toolbarFileMeta: $('toolbar-file-meta'),
    emptyOpen: $('empty-open'),
    feedbackToast: $('feedback-toast'),
    feedbackToastDot: $('feedback-toast-dot'),
    feedbackToastMessage: $('feedback-toast-message'),
    btnUndo: $('btn-undo'),
    btnRedo: $('btn-redo'),

    waveWrap: $('wave-wrap'),
    canvas: $('wave-canvas'),
    emptyState: $('empty-state'),
    dropOverlay: $('drop-overlay'),

    btnPlay: $('btn-play'),
    btnPlayLabel: $('btn-play-label'),
    btnStop: $('btn-stop'),
    timeCursor: $('time-cursor'),
    selStart: $('sel-start'),
    selEnd: $('sel-end'),
    selLength: $('sel-length'),
    unitSelect: $('unit-select'),

    btnTrim: $('btn-trim'),
    btnCut: $('btn-cut'),
    btnSelectAll: $('btn-select-all'),
    btnClearSel: $('btn-clear-sel'),
    zoomLabel: $('zoom-label'),
    snapZero: $('snap-zero'),
    smartCut: $('smart-cut'),
    smartCutControl: $('smart-cut-control'),
    toolsPanel: $('tools-panel'),
    btnZoomOut: $('btn-zoom-out'),
    btnZoomIn: $('btn-zoom-in'),
    btnZoomFit: $('btn-zoom-fit'),
    btnAddons: $('btn-addons'),
    btnNormalize: $('btn-normalize'),
    btnFadeIn: $('btn-fade-in'),
    btnFadeOut: $('btn-fade-out'),
    btnGate: $('btn-gate'),
    btnReverse: $('btn-reverse'),
    btnRemoveSilence: $('btn-remove-silence'),
    btnNoiseReduction: $('btn-noise-reduction'),
    btnVad: $('btn-vad'),
    btnTranscribe: $('btn-transcribe'),
    transcriptPanel: $('transcript-panel'),
    transcriptOutput: $('transcript-output'),
    gateThreshold: $('gate-threshold'),
    silenceDuration: $('silence-duration'),

    exportFormat: $('export-format'),
    exportPreset: $('export-preset'),
    fieldBitdepth: $('field-bitdepth'),
    fieldBitrate: $('field-bitrate'),
    exportBitdepth: $('export-bitdepth'),
    exportBitrate: $('export-bitrate'),
    exportSamplerate: $('export-samplerate'),
    exportChannels: $('export-channels'),
    fadeIn: $('fade-in'),
    fadeOut: $('fade-out'),
    btnExport: $('btn-export'),
    btnExportLabel: $('btn-export-label'),

    status: $('status'),
  };

  // --------------------------------------------------------------- app state
  const engine = new AudioEngine();
  const state = {
    selection: null, // { start, end } in samples, normalized
    unit: 'ms',      // 'ms' | 'samples'
    playing: false,
    exporting: false,
    noiseReducing: false,
  };

  // Playback handles (created lazily on first play).
  let audioCtx = null;
  let sourceNode = null;
  let gainNode = null;
  let playRaf = 0;
  let playStartedAt = 0;   // ctx.currentTime when playback began
  let playOffset = 0;      // first sample played
  let playEnd = 0;        // one past the last sample played

  let snappingEcho = false; // guards the re-entrant callback fired by waveform.setSelection

  const waveform = new WaveformView(els.canvas, {
    onSelectionChange: (sel) => {
      if (snappingEcho) return;
      if (!sel) {
        state.selection = null;
        syncSelectionUI();
        return;
      }
      let a = sel.start;
      let b = sel.end;
      if (els.snapZero.checked && engine.buffer) {
        // Zoom-adaptive radius: ~8 px worth of samples, clamped to [8, 2048].
        const view = waveform.getView();
        const maxDist = clamp(Math.round(8 * (view.samplesPerPixel || 100)), 8, 2048);
        let sa = engine.findZeroCrossing(a, maxDist);
        let sb = engine.findZeroCrossing(b, maxDist);
        if (els.smartCut.checked) {
          sa = engine.findSilenceBoundary(sa, 'start', Math.max(maxDist, Math.round(engine.buffer.sampleRate * 0.12)));
          sb = engine.findSilenceBoundary(sb, 'end', Math.max(maxDist, Math.round(engine.buffer.sampleRate * 0.12)));
          sa = engine.findZeroCrossing(sa, maxDist);
          sb = engine.findZeroCrossing(sb, maxDist);
        }
        if (sa !== a || sb !== b) {
          const lo = Math.min(sa, sb);
          const hi = Math.max(sa, sb);
          snappingEcho = true;
          waveform.setSelection(lo, hi);
          snappingEcho = false;
          a = lo;
          b = hi;
        }
      }
      state.selection = normalizeSelection(a, b);
      syncSelectionUI();
    },
    onViewChange: (view) => {
      els.zoomLabel.textContent = formatZoom(view.samplesPerPixel);
    },
    onCursorMove: (samplePos) => {
      if (samplePos === null) return;
      els.timeCursor.textContent = formatTime(samplePos / sampleRate());
    },
  });

  // -------------------------------------------------------------- edition variant
  if (variant === 'lite') {
    els.smartCutControl.classList.add('hidden');
    els.toolsPanel.classList.add('hidden');
    els.btnAddons.classList.add('hidden');
    els.smartCut.checked = false;
  }

  // -------------------------------------------------------------- formatting
  const sampleRate = () => (engine.buffer ? engine.buffer.sampleRate : 44100);

  /** Format seconds as m:ss.mmm (h:mm:ss.mmm past an hour). */
  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const ms = Math.round((seconds - Math.floor(seconds)) * 1000);
    const mm = String(m).padStart(h > 0 ? 2 : 1, '0');
    const ss = String(s).padStart(2, '0');
    const mmm = String(Math.min(ms, 999)).padStart(3, '0');
    return (h > 0 ? h + ':' : '') + mm + ':' + ss + '.' + mmm;
  }

  /** Compact human label for the current zoom level. */
  function formatZoom(samplesPerPixel) {
    if (!samplesPerPixel) return '–';
    if (samplesPerPixel >= 1) {
      return (samplesPerPixel >= 100 ? Math.round(samplesPerPixel) : samplesPerPixel.toFixed(2)) + ' smp/px';
    }
    return (1 / samplesPerPixel).toFixed(1) + ' px/smp';
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function normalizeSelection(a, b) {
    const len = engine.buffer ? engine.buffer.length : 0;
    let start = clamp(Math.round(Math.min(a, b)), 0, len);
    let end = clamp(Math.round(Math.max(a, b)), 0, len);
    return { start, end };
  }

  // ---------------------------------------------------------------- status
  let toastTimer = 0;

  function setStatus(message, isError = false) {
    els.status.textContent = message;
    els.status.classList.toggle('error', isError);

    if (els.feedbackToast && els.feedbackToastMessage) {
      els.feedbackToastMessage.textContent = message;
      els.feedbackToast.classList.toggle('is-error', isError);
      els.feedbackToast.classList.add('is-visible');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        els.feedbackToast.classList.remove('is-visible');
      }, isError ? 5200 : 2600);
    }
  }

  // -------------------------------------------------------------- selection
  function syncSelectionUI() {
    const sel = state.selection;
    const hasSel = !!(sel && sel.end > sel.start);
    const sr = sampleRate();

    els.selStart.value = sel ? formatSelectionValue(sel.start, sr) : '';
    els.selEnd.value = sel ? formatSelectionValue(sel.end, sr) : '';
    els.selLength.textContent = sel
      ? formatTime((sel.end - sel.start) / sr) + ' · ' + (sel.end - sel.start).toLocaleString('en-US') + ' smp'
      : '–';

    els.btnTrim.disabled = !hasSel;
    els.btnCut.disabled = !hasSel;
    els.btnClearSel.disabled = !hasSel;
    syncMenus();
  }

  function formatSelectionValue(samples, sr) {
    if (state.unit === 'samples') return String(samples);
    return (samples / sr * 1000).toFixed(3);
  }

  function parseSelectionValue(raw, sr) {
    const v = parseFloat(raw);
    if (!Number.isFinite(v)) return null;
    return state.unit === 'samples' ? Math.round(v) : Math.round(v / 1000 * sr);
  }

  /** Optionally snap a sample position to the nearest zero crossing (zoom-adaptive radius). */
  function maybeSnap(sampleIndex, edge = 'start') {
    if (!els.snapZero.checked || !engine.buffer) return sampleIndex;
    const view = waveform.getView();
    const maxDist = clamp(Math.round(8 * (view.samplesPerPixel || 100)), 8, 2048);
    let snapped = engine.findZeroCrossing(sampleIndex, maxDist);
    if (els.smartCut.checked) {
      snapped = engine.findSilenceBoundary(
        snapped,
        edge,
        Math.max(maxDist, Math.round(engine.buffer.sampleRate * 0.12))
      );
      snapped = engine.findZeroCrossing(snapped, maxDist);
    }
    return snapped;
  }

  /** Commit a selection (samples), snapping edges if enabled. */
  function commitSelection(start, end, options = {}) {
    const len = engine.buffer ? engine.buffer.length : 0;
    let a = clamp(Math.round(start), 0, len);
    let b = clamp(Math.round(end), 0, len);
    if (options.snap !== false) {
      a = maybeSnap(a, 'start');
      b = maybeSnap(b, 'end');
    }
    if (a > b) [a, b] = [b, a];
    state.selection = { start: a, end: b };
    waveform.setSelection(a, b);
    syncSelectionUI();
  }

  function clearSelection() {
    state.selection = null;
    waveform.setSelection(null, null);
    syncSelectionUI();
  }

  const addonRegistry = {
    silence: {
      name: 'Silence tools', type: 'bundled', size: '1.2 KB', license: 'CGRLabs DSP',
      accelerator: 'CPU', status: 'installed', description: 'Boundary snapping and remove-silence detection.',
    },
    levels: {
      name: 'Level tools', type: 'bundled', size: '2.4 KB', license: 'CGRLabs DSP',
      accelerator: 'CPU', status: 'installed', description: 'Normalize, gate, fades, reverse, and clipping checks.',
    },
    vad: {
      name: 'Smart voice activity', type: 'model', size: '~2.1 MB', license: 'MIT',
      accelerator: 'CPU / WebGPU', status: 'planned', description: 'Speech, music, and ambient-noise boundaries.',
    },
    noise: {
      name: 'Noise reduction', type: 'model', size: '~0.8 MB', license: 'MIT',
      accelerator: 'CPU', status: 'planned', description: 'UL-UNAS local speech enhancement.',
    },
    transcription: {
      name: 'Speech transcription', type: 'model', size: '~41 MB download', license: 'Apache-2.0',
      accelerator: 'CPU / WebAssembly', status: 'planned', description: 'English speech transcription, processed locally.',
    },
  };

  async function syncAddonCards() {
    let installedAddons = [];
    if (window.slimtrimAddons && window.slimtrimAddons.list) {
      try {
        installedAddons = await window.slimtrimAddons.list();
      } catch (_) {
        installedAddons = [];
      }
    }

    document.querySelectorAll('[data-addon]').forEach((button) => {
      const feature = button.getAttribute('data-addon');
      const addon = addonRegistry[feature];
      if (!addon) return;
      const hasBrowserRuntime = Boolean(window.slimtrimWebRuntime);
      if (!window.slimtrimAddons && addon.type === 'model') {
        addon.status = hasBrowserRuntime && feature === 'transcription' ? 'available' : 'planned';
      }
      const installed = installedAddons.find((item) => item.id === feature);
      if (installed) addon.status = installed.status;
      if (addon.type === 'bundled') {
        button.textContent = 'Installed';
      } else if (hasBrowserRuntime && feature === 'transcription') {
        button.textContent = 'Browser ready';
      } else {
        button.textContent = addon.status === 'installed' ? 'Remove' : addon.status === 'available' && window.slimtrimAddons ? 'Install' : addon.status === 'available' ? 'Desktop only' : 'Coming soon';
      }
      button.classList.toggle('is-installed', addon.status === 'installed');
      button.disabled = addon.type === 'bundled' ||
        (hasBrowserRuntime && feature === 'transcription') ||
        (feature === 'noise' && state.noiseReducing) ||
        (addon.status !== 'available' && addon.status !== 'installed');
      button.title = addon.name + ' · ' + addon.size + ' · ' + addon.license + ' · ' + addon.accelerator;

      const card = button.closest('.addon-card');
      if (card) {
        card.dataset.status = addon.status;
        card.setAttribute('aria-label', addon.name + ', ' + addon.size + ', ' + addon.status);
      }
    });
    syncNoiseReductionButton();
  }

  function syncNoiseReductionButton() {
    if (!els.btnNoiseReduction) return;
    const installed = addonRegistry.noise.status === 'installed';
    els.btnNoiseReduction.disabled = !engine.buffer || !window.slimtrimAddons || !installed || state.noiseReducing;
    els.btnNoiseReduction.textContent = state.noiseReducing ? 'Reducing…' : 'Reduce noise';
    els.btnNoiseReduction.title = installed
      ? 'Reduce noise in the selection or whole file (on-device)'
      : 'Install Noise reduction from Tools & add-ons first';
  }

  window.addEventListener('slimtrim-web-runtime-ready', syncAddonCards);

  // -------------------------------------------------------- file loading
  async function loadFile(file) {
    if (!file) return;
    stopPlayback();
    const isVideo = window.SlimTrimMediaTypes.isVideoFile(file);
    setStatus((isVideo ? 'extracting audio from ' : 'loading ') + file.name + ' …');
    try {
      if (isVideo) {
        let extracted;
        if (window.slimtrimAddons && window.slimtrimAddons.extractAudioFromVideo) {
          const bytes = await window.slimtrimAddons.extractAudioFromVideo(file);
          extracted = new File([bytes], window.SlimTrimMediaTypes.audioFileName(file.name), { type: 'audio/wav' });
        } else if (window.slimtrimWebRuntime) {
          extracted = await window.slimtrimWebRuntime.extractAudioFromVideo(file, (progress) => {
            setStatus('extracting audio from video · ' + Math.round(progress * 100) + '%');
          });
        } else {
          throw new Error('Video audio import is unavailable in this browser. Open the hosted web build or desktop app.');
        }

        if (extracted.buffer) engine.loadBuffer(extracted.buffer, extracted.name);
        else await engine.loadFile(extracted);
      } else {
        await engine.loadFile(file);
      }
      state.selection = null;
      waveform.setBuffer(engine.buffer);
      waveform.setSelection(null, null);
      waveform.fit();
      els.emptyState.classList.add('hidden');
      const displayName = file.name + (isVideo ? ' (audio track)' : '');
      els.fileName.textContent = displayName;
      els.fileName.title = file.name;
      els.fileName.classList.add('is-loaded');
      els.toolbarFileName.textContent = displayName;
      els.toolbarFileName.title = file.name;
      els.fileMeta.textContent = (isVideo ? 'Audio from video · ' : '') + formatTime(engine.buffer.duration) + ' · ' +
        (engine.buffer.sampleRate / 1000) + ' kHz · ' + engine.buffer.numberOfChannels + ' ch';
      updateFileAnalysis();
      els.toolbarFileMeta.textContent = (engine.buffer.sampleRate / 1000) + ' kHz · ' +
        engine.buffer.numberOfChannels + ' ch · ' + formatTime(engine.buffer.duration);
      populateSampleRates();
      setControlsEnabled(true);
      els.transcriptPanel.classList.add('hidden');
      els.transcriptOutput.value = '';
      syncSelectionUI();
      setStatus((isVideo ? 'loaded audio from ' : 'loaded ') + file.name + ' · ' + formatTime(engine.buffer.duration) + ' · ' +
        (engine.buffer.sampleRate / 1000) + ' kHz · ' + engine.buffer.numberOfChannels + ' ch');
    } catch (err) {
      console.error(err);
      setStatus(err && err.message ? err.message : 'could not load "' + file.name + '"', true);
    }
  }

  function setControlsEnabled(enabled) {
    [els.btnPlay, els.btnStop, els.btnZoomIn, els.btnZoomOut, els.btnZoomFit,
      els.btnExport, els.selStart, els.selEnd, els.btnSelectAll,
      els.btnNormalize, els.btnFadeIn, els.btnFadeOut, els.btnGate,
      els.btnReverse, els.btnRemoveSilence, els.btnNoiseReduction, els.btnVad, els.btnTranscribe].forEach((el) => { el.disabled = !enabled; });
    syncNoiseReductionButton();
    if (enabled) syncHistoryButtons();
    syncMenus();
  }

  function syncHistoryButtons() {
    els.btnUndo.disabled = !engine.canUndo;
    els.btnRedo.disabled = !engine.canRedo;
    syncMenus();
  }

  function populateSampleRates() {
    const rates = [8000, 11025, 16000, 22050, 32000, 44100, 48000, 88200, 96000, 192000];
    const src = engine.buffer.sampleRate;
    const sel = els.exportSamplerate;
    sel.innerHTML = '';
    const keep = document.createElement('option');
    keep.value = 'keep';
    keep.textContent = 'keep (' + (src / 1000) + ' kHz)';
    sel.appendChild(keep);
    rates.forEach((r) => {
      const opt = document.createElement('option');
      opt.value = String(r);
      opt.textContent = (r / 1000) + ' kHz' + (r === src ? ' (source)' : '');
      sel.appendChild(opt);
    });
    sel.value = 'keep';
    syncExportControls();
  }

  /** True when the export format is MP3. */
  function updateFileAnalysis() {
    if (!engine.buffer || !els.fileQuality) return;
    const analysis = engine.analyze();
    const peak = analysis.peakDb.toFixed(1);
    if (analysis.clippedPercent > 0.01) {
      els.fileQuality.textContent = peak + ' dBFS · clipped';
      els.fileQuality.className = 'v mono is-warning';
    } else {
      els.fileQuality.textContent = peak + ' dBFS · clean';
      els.fileQuality.className = 'v mono';
    }
  }

  function applyExportPreset(preset) {
    if (preset === 'podcast') {
      els.exportFormat.value = 'mp3';
      els.exportBitrate.value = '128';
      els.exportSamplerate.value = '44100';
      els.exportChannels.value = 'mono';
      els.fadeIn.value = '10';
      els.fadeOut.value = '40';
    } else if (preset === 'music') {
      els.exportFormat.value = 'wav';
      els.exportBitdepth.value = '24';
      els.exportChannels.value = 'keep';
      els.fadeIn.value = '0';
      els.fadeOut.value = '0';
    } else if (preset === 'video') {
      els.exportFormat.value = 'wav';
      els.exportBitdepth.value = '16';
      els.exportSamplerate.value = '48000';
      els.exportChannels.value = 'stereo';
      els.fadeIn.value = '5';
      els.fadeOut.value = '20';
    }
    syncExportControls();
  }

  function isMp3Selected() {
    return els.exportFormat.value === 'mp3';
  }

  /** Index of the given value among a select's options, or -1. */
  function optionIndex(select, value) {
    const opts = select.options;
    for (let i = 0; i < opts.length; i++) {
      if (opts[i].value === value) return i;
    }
    return -1;
  }

  /**
   * Keep the export controls consistent with the chosen format and buffer.
   * MP3 rules: sample rates are capped at 48 kHz, 3+ channel sources fall back
   * to stereo, and the usable bitrates depend on the output sample rate.
   */
  function syncExportControls() {
    const mp3 = isMp3Selected();
    els.fieldBitdepth.classList.toggle('hidden', mp3);
    els.fieldBitrate.classList.toggle('hidden', !mp3);
    if (!state.exporting) {
      els.btnExportLabel.textContent = mp3 ? 'Export MP3' : 'Export WAV';
    }

    const srcRate = sampleRate();
    const hasBuffer = !!engine.buffer;
    const rateOpts = els.exportSamplerate.options;

    // MP3 supports sample rates up to 48 kHz only.
    for (let i = 0; i < rateOpts.length; i++) {
      const opt = rateOpts[i];
      if (opt.value === 'keep') continue;
      opt.disabled = mp3 && parseInt(opt.value, 10) > 48000;
    }
    if (mp3) {
      if (els.exportSamplerate.value !== 'keep' && parseInt(els.exportSamplerate.value, 10) > 48000) {
        els.exportSamplerate.value = 'keep';
      }
      if (els.exportSamplerate.value === 'keep' && srcRate > 48000) {
        els.exportSamplerate.value = '48000';
      }
    }

    // Channels: remember whether "keep" is usable for MP3 (<= 2 channels).
    const keepIdx = optionIndex(els.exportChannels, 'keep');
    if (keepIdx !== -1) {
      const keepDisabled = mp3 && hasBuffer && engine.buffer.numberOfChannels > 2;
      els.exportChannels.options[keepIdx].disabled = keepDisabled;
      if (keepDisabled && els.exportChannels.value === 'keep') els.exportChannels.value = 'stereo';
    }

    // Bitrate limits depend on the effective MP3 output rate.
    if (mp3) {
      const chosen = els.exportSamplerate.value;
      const effRate = chosen === 'keep' ? srcRate : parseInt(chosen, 10);
      const allowed = encodeMP3.allowedBitrates(effRate);
      const brOpts = els.exportBitrate.options;
      for (let i = 0; i < brOpts.length; i++) {
        brOpts[i].disabled = allowed.indexOf(parseInt(brOpts[i].value, 10)) === -1;
      }
      if (allowed.indexOf(parseInt(els.exportBitrate.value, 10)) === -1) {
        els.exportBitrate.value = String(allowed[allowed.length - 1]);
      }
    }
  }

  // ------------------------------------------------------------- editing
  function refreshBuffer({ refit = false } = {}) {
    stopPlayback();
    const view = waveform.getView();
    waveform.setBuffer(engine.buffer);
    if (refit || !view) waveform.fit();
    else waveform.setView(view.start, view.samplesPerPixel);
    state.selection = null;
    waveform.setSelection(null, null);
    waveform.setPlayhead(null);
    waveform.setMarkers([]);
    syncSelectionUI();
    syncHistoryButtons();
    updateFileAnalysis();
  }

  function doTrim() {
    if (!state.selection || state.selection.end <= state.selection.start) return;
    const { start, end } = state.selection;
    engine.trimTo(start, end);
    refreshBuffer({ refit: true });
    setStatus('trimmed to selection · ' + formatTime(engine.buffer.duration) + ' left');
  }

  function doCut() {
    if (!state.selection || state.selection.end <= state.selection.start) return;
    const { start, end } = state.selection;
    engine.cut(start, end);
    refreshBuffer({ refit: false });
    setStatus('cut selection · ' + formatTime(engine.buffer.duration) + ' left');
  }

  function selectionOrAll() {
    if (!engine.buffer) return null;
    if (state.selection && state.selection.end > state.selection.start) {
      return { start: state.selection.start, end: state.selection.end };
    }
    return { start: 0, end: engine.buffer.length };
  }

  function doProcess(effect, value = 0) {
    const range = selectionOrAll();
    if (!range) return;
    if (!engine.process(range.start, range.end, effect, value)) return;
    refreshBuffer({ refit: false });
    const labels = {
      normalize: 'normalized',
      'fade-in': 'applied fade in',
      'fade-out': 'applied fade out',
      gate: 'applied noise gate',
      reverse: 'reversed audio',
    };
    setStatus(labels[effect] || 'applied effect');
  }

  function doRemoveSilence() {
    if (!engine.buffer) return;
    const thresholdDb = clamp(parseFloat(els.gateThreshold.value) || -45, -90, 0);
    const minSilenceMs = clamp(parseFloat(els.silenceDuration.value) || 180, 20, 5000);
    const removed = engine.removeSilence({ thresholdDb, minSilenceMs });
    if (removed === 0) {
      setStatus('no removable silence found');
      return;
    }
    refreshBuffer({ refit: true });
    setStatus('removed silence · ' + (removed / sampleRate()).toFixed(3) + ' seconds');
  }

  async function doNoiseReduction() {
    if (!engine.buffer || state.noiseReducing) return;
    if (!window.slimtrimAddons || addonRegistry.noise.status !== 'installed') {
      setStatus('install Noise reduction from Tools & add-ons first', true);
      return;
    }

    const range = selectionOrAll();
    const sourceBuffer = engine.buffer;
    const channels = Array.from({ length: sourceBuffer.numberOfChannels }, (_, channel) =>
      sourceBuffer.getChannelData(channel).slice(range.start, range.end)
    );

    state.noiseReducing = true;
    syncNoiseReductionButton();
    syncAddonCards();
    setStatus('reducing noise locally …');
    try {
      const enhanced = await window.slimtrimAddons.enhance(channels, sourceBuffer.sampleRate, (progress) => {
        if (progress && progress.id === 'noise' && Number.isFinite(progress.progress)) {
          setStatus('reducing noise locally · ' + Math.round(progress.progress * 100) + '%');
        }
      });
      if (engine.buffer !== sourceBuffer) {
        throw new Error('The audio changed during noise reduction; the result was discarded.');
      }
      if (!Array.isArray(enhanced) ||
          !engine.replaceRange(range.start, range.end, enhanced.map((channel) => Float32Array.from(channel)))) {
        throw new Error('Noise reduction returned audio with an unexpected shape.');
      }
      refreshBuffer({ refit: false });
      setStatus('noise reduced · undo is available');
    } catch (error) {
      setStatus('noise reduction failed: ' + (error && error.message ? error.message : error), true);
    } finally {
      state.noiseReducing = false;
      syncNoiseReductionButton();
      syncAddonCards();
    }
  }

  function doUndo() {
    if (!engine.undo()) return;
    refreshBuffer();
    setStatus('undo');
  }

  function doRedo() {
    if (!engine.redo()) return;
    refreshBuffer();
    setStatus('redo');
  }

  // ------------------------------------------------------------ playback
  function ensureAudioContext() {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
    }
    return audioCtx;
  }

  function startPlayback() {
    if (!engine.buffer) return;
    stopPlayback();
    const ctx = ensureAudioContext();
    if (ctx.state === 'suspended') ctx.resume();

    const sr = engine.buffer.sampleRate;
    const hasSel = state.selection && state.selection.end > state.selection.start;
    const startSample = hasSel ? state.selection.start : 0;
    const endSample = hasSel ? state.selection.end : engine.buffer.length;
    const durSec = (endSample - startSample) / sr;
    if (durSec <= 0) return;

    sourceNode = ctx.createBufferSource();
    sourceNode.buffer = engine.buffer;
    gainNode = ctx.createGain();

    const fadeInSec = Math.min(readMs(els.fadeIn) / 1000, durSec);
    const fadeOutSec = Math.min(readMs(els.fadeOut) / 1000, durSec - fadeInSec);
    const when = ctx.currentTime + 0.01;
    const g = gainNode.gain;
    g.setValueAtTime(fadeInSec > 0 ? 0 : 1, when);
    if (fadeInSec > 0) g.linearRampToValueAtTime(1, when + fadeInSec);
    if (fadeOutSec > 0) {
      g.setValueAtTime(1, when + durSec - fadeOutSec);
      g.linearRampToValueAtTime(0, when + durSec);
    }

    sourceNode.connect(gainNode).connect(ctx.destination);
    sourceNode.start(when, startSample / sr, durSec);

    playStartedAt = when;
    playOffset = startSample;
    playEnd = endSample;
    state.playing = true;
    els.btnPlay.classList.add('is-playing');
    els.btnPlay.title = 'Stop (Space)';
    els.btnPlayLabel.textContent = 'Stop';
    els.btnStop.disabled = false;

    sourceNode.onended = () => {
      if (state.playing) stopPlayback();
    };

    const tick = () => {
      if (!state.playing || !audioCtx) return;
      const elapsed = audioCtx.currentTime - playStartedAt;
      const pos = clamp(playOffset + elapsed * sr, playOffset, playEnd);
      waveform.setPlayhead(pos);
      els.timeCursor.textContent = formatTime(pos / sr);
      if (elapsed * sr < playEnd - playOffset) playRaf = requestAnimationFrame(tick);
    };
    playRaf = requestAnimationFrame(tick);
  }

  function stopPlayback() {
    if (playRaf) cancelAnimationFrame(playRaf);
    playRaf = 0;
    if (sourceNode) {
      sourceNode.onended = null;
      try { sourceNode.stop(); } catch (_) { /* already stopped */ }
      try { sourceNode.disconnect(); } catch (_) { /* noop */ }
      sourceNode = null;
    }
    if (gainNode) {
      try { gainNode.disconnect(); } catch (_) { /* noop */ }
      gainNode = null;
    }
    state.playing = false;
    els.btnPlay.classList.remove('is-playing');
    els.btnPlay.title = 'Play (Space)';
    els.btnPlayLabel.textContent = 'Play';
    if (els.btnStop) els.btnStop.disabled = !engine.buffer;
  }

  function togglePlayback() {
    if (state.playing) stopPlayback();
    else startPlayback();
  }

  function readMs(input) {
    const v = parseFloat(input.value);
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  // -------------------------------------------------------------- export
  async function doExport() {
    if (!engine.buffer || state.exporting) return;
    const mp3 = isMp3Selected();
    const srcRate = engine.buffer.sampleRate;
    const sel = state.selection && state.selection.end > state.selection.start ? state.selection : null;

    let targetRate = els.exportSamplerate.value === 'keep' ? undefined : parseInt(els.exportSamplerate.value, 10);
    let channelMode = els.exportChannels.value;
    let bitDepth = null;
    let bitrate = null;

    if (mp3) {
      // MP3: clamp to 48 kHz, fold 3+ channel sources to stereo, CBR bitrate.
      if (targetRate === undefined && srcRate > 48000) targetRate = 48000;
      if (targetRate !== undefined && targetRate > 48000) targetRate = 48000;
      if (channelMode === 'keep' && engine.buffer.numberOfChannels > 2) channelMode = 'stereo';
      bitrate = parseInt(els.exportBitrate.value, 10);
      if (!Number.isFinite(bitrate)) bitrate = 192;
    } else {
      const bitDepthRaw = els.exportBitdepth.value;
      bitDepth = bitDepthRaw === 'float32' ? 'float32' : parseInt(bitDepthRaw, 10);
    }

    state.exporting = true;
    els.btnExport.disabled = true;
    els.btnExport.classList.add('is-busy');
    els.btnExportLabel.textContent = mp3 ? 'Encoding MP3… 0%' : 'Rendering…';
    setStatus(mp3 ? 'rendering ' + bitrate + ' kbps MP3 …' : 'rendering WAV …');
    syncMenus();

    try {
      const rendered = await engine.render({
        startSample: sel ? sel.start : undefined,
        endSample: sel ? sel.end : undefined,
        fadeInMs: readMs(els.fadeIn),
        fadeOutMs: readMs(els.fadeOut),
        sampleRate: targetRate,
        channels: channelMode,
      });

      let blob;
      let ext;
      let detail;
      if (mp3) {
        blob = await encodeMP3(rendered, {
          bitrate,
          onProgress: (fraction) => {
            els.btnExportLabel.textContent = 'Encoding MP3… ' + Math.round(fraction * 100) + '%';
          },
        });
        ext = '.mp3';
        detail = 'MP3 ' + bitrate + ' kbps';
      } else {
        blob = encodeWAV(rendered, { bitDepth });
        ext = '.wav';
        detail = 'WAV ' + bitDepthLabel(bitDepth);
      }

      const base = (engine.name || 'audio').replace(/\.[^.]+$/, '');
      const fileName = base + (sel ? ' (trimmed)' : '') + ext;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      setStatus('exported ' + fileName + ' · ' + detail + ' · ' +
        (rendered.sampleRate / 1000) + ' kHz · ' + rendered.numberOfChannels + ' ch · ' +
        formatTime(rendered.duration));
    } catch (err) {
      console.error(err);
      setStatus('export failed: ' + (err && err.message ? err.message : err), true);
    } finally {
      state.exporting = false;
      els.btnExport.classList.remove('is-busy');
      els.btnExportLabel.textContent = mp3 ? 'Export MP3' : 'Export WAV';
      els.btnExport.disabled = !engine.buffer;
      syncExportControls();
      syncMenus();
    }
  }

  function bitDepthLabel(bitDepth) {
    return bitDepth === 'float32' ? '32-bit float' : bitDepth + '-bit';
  }

  // ------------------------------------------------------ menu bar & dialogs
  const menuEls = Array.from(document.querySelectorAll('#menubar .menu'));
  let openMenu = null;

  function closeMenus() {
    menuEls.forEach((m) => {
      m.classList.remove('open');
      const b = m.querySelector('.menu-btn');
      if (b) b.setAttribute('aria-expanded', 'false');
    });
    openMenu = null;
  }

  function toggleMenu(menu) {
    const wasOpen = menu.classList.contains('open');
    closeMenus();
    if (!wasOpen) {
      menu.classList.add('open');
      const b = menu.querySelector('.menu-btn');
      if (b) b.setAttribute('aria-expanded', 'true');
      openMenu = menu;
    }
  }

  menuEls.forEach((menu) => {
    const btn = menu.querySelector('.menu-btn');
    if (!btn) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMenu(menu);
    });
    // Hover-switch between menus while one is already open (native behaviour).
    btn.addEventListener('mouseenter', () => {
      if (openMenu && openMenu !== menu) toggleMenu(menu);
    });
  });

  document.addEventListener('click', (e) => {
    if (!(e.target && e.target.closest && e.target.closest('.menu'))) closeMenus();
  });

  /** Zoom around the horizontal centre of the canvas. */
  function zoomCenter(factor) {
    const r = els.canvas.getBoundingClientRect();
    waveform.zoomAt(r.left + r.width / 2, factor);
  }

  /** Select the entire loaded buffer. */
  function selectAll() {
    if (!engine.buffer) return;
    commitSelection(0, engine.buffer.length);
    setStatus('selected all · ' + formatTime(engine.buffer.duration));
  }

  function anyDialogOpen() {
    return Array.from(document.querySelectorAll('.dialog')).some((d) => !d.classList.contains('hidden'));
  }

  function openDialog(id) {
    closeDialogs();
    const d = $(id);
    if (d) d.classList.remove('hidden');
  }

  function closeDialogs() {
    document.querySelectorAll('.dialog').forEach((d) => d.classList.add('hidden'));
  }

  document.querySelectorAll('.dialog [data-close]').forEach((el) => {
    el.addEventListener('click', closeDialogs);
  });

  /** Map of data-action → handler, shared by menu items and inspector buttons. */
  const actions = {
    open: () => els.fileInput.click(),
    'export-wav': () => { els.exportFormat.value = 'wav'; syncExportControls(); doExport(); },
    'export-mp3': () => { els.exportFormat.value = 'mp3'; syncExportControls(); doExport(); },
    undo: doUndo,
    redo: doRedo,
    'select-all': selectAll,
    trim: doTrim,
    cut: doCut,
    'clear-sel': clearSelection,
    'zoom-in': () => zoomCenter(0.5),
    'zoom-out': () => zoomCenter(2),
    fit: () => waveform.fit(),
    'toggle-snap': () => { els.snapZero.checked = !els.snapZero.checked; syncMenus(); },
    shortcuts: () => openDialog('dialog-shortcuts'),
    about: () => openDialog('dialog-about'),
    addons: () => openDialog('dialog-addons'),
  };

  document.querySelectorAll('[data-action]').forEach((el) => {
    el.addEventListener('click', () => {
      const fn = actions[el.getAttribute('data-action')];
      if (fn) fn();
      if (el.closest('.menu')) closeMenus();
    });
  });

  /** Keep menu item enabled/checked state in sync with the app. */
  function setMenuDisabled(action, disabled) {
    const el = document.querySelector('.menu-item[data-action="' + action + '"]');
    if (el) el.disabled = disabled;
  }

  function syncMenus() {
    const hasBuf = !!engine.buffer;
    const hasSel = !!(state.selection && state.selection.end > state.selection.start);
    setMenuDisabled('undo', !engine.canUndo);
    setMenuDisabled('redo', !engine.canRedo);
    setMenuDisabled('trim', !hasSel);
    setMenuDisabled('cut', !hasSel);
    setMenuDisabled('clear-sel', !hasSel);
    setMenuDisabled('select-all', !hasBuf);
    setMenuDisabled('export-wav', !hasBuf || state.exporting);
    setMenuDisabled('export-mp3', !hasBuf || state.exporting);
    setMenuDisabled('zoom-in', !hasBuf);
    setMenuDisabled('zoom-out', !hasBuf);
    setMenuDisabled('fit', !hasBuf);
    const snapItem = document.querySelector('.menu-check[data-action="toggle-snap"]');
    if (snapItem) snapItem.setAttribute('aria-checked', els.snapZero.checked ? 'true' : 'false');
  }

  // ------------------------------------------------------- selection inputs
  function onSelectionInputChanged() {
    if (!engine.buffer) return;
    const sr = sampleRate();
    const startRaw = els.selStart.value;
    const endRaw = els.selEnd.value;
    if (startRaw === '' && endRaw === '') { clearSelection(); return; }
    const start = startRaw === '' ? 0 : parseSelectionValue(startRaw, sr);
    const end = endRaw === '' ? engine.buffer.length : parseSelectionValue(endRaw, sr);
    if (start === null || end === null) return;
    commitSelection(start, end);
  }

  function onUnitChanged() {
    state.unit = els.unitSelect.value;
    const isMs = state.unit === 'ms';
    [els.selStart, els.selEnd].forEach((el) => {
      el.step = isMs ? '0.001' : '1';
    });
    syncSelectionUI();
  }

  /** Nudge one selection edge by a number of samples. */
  function nudgeEdge(edge, deltaSamples) {
    if (!engine.buffer) return;
    const sr = sampleRate();
    const len = engine.buffer.length;
    let sel = state.selection;
    if (!sel) {
      // No selection: create a collapsed one at the playhead-ish start, then nudge.
      sel = { start: 0, end: 1 };
    }
    let { start, end } = sel;
    if (edge === 'start') start = clamp(start + deltaSamples, 0, end);
    else end = clamp(end + deltaSamples, start, len);
    commitSelection(start, end, { snap: false });
    setStatus((edge === 'start' ? 'start ' : 'end ') + (state.unit === 'ms'
      ? ((edge === 'start' ? state.selection.start : state.selection.end) / sr * 1000).toFixed(3) + ' ms'
      : (edge === 'start' ? state.selection.start : state.selection.end) + ' smp'));
  }

  // -------------------------------------------------------------- wiring
  els.btnOpen.addEventListener('click', () => els.fileInput.click());
  if (els.emptyOpen) els.emptyOpen.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', () => {
    const file = els.fileInput.files[0];
    els.fileInput.value = '';
    loadFile(file);
  });

  els.btnUndo.addEventListener('click', doUndo);
  els.btnRedo.addEventListener('click', doRedo);

  els.btnPlay.addEventListener('click', togglePlayback);
  els.btnStop.addEventListener('click', stopPlayback);

  els.selStart.addEventListener('change', onSelectionInputChanged);
  els.selEnd.addEventListener('change', onSelectionInputChanged);
  els.selStart.addEventListener('keydown', (e) => { if (e.key === 'Enter') onSelectionInputChanged(); });
  els.selEnd.addEventListener('keydown', (e) => { if (e.key === 'Enter') onSelectionInputChanged(); });
  els.unitSelect.addEventListener('change', onUnitChanged);
  els.smartCut.addEventListener('change', () => {
    setStatus(els.smartCut.checked
      ? 'smart silence snapping enabled'
      : 'smart silence snapping disabled');
  });

  els.btnTrim.addEventListener('click', doTrim);
  els.btnCut.addEventListener('click', doCut);
  els.btnNormalize.addEventListener('click', () => doProcess('normalize', -1));
  els.btnFadeIn.addEventListener('click', () => doProcess('fade-in'));
  els.btnFadeOut.addEventListener('click', () => doProcess('fade-out'));
  els.btnGate.addEventListener('click', () => {
    const thresholdDb = clamp(parseFloat(els.gateThreshold.value) || -45, -90, 0);
    doProcess('gate', thresholdDb);
  });
  els.btnReverse.addEventListener('click', () => doProcess('reverse'));
  els.btnRemoveSilence.addEventListener('click', doRemoveSilence);
  els.btnNoiseReduction.addEventListener('click', doNoiseReduction);
  els.btnVad.addEventListener('click', async () => {
    if (!engine.buffer || !window.slimtrimAddons) return;
    const pcm = engine.buffer.getChannelData(0).slice();
    setStatus('analyzing speech regions …');
    try {
      const result = await window.slimtrimAddons.analyze('vad', pcm, engine.buffer.sampleRate);
      if (result.regions && result.regions.length) {
        const first = result.regions[0];
        commitSelection(first.start, first.end, { snap: false });
        setStatus('speech detected · ' + result.regions.length + ' region(s)');
      } else {
        clearSelection();
        setStatus('no speech regions detected');
      }
    } catch (error) {
      setStatus('speech analysis failed: ' + (error && error.message ? error.message : error), true);
    }
  });
  els.btnTranscribe.addEventListener('click', async () => {
    if (!engine.buffer) return;
    const addons = window.slimtrimAddons || window.slimtrimWebRuntime;
    if (!addons) {
      setStatus('local transcription is unavailable in this browser', true);
      return;
    }
    const pcm = engine.buffer.getChannelData(0).slice();
    els.btnTranscribe.disabled = true;
    setStatus('loading local transcription model …');
    try {
      const result = await addons.analyze('transcription', pcm, engine.buffer.sampleRate, (progress) => {
        if (progress && progress.status === 'progress' && Number.isFinite(progress.progress)) {
          const name = progress.file ? progress.file.split('/').pop() : 'model';
          setStatus('downloading ' + name + ' · ' + Math.round(progress.progress) + '%');
        }
      });
      els.transcriptOutput.value = result.text || '';
      const markers = (result.chunks || []).map((chunk) => {
        const timestamp = Array.isArray(chunk.timestamp) ? chunk.timestamp : [0, 0];
        const seconds = Number(timestamp[0]);
        return {
          sample: Math.round((Number.isFinite(seconds) ? seconds : 0) * engine.buffer.sampleRate),
          text: chunk.text || '',
        };
      });
      waveform.setMarkers(markers);
      els.transcriptPanel.classList.toggle('hidden', !result.text);
      setStatus(result.text ? 'transcription complete · ' + result.text.length + ' characters' : 'no speech detected');
    } catch (error) {
      setStatus('transcription failed: ' + (error && error.message ? error.message : error), true);
    } finally {
      els.btnTranscribe.disabled = !engine.buffer;
    }
  });

  els.btnZoomIn.addEventListener('click', () => {
    const r = els.canvas.getBoundingClientRect();
    waveform.zoomAt(r.left + r.width / 2, 0.5);
  });
  els.btnZoomOut.addEventListener('click', () => {
    const r = els.canvas.getBoundingClientRect();
    waveform.zoomAt(r.left + r.width / 2, 2);
  });
  els.btnZoomFit.addEventListener('click', () => waveform.fit());
  els.btnAddons.addEventListener('click', () => openDialog('dialog-addons'));
  document.querySelectorAll('[data-addon]').forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.getAttribute('data-addon');
      if (!window.slimtrimAddons) {
        setStatus('downloads are available in the desktop app', true);
        return;
      }
      const addon = addonRegistry[id];
      if (!addon) return;
      try {
        if (addon.status === 'installed') {
          await window.slimtrimAddons.remove(id);
          addon.status = 'available';
          setStatus(addon.name + ' removed');
        } else if (addon.status === 'available') {
          button.disabled = true;
          button.textContent = 'Installing…';
          await window.slimtrimAddons.install(id);
          addon.status = 'installed';
          setStatus(addon.name + ' installed');
        }
        syncAddonCards();
      } catch (error) {
        setStatus('add-on install failed: ' + (error && error.message ? error.message : error), true);
        syncAddonCards();
      }
    });
  });
  syncAddonCards();

  els.btnExport.addEventListener('click', doExport);
  els.exportFormat.addEventListener('change', syncExportControls);
  els.exportSamplerate.addEventListener('change', syncExportControls);
  els.exportPreset.addEventListener('change', () => {
    applyExportPreset(els.exportPreset.value);
    if (els.exportPreset.value !== 'custom') {
      setStatus(els.exportPreset.options[els.exportPreset.selectedIndex].text + ' preset applied');
    }
  });

  // Drag & drop
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    els.dropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.dropOverlay.classList.add('hidden');
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) loadFile(file);
  });

  // Mouse clicks must not leave a button focused, otherwise Space would
  // re-activate it instead of toggling playback.
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button') : null;
    if (btn) btn.blur();
  });
  // Drag/drop or clicking the waveform should not keep focus on a form field.
  els.canvas.addEventListener('pointerdown', () => {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  });

  // Keyboard shortcuts (ignored while typing in form fields).
  window.addEventListener('keydown', (e) => {
    const t = e.target;
    const typing = t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    const mod = e.ctrlKey || e.metaKey;

    if (mod && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      if (e.shiftKey) doRedo(); else doUndo();
      return;
    }
    if (mod && (e.key === 'y' || e.key === 'Y')) {
      e.preventDefault();
      doRedo();
      return;
    }
    if (mod && (e.key === 'o' || e.key === 'O')) {
      e.preventDefault();
      els.fileInput.click();
      return;
    }
    if (mod && (e.key === 'a' || e.key === 'A')) {
      e.preventDefault();
      selectAll();
      return;
    }
    if (mod && (e.key === 'e' || e.key === 'E')) {
      e.preventDefault();
      els.exportFormat.value = e.shiftKey ? 'mp3' : 'wav';
      syncExportControls();
      doExport();
      return;
    }
    if (typing) return;

    // Escape closes menus/dialogs first, then clears the selection.
    if (e.key === 'Escape') {
      if (openMenu) { closeMenus(); return; }
      if (anyDialogOpen()) { closeDialogs(); return; }
      clearSelection();
      return;
    }

    switch (e.key) {
      case ' ':
        e.preventDefault();
        togglePlayback();
        break;
      case 't': case 'T':
        doTrim();
        break;
      case 'c': case 'C':
        doCut();
        break;
      case '+': case '=':
        zoomCenter(0.5);
        break;
      case '-': case '_':
        zoomCenter(2);
        break;
      case '0':
        waveform.fit();
        break;
      case 'ArrowLeft': {
        e.preventDefault();
        nudgeEdge(e.shiftKey ? 'end' : 'start', -1);
        break;
      }
      case 'ArrowRight': {
        e.preventDefault();
        nudgeEdge(e.shiftKey ? 'end' : 'start', 1);
        break;
      }
      default:
        break;
    }
  });

  // Initial UI state.
  els.btnStop.disabled = true;
  setControlsEnabled(false);
  els.btnUndo.disabled = true;
  els.btnRedo.disabled = true;
  syncSelectionUI();
  syncExportControls();
})();
