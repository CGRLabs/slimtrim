'use strict';

/**
 * SlimTrim - waveform renderer.
 * Classic script: exposes exactly one global, WaveformView.
 * Pure Canvas 2D, DPR-aware, with an adaptive ruler, sample-level zoom,
 * selection handles and pan/zoom interactions.
 */
class WaveformView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{
   *   onSelectionChange?: (sel: { start: number, end: number } | null) => void,
   *   onViewChange?: (view: { start: number, samplesPerPixel: number }) => void,
   *   onCursorMove?: (samplePos: number | null) => void,
   *   onContextMenu?: (e: MouseEvent) => void,
   * }} [opts]
   */
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.opts = opts;

    /** @type {AudioBuffer|null} */
    this.buffer = null;
    /** @type {{ start: number, end: number }|null} */
    this.selection = null;
    this.view = { start: 0, samplesPerPixel: 1 };
    this.playhead = null;
    this.markers = [];
    this.hoverSample = null;

    // Envelope pyramid: each level is Float32Array(min) + Float32Array(max)
    // with a fixed bucket size, built from channel 0.
    this.PYRAMID_BUCKET = 256;
    this.pyramid = []; // [{ bucketSize, mins: Float32Array, maxs: Float32Array }]

    // Colors (read from CSS custom properties at draw time).
    this.colors = {};

    this.dpr = 1;
    this.cssWidth = 0;
    this.cssHeight = 0;
    this.RULER_H = 22;

    // Interaction state
    this._drag = null; // { mode: 'select'|'resize-l'|'resize-r'|'pan', ... }

    this._raf = 0;
    this._refreshColors();

    // Resize handling
    this._onResize = () => this._resize();
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(this._onResize);
      this._ro.observe(canvas.parentElement || canvas);
    } else {
      window.addEventListener('resize', this._onResize);
    }
    this._resize();
    this._bindEvents();
  }

  // ------------------------------------------------------------------ public

  /**
   * Set the audio buffer to display. null clears everything.
   * @param {AudioBuffer|null} buffer
   */
  setBuffer(buffer) {
    this.buffer = buffer || null;
    this.selection = null;
    this.playhead = null;
    this.hoverSample = null;
    this._buildPyramid();
    if (this.buffer) {
      this.view.start = 0;
      this.view.samplesPerPixel = this._maxSamplesPerPixel();
    } else {
      this.view = { start: 0, samplesPerPixel: 1 };
    }
    this._emitView();
    this._requestDraw();
  }

  /**
   * Set the selection in samples. Pass (null, null) to clear.
   * @param {number|null} start
   * @param {number|null} end
   */
  setSelection(start, end) {
    if (start === null || end === null || !this.buffer) {
      const changed = this.selection !== null;
      this.selection = null;
      if (changed && this.opts.onSelectionChange) this.opts.onSelectionChange(null);
      this._requestDraw();
      return;
    }
    const len = this.buffer.length;
    const a = Math.max(0, Math.min(len, Math.round(Math.min(start, end))));
    const b = Math.max(0, Math.min(len, Math.round(Math.max(start, end))));
    this.selection = { start: a, end: b };
    if (this.opts.onSelectionChange) this.opts.onSelectionChange({ start: a, end: b });
    this._requestDraw();
  }

  /** @returns {{ start: number, end: number }|null} the current selection. */
  getSelection() {
    return this.selection;
  }

  /**
   * Set the visible window. Values are clamped.
   * @param {number} startSample
   * @param {number} samplesPerPixel
   */
  setView(startSample, samplesPerPixel) {
    if (!this.buffer) return;
    const len = this.buffer.length;
    const spp = this._clampSpp(samplesPerPixel);
    const maxStart = Math.max(0, len - this.cssWidth * spp);
    this.view.start = Math.max(0, Math.min(maxStart, startSample));
    this.view.samplesPerPixel = spp;
    this._emitView();
    this._requestDraw();
  }

  /** @returns {{ start: number, samplesPerPixel: number }} the visible window. */
  getView() {
    return { start: this.view.start, samplesPerPixel: this.view.samplesPerPixel };
  }

  /** Zoom so the whole buffer fits. */
  fit() {
    if (!this.buffer) return;
    this.view.start = 0;
    this.view.samplesPerPixel = this._maxSamplesPerPixel();
    this._emitView();
    this._requestDraw();
  }

  /**
   * Zoom by factor around the sample under clientX.
   * @param {number} clientX  page X coordinate
   * @param {number} factor   <1 zoom in, >1 zoom out
   */
  zoomAt(clientX, factor) {
    if (!this.buffer) return;
    const rect = this.canvas.getBoundingClientRect();
    const px = clientX - rect.left;
    const anchorSample = this.view.start + px * this.view.samplesPerPixel;
    const newSpp = this._clampSpp(this.view.samplesPerPixel * factor);
    this.view.samplesPerPixel = newSpp;
    this.view.start = anchorSample - px * newSpp;
    this._clampView();
    this._emitView();
    this._requestDraw();
  }

  /**
   * Set (or clear) the playhead.
   * @param {number|null} samplePos
   */
  setPlayhead(samplePos) {
    this.playhead = Number.isFinite(samplePos) ? samplePos : null;
    this._requestDraw();
  }

  /** Set timestamp markers to draw above the waveform. */
  setMarkers(markers) {
    this.markers = Array.isArray(markers) ? markers.slice() : [];
    this._requestDraw();
  }

  /**
   * Map a page X coordinate to a (possibly fractional) sample index.
   * @param {number} clientX
   * @returns {number}
   */
  getSampleAtClientX(clientX) {
    const rect = this.canvas.getBoundingClientRect();
    return this.view.start + (clientX - rect.left) * this.view.samplesPerPixel;
  }

  // ------------------------------------------------------------------ setup

  _refreshColors() {
    const cs = getComputedStyle(document.documentElement);
    const get = (name, fallback) => (cs.getPropertyValue(name).trim() || fallback);
    this.colors = {
      wave: get('--wave', '#35d0ba'),
      waveOut: get('--wave-out', 'rgba(53, 208, 186, 0.18)'),
      selectionFill: get('--selection-fill', 'rgba(255, 180, 84, 0.14)'),
      selectionEdge: get('--selection-edge', '#ffb454'),
      grid: get('--grid', 'rgba(148, 163, 184, 0.12)'),
      rulerText: get('--ruler-text', '#6c7a8f'),
      bgPanel: get('--bg-panel', '#0d1117'),
      accent2: get('--accent-2', '#ffb454'),
      dim: get('--text-dim', '#7f8b9d'),
    };
  }

  _resize() {
    const wrap = this.canvas.parentElement;
    const w = Math.max(50, wrap ? wrap.clientWidth : this.canvas.clientWidth);
    const h = Math.max(50, wrap ? wrap.clientHeight : this.canvas.clientHeight);
    this.dpr = window.devicePixelRatio || 1;
    this.cssWidth = w;
    this.cssHeight = h;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this._refreshColors();
    // Keep the view valid after resize.
    if (this.buffer) {
      const len = this.buffer.length;
      const maxSpp = this._maxSamplesPerPixel();
      if (this.view.samplesPerPixel > maxSpp) this.view.samplesPerPixel = maxSpp;
      const maxStart = Math.max(0, len - this.cssWidth * this.view.samplesPerPixel);
      if (this.view.start > maxStart) this.view.start = maxStart;
      this._emitView();
    }
    this._requestDraw();
  }

  _maxSamplesPerPixel() {
    return this.buffer ? this.buffer.length / this.cssWidth : 1;
  }

  _clampSpp(spp) {
    if (!this.buffer) return Math.max(0.02, spp);
    return Math.min(this._maxSamplesPerPixel(), Math.max(0.02, spp));
  }

  _clampView() {
    if (!this.buffer) return;
    const len = this.buffer.length;
    const maxStart = Math.max(0, len - this.cssWidth * this.view.samplesPerPixel);
    this.view.start = Math.max(0, Math.min(maxStart, this.view.start));
  }

  _emitView() {
    if (this.opts.onViewChange) this.opts.onViewChange(this.getView());
  }

  _requestDraw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this._draw();
    });
  }

  // ---------------------------------------------------------------- pyramid

  /**
   * Precompute min/max envelope levels from channel 0 for fast overview zoom.
   * Level 0 scans the raw samples once; every higher level aggregates the
   * previous level, so building stays roughly O(n) even for long files.
   */
  _buildPyramid() {
    this.pyramid = [];
    if (!this.buffer) return;
    const data = this.buffer.getChannelData(0);
    const n = data.length;
    if (!n) return;
    const B = this.PYRAMID_BUCKET;

    let count = Math.ceil(n / B);
    let mins = new Float32Array(count);
    let maxs = new Float32Array(count);
    for (let b = 0; b < count; b++) {
      const from = b * B;
      const to = Math.min(n, from + B);
      let mn = data[from];
      let mx = data[from];
      for (let i = from + 1; i < to; i++) {
        const v = data[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      mins[b] = mn;
      maxs[b] = mx;
    }

    let bucketSize = B;
    while (true) {
      this.pyramid.push({ bucketSize, mins, maxs });
      if (count <= 1) break;
      const nextCount = Math.ceil(count / B);
      if (!(nextCount < count)) break; // impossible with B > 1; hard stop against bad state
      const nmins = new Float32Array(nextCount);
      const nmaxs = new Float32Array(nextCount);
      for (let b = 0; b < nextCount; b++) {
        const from = b * B;
        const to = Math.min(count, from + B);
        let mn = mins[from];
        let mx = maxs[from];
        for (let i = from + 1; i < to; i++) {
          if (mins[i] < mn) mn = mins[i];
          if (maxs[i] > mx) mx = maxs[i];
        }
        nmins[b] = mn;
        nmaxs[b] = mx;
      }
      mins = nmins;
      maxs = nmaxs;
      count = nextCount;
      bucketSize *= B;
    }
  }

  // ------------------------------------------------------------------ draw

  _draw() {
    const ctx = this.ctx;
    const w = this.cssWidth;
    const h = this.cssHeight;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (!this.buffer) {
      // Empty backdrop only; the DOM empty-state overlay explains what to do.
      return;
    }

    const plotTop = this.RULER_H;
    const plotH = h - plotTop;
    const midY = plotTop + plotH / 2;
    const spp = this.view.samplesPerPixel;
    const startSample = this.view.start;
    const visibleSamples = w * spp;
    const endSample = Math.min(this.buffer.length, startSample + visibleSamples);

    // Plot background
    ctx.fillStyle = this.colors.bgPanel;
    ctx.fillRect(0, plotTop, w, plotH);

    // Zero line
    ctx.strokeStyle = this.colors.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(midY) + 0.5);
    ctx.lineTo(w, Math.round(midY) + 0.5);
    ctx.stroke();

    // Ruler + grid
    this._drawRuler(startSample, spp, plotH);

    // Selection backdrop shading (behind waveform? spec: fill inside, dim outside)
    const sel = this.selection;

    // Waveform
    if (spp >= 1) {
      this._drawEnvelope(startSample, spp, plotTop, plotH, midY);
    } else {
      this._drawSamples(startSample, spp, plotTop, plotH, midY);
    }

    // Selection overlay
    if (sel && sel.end > sel.start) {
      const x1 = (sel.start - startSample) / spp;
      const x2 = (sel.end - startSample) / spp;
      // Dim the outside region
      ctx.fillStyle = this.colors.waveOut;
      if (x1 > 0) ctx.fillRect(0, plotTop, Math.min(x1, w), plotH);
      if (x2 < w) ctx.fillRect(Math.max(0, x2), plotTop, w - Math.max(0, x2), plotH);
      // Fill inside
      const ix1 = Math.max(0, x1);
      const ix2 = Math.min(w, x2);
      if (ix2 > ix1) {
        ctx.fillStyle = this.colors.selectionFill;
        ctx.fillRect(ix1, plotTop, ix2 - ix1, plotH);
        // Edges + grips
        ctx.strokeStyle = this.colors.selectionEdge;
        ctx.lineWidth = 2;
        ctx.beginPath();
        if (x1 >= 0 && x1 <= w) {
          ctx.moveTo(Math.round(x1), plotTop);
          ctx.lineTo(Math.round(x1), h);
        }
        if (x2 >= 0 && x2 <= w) {
          ctx.moveTo(Math.round(x2), plotTop);
          ctx.lineTo(Math.round(x2), h);
        }
        ctx.stroke();
        // Grips in the ruler band
        ctx.fillStyle = this.colors.selectionEdge;
        if (x1 >= 0 && x1 <= w) ctx.fillRect(Math.round(x1) - 3, 0, 6, this.RULER_H - 4);
        if (x2 >= 0 && x2 <= w) ctx.fillRect(Math.round(x2) - 3, 0, 6, this.RULER_H - 4);
      }
    }

    // Timestamp markers
    if (this.markers.length) {
      ctx.save();
      ctx.globalAlpha = 0.72;
      ctx.strokeStyle = this.colors.accent2;
      ctx.fillStyle = this.colors.accent2;
      ctx.lineWidth = 1;
      for (let i = 0; i < this.markers.length; i++) {
        const marker = this.markers[i];
        const px = (marker.sample - startSample) / spp;
        if (px < 0 || px > w) continue;
        ctx.beginPath();
        ctx.moveTo(Math.round(px) + 0.5, this.RULER_H);
        ctx.lineTo(Math.round(px) + 0.5, h);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(Math.round(px) - 4, this.RULER_H);
        ctx.lineTo(Math.round(px) + 4, this.RULER_H);
        ctx.lineTo(Math.round(px), this.RULER_H + 7);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // Hover cursor
    if (this.hoverSample !== null && this.hoverSample >= 0) {
      const hx = (this.hoverSample - startSample) / spp;
      if (hx >= 0 && hx <= w) {
        ctx.strokeStyle = this.colors.dim;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(hx) + 0.5, plotTop);
        ctx.lineTo(Math.round(hx) + 0.5, h);
        ctx.stroke();
      }
    }

    // Playhead
    if (this.playhead !== null) {
      const px = (this.playhead - startSample) / spp;
      if (px >= 0 && px <= w) {
        ctx.strokeStyle = this.colors.accent2;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(Math.round(px) + 0.5, 0);
        ctx.lineTo(Math.round(px) + 0.5, h);
        ctx.stroke();
      }
    }
  }

  /**
   * Envelope drawing via the pyramid (or direct scan at ~1:1 zoom).
   * @private
   */
  _drawEnvelope(startSample, spp, plotTop, plotH, midY) {
    const ctx = this.ctx;
    const w = this.cssWidth;
    const len = this.buffer.length;
    const amp = plotH / 2;
    const endSample = Math.min(len, startSample + w * spp);

    ctx.fillStyle = this.colors.wave;
    ctx.beginPath();
    for (let px = 0; px < w; px++) {
      const s0 = startSample + px * spp;
      const s1 = Math.min(len, s0 + spp);
      if (s0 >= endSample) break;

      let mn = Infinity;
      let mx = -Infinity;
      // Direct scan when few samples per pixel (cheap & exact).
      const count = s1 - s0;
      if (count <= 64) {
        const data = this.buffer.getChannelData(0);
        for (let i = Math.max(0, Math.floor(s0)); i < Math.ceil(s1) && i < len; i++) {
          const v = data[i];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      } else {
        // Coarse scan via lowest pyramid level covering this range,
        // refined by direct scan for the tail (keeps 60 fps on huge files).
        const level = this._pickLevel(spp * 64);
        if (level) {
          const b0 = Math.floor(s0 / level.bucketSize);
          const b1 = Math.min(Math.ceil(len / level.bucketSize), Math.ceil(s1 / level.bucketSize));
          for (let b = Math.max(0, b0); b < b1; b++) {
            if (level.mins[b] < mn) mn = level.mins[b];
            if (level.maxs[b] > mx) mx = level.maxs[b];
          }
        }
        // Refine with a bounded direct scan so overview accuracy stays good
        // without making each frame expensive on long files.
        const data = this.buffer.getChannelData(0);
        const from = Math.max(0, Math.floor(s0));
        const to = Math.min(len, Math.ceil(s1));
        const step = Math.max(1, Math.floor((to - from) / 512));
        for (let i = from; i < to; i += step) {
          const v = data[i];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }

      if (!Number.isFinite(mn) || !Number.isFinite(mx)) continue;
      const yTop = midY - mx * amp;
      const yBot = midY - mn * amp;
      ctx.fillRect(px, yTop, 1, Math.max(1, yBot - yTop));
    }
  }

  /**
   * Pick a pyramid level whose bucket size is roughly targetSamples wide.
   * @private
   */
  _pickLevel(targetSamples) {
    if (!this.pyramid.length) return null;
    let best = this.pyramid[0];
    let bestDiff = Math.abs(best.bucketSize - targetSamples);
    for (let i = 1; i < this.pyramid.length; i++) {
      const diff = Math.abs(this.pyramid[i].bucketSize - targetSamples);
      if (diff < bestDiff) {
        best = this.pyramid[i];
        bestDiff = diff;
      }
    }
    return best;
  }

  /**
   * Sample-level drawing when zoomed past 1 sample/px: zero line, polyline, dots.
   * @private
   */
  _drawSamples(startSample, spp, plotTop, plotH, midY) {
    const ctx = this.ctx;
    const w = this.cssWidth;
    const len = this.buffer.length;
    const amp = plotH / 2;
    const data = this.buffer.getChannelData(0);

    ctx.strokeStyle = this.colors.wave;
    ctx.lineWidth = 1;
    ctx.beginPath();
    let started = false;
    for (let i = Math.max(0, Math.floor(startSample)); i < Math.min(len, Math.ceil(startSample + w * spp)); i++) {
      const x = (i - startSample) / spp + 0.5;
      const y = midY - data[i] * amp;
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();

    // Dots when spacing is generous (sample markers).
    if (spp >= 2) {
      const r = spp >= 10 ? 2 : 1;
      ctx.fillStyle = this.colors.wave;
      for (let i = Math.max(0, Math.floor(startSample)); i < Math.min(len, Math.ceil(startSample + w * spp)); i++) {
        const x = (i - startSample) / spp + 0.5;
        const y = midY - data[i] * amp;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
    }
  }

  /**
   * Adaptive ruler band with nice time ticks + minor ticks + vertical grid.
   * @private
   */
  _drawRuler(startSample, spp, plotH) {
    const ctx = this.ctx;
    const w = this.cssWidth;
    const h = this.cssHeight;
    const sr = this.buffer.sampleRate;

    // Background
    ctx.fillStyle = this.colors.bgPanel;
    ctx.fillRect(0, 0, w, this.RULER_H);
    ctx.strokeStyle = this.colors.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, this.RULER_H - 0.5);
    ctx.lineTo(w, this.RULER_H - 0.5);
    ctx.stroke();

    // Nice step in seconds: aim for a label every 80-140 px.
    const secondsPerPx = spp / sr;
    const targetPx = 100;
    const rawStep = secondsPerPx * targetPx;
    // Steps below 1 ms are labelled with 4 decimals, so the smallest step is
    // 0.1 ms – every label stays distinguishable.
    const niceSteps = [
      0.0001, 0.0002, 0.0005,
      0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5,
      1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600,
    ];
    let step = niceSteps[niceSteps.length - 1];
    for (let i = 0; i < niceSteps.length; i++) {
      if (niceSteps[i] >= rawStep) {
        step = niceSteps[i];
        break;
      }
    }
    const minorDivs = 5;
    const minorStep = step / minorDivs;

    // Grid lines across the whole canvas (drawn faint).
    ctx.strokeStyle = this.colors.grid;
    ctx.lineWidth = 1;
    const firstMinor = Math.floor(startSample / sr / minorStep) * minorStep;
    ctx.beginPath();
    for (let t = firstMinor; t * sr < startSample + w * spp; t += minorStep) {
      const x = (t * sr - startSample) / spp;
      if (x < 0 || x > w) continue;
      ctx.moveTo(Math.round(x) + 0.5, this.RULER_H);
      ctx.lineTo(Math.round(x) + 0.5, h);
    }
    ctx.stroke();

    // Ruler ticks + labels
    ctx.fillStyle = this.colors.rulerText;
    ctx.strokeStyle = this.colors.rulerText;
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';
    const firstMajor = Math.floor(startSample / sr / step) * step;
    for (let t = firstMajor; t * sr < startSample + w * spp; t += step) {
      const x = (t * sr - startSample) / spp;
      if (x < -40 || x > w) continue;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, this.RULER_H - 6);
      ctx.lineTo(Math.round(x) + 0.5, this.RULER_H);
      ctx.stroke();
      if (x >= 2 && x <= w - 2) {
        ctx.fillText(this._formatTimeLabel(t, step), x + 3, this.RULER_H / 2);
      }
    }
  }

  /**
   * Format a seconds value for the ruler.
   * @private
   */
  _formatTimeLabel(seconds, step) {
    if (step < 0.001) {
      // sub-millisecond zoom: m:ss.mmmm
      const m = Math.floor(seconds / 60);
      const s = seconds - m * 60;
      return m + ':' + (s < 10 ? '0' : '') + s.toFixed(4);
    }
    if (step < 1) {
      // m:ss.mmm
      const m = Math.floor(seconds / 60);
      const s = seconds - m * 60;
      return m + ':' + (s < 10 ? '0' : '') + s.toFixed(3);
    }
    // m:ss
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds - m * 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  // -------------------------------------------------------------- events

  _bindEvents() {
    const c = this.canvas;

    c.addEventListener('pointerdown', (e) => {
      if (!this.buffer) return;
      try { c.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }
      const rect = c.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const sample = this.getSampleAtClientX(e.clientX);
      const spp = this.view.samplesPerPixel;

      const isPan = e.button === 1 || (e.shiftKey && e.button === 0);
      if (isPan) {
        this._drag = {
          mode: 'pan',
          startX: e.clientX,
          startView: this.view.start,
        };
        return;
      }

      if (e.button !== 0) return;

      // Near a selection edge (within 6 px)?
      if (this.selection && py >= 0) {
        const x1 = (this.selection.start - this.view.start) / spp;
        const x2 = (this.selection.end - this.view.start) / spp;
        if (Math.abs(px - x1) <= 6) {
          this._drag = { mode: 'resize-l' };
          return;
        }
        if (Math.abs(px - x2) <= 6) {
          this._drag = { mode: 'resize-r' };
          return;
        }
      }

      // Otherwise: new selection anchored at the click point.
      this._drag = { mode: 'select', anchor: sample, moved: false };
    });

    c.addEventListener('pointermove', (e) => {
      if (!this.buffer) return;
      const rect = c.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const sample = this.getSampleAtClientX(e.clientX);

      // Hover cursor (also when idle)
      this.hoverSample = sample;
      if (this.opts.onCursorMove) this.opts.onCursorMove(sample);
      this._requestDraw();

      if (!this._drag) {
        // Update cursor style for edge-resize affordance.
        this._updateCursor(px);
        return;
      }

      const spp = this.view.samplesPerPixel;
      if (this._drag.mode === 'pan') {
        const dxSamples = (e.clientX - this._drag.startX) * spp;
        this.view.start = this._drag.startView - dxSamples;
        this._clampView();
        this._emitView();
        this._requestDraw();
        return;
      }
      if (this._drag.mode === 'resize-l') {
        this.setSelection(Math.min(sample, this.selection.end - 1), this.selection.end);
        return;
      }
      if (this._drag.mode === 'resize-r') {
        this.setSelection(this.selection.start, Math.max(sample, this.selection.start + 1));
        return;
      }
      if (this._drag.mode === 'select') {
        if (Math.abs(sample - this._drag.anchor) > spp * 0.5) this._drag.moved = true;
        const a = Math.min(this._drag.anchor, sample);
        const b = Math.max(this._drag.anchor, sample);
        // Draw the live selection without firing onSelectionChange until release?
        // Spec keeps it simple: update continuously.
        this._previewSelection(a, b);
      }
    });

    c.addEventListener('pointerup', (e) => {
      if (!this.buffer || !this._drag) return;
      const drag = this._drag;
      this._drag = null;
      try { c.releasePointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }

      if (drag.mode === 'select') {
        const sample = this.getSampleAtClientX(e.clientX);
        if (!drag.moved) {
          // Click without drag = move the playhead, keep selection.
          this.setPlayhead(sample);
        } else {
          const a = Math.min(drag.anchor, sample);
          const b = Math.max(drag.anchor, sample);
          this.setSelection(a, b);
        }
      } else if (drag.mode === 'resize-l' || drag.mode === 'resize-r') {
        // Commit final snapped edges (preview already fired).
        if (this.selection && this.opts.onSelectionChange) {
          this.opts.onSelectionChange({ ...this.selection });
        }
      }
      this._requestDraw();
    });

    c.addEventListener('pointercancel', () => {
      this._drag = null;
    });

    c.addEventListener('pointerleave', () => {
      this.hoverSample = null;
      if (this.opts.onCursorMove) this.opts.onCursorMove(null);
      this._requestDraw();
    });

    c.addEventListener('wheel', (e) => {
      if (!this.buffer) return;
      e.preventDefault();
      const factor = Math.exp((e.deltaY > 0 ? 1 : -1) * 0.35);
      if (e.shiftKey) {
        const spp = this.view.samplesPerPixel;
        this.view.start += (e.deltaY > 0 ? 1 : -1) * this.cssWidth * 0.15 * spp;
        this._clampView();
        this._emitView();
      } else {
        this.zoomAt(e.clientX, factor);
        return; // zoomAt emits + draws
      }
      this._requestDraw();
    }, { passive: false });

    c.addEventListener('dblclick', () => {
      if (this.buffer) this.fit();
    });

    c.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (this.opts.onContextMenu) this.opts.onContextMenu(e);
    });
  }

  /**
   * Live selection preview during drag: draw without committing a full event
   * (main.js still receives onSelectionChange on pointerup).
   * @private
   */
  _previewSelection(start, end) {
    const len = this.buffer ? this.buffer.length : 0;
    const a = Math.max(0, Math.min(len, Math.round(start)));
    const b = Math.max(0, Math.min(len, Math.round(end)));
    this.selection = { start: a, end: b };
    this._requestDraw();
  }

  /**
   * Show the resize cursor near selection edges.
   * @private
   */
  _updateCursor(px) {
    if (!this.selection) {
      this.canvas.style.cursor = 'crosshair';
      return;
    }
    const spp = this.view.samplesPerPixel;
    const x1 = (this.selection.start - this.view.start) / spp;
    const x2 = (this.selection.end - this.view.start) / spp;
    this.canvas.style.cursor = (Math.abs(px - x1) <= 6 || Math.abs(px - x2) <= 6)
      ? 'ew-resize'
      : 'crosshair';
  }
}