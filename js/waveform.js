'use strict';

/**
 * SlimTrim - waveform renderer.
 * Classic script: exposes exactly one global, WaveformView.
 * Pure Canvas 2D, DPR-aware, with an adaptive ruler, sample-level zoom,
 * accurate peak + RMS waveform, draggable fade handles, selection handles
 * and pan/zoom interactions.
 */
class WaveformView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{
   *   onSelectionChange?: (sel: { start: number, end: number } | null) => void,
   *   onViewChange?: (view: { start: number, samplesPerPixel: number }) => void,
   *   onCursorMove?: (samplePos: number | null) => void,
   *   onContextMenu?: (e: MouseEvent) => void,
   *   onFadeChange?: (fades: { inSamples: number, outSamples: number, active: 'in'|'out'|null, dragging: boolean }) => void,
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

    // Fade durations in samples, anchored to the start (in) and end (out).
    this.fades = { in: 0, out: 0 };
    /** @type {'in'|'out'|null} */
    this.activeFade = null;

    // Envelope pyramid per channel: levels of { bucketSize, mins, maxs, sums }
    // where sums holds the sum of squared samples for RMS detail.
    this.PYRAMID_BUCKET = 256;
    this.pyramids = [];
    this._pxMin = null;
    this._pxMax = null;
    this._pxRms = null;
    this._pxValid = null;

    // Colors (read from CSS custom properties at draw time).
    this.colors = {};

    this.dpr = 1;
    this.cssWidth = 0;
    this.cssHeight = 0;
    this.RULER_H = 22;
    this.FADE_TAB_W = 12;
    this.FADE_TAB_H = 15;

    // Interaction state
    this._drag = null; // { mode: 'select'|'resize-l'|'resize-r'|'pan'|'fade-in'|'fade-out', ... }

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
    this._drag = null;
    this._buildPyramid();
    if (this.buffer) {
      this.fades.in = Math.min(this.fades.in, this.buffer.length);
      this.fades.out = Math.min(this.fades.out, this.buffer.length - this.fades.in);
      this.view.start = 0;
      this.view.samplesPerPixel = this._maxSamplesPerPixel();
    } else {
      this.fades = { in: 0, out: 0 };
      this.activeFade = null;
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
   * Set fade durations (samples). The two fades never overlap.
   * @param {number} inSamples
   * @param {number} outSamples
   */
  setFades(inSamples, outSamples) {
    const len = this.buffer ? this.buffer.length : 0;
    const nextIn = Math.max(0, Math.min(len, Math.round(Number(inSamples) || 0)));
    const nextOut = Math.max(0, Math.min(len - nextIn, Math.round(Number(outSamples) || 0)));
    if (nextIn === this.fades.in && nextOut === this.fades.out) return;
    this.fades.in = nextIn;
    this.fades.out = nextOut;
    this._requestDraw();
  }

  /** @returns {{ inSamples: number, outSamples: number }} */
  getFades() {
    return { inSamples: this.fades.in, outSamples: this.fades.out };
  }

  /** Highlight one fade handle ('in' | 'out'), or null to clear. */
  setActiveFade(which) {
    const next = which === 'in' || which === 'out' ? which : null;
    if (next === this.activeFade) return;
    this.activeFade = next;
    this._requestDraw();
  }

  /**
   * Viewport X coordinate of a fade handle, used to anchor the fade editor
   * popover next to the handle it belongs to.
   * @param {'in'|'out'} which
   * @returns {number}
   */
  getFadeHandleClientX(which) {
    if (!this.buffer) return 0;
    const rect = this.canvas.getBoundingClientRect();
    const handleSample = which === 'in' ? this.fades.in : this.buffer.length - this.fades.out;
    return rect.left + (handleSample - this.view.start) / this.view.samplesPerPixel;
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

  _emitFade(dragging) {
    if (!this.opts.onFadeChange) return;
    this.opts.onFadeChange({
      inSamples: this.fades.in,
      outSamples: this.fades.out,
      active: this.activeFade,
      dragging,
    });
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
   * Precompute min/max/RMS pyramid levels for every channel. Level 0 scans the
   * raw samples once; each higher level aggregates the previous one.
   */
  _buildPyramid() {
    this.pyramids = [];
    if (!this.buffer) return;
    const B = this.PYRAMID_BUCKET;
    for (let ch = 0; ch < this.buffer.numberOfChannels; ch++) {
      const data = this.buffer.getChannelData(ch);
      const n = data.length;
      if (!n) continue;
      let count = Math.ceil(n / B);
      let mins = new Float32Array(count);
      let maxs = new Float32Array(count);
      let sums = new Float32Array(count);
      for (let b = 0; b < count; b++) {
        const from = b * B;
        const to = Math.min(n, from + B);
        let mn = data[from];
        let mx = data[from];
        let sum = 0;
        for (let i = from; i < to; i++) {
          const v = data[i];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
          sum += v * v;
        }
        mins[b] = mn;
        maxs[b] = mx;
        sums[b] = sum;
      }
      const levels = [{ bucketSize: B, mins, maxs, sums }];
      let bucketSize = B;
      while (count > 1) {
        const nextCount = Math.ceil(count / B);
        if (!(nextCount < count)) break;
        const nmins = new Float32Array(nextCount);
        const nmaxs = new Float32Array(nextCount);
        const nsums = new Float32Array(nextCount);
        for (let b = 0; b < nextCount; b++) {
          const from = b * B;
          const to = Math.min(count, from + B);
          let mn = mins[from];
          let mx = maxs[from];
          let sum = 0;
          for (let i = from; i < to; i++) {
            if (mins[i] < mn) mn = mins[i];
            if (maxs[i] > mx) mx = maxs[i];
            sum += sums[i];
          }
          nmins[b] = mn;
          nmaxs[b] = mx;
          nsums[b] = sum;
        }
        mins = nmins;
        maxs = nmaxs;
        sums = nsums;
        count = nextCount;
        bucketSize *= B;
        levels.push({ bucketSize, mins, maxs, sums });
      }
      this.pyramids.push(levels);
    }
  }

  /**
   * Exact min / max / RMS for one channel over [from, to). Uses the largest
   * pyramid bucket that fits inside the range and scans the leftover edges
   * directly, so peaks are never missed.
   * @private
   */
  _rangeStats(ch, from, to) {
    const levels = this.pyramids[ch];
    const data = this.buffer.getChannelData(ch);
    const count = to - from;
    if (!levels || count <= 0) return null;
    let mn = Infinity;
    let mx = -Infinity;
    let sum = 0;
    if (count <= 64) {
      for (let i = from; i < to; i++) {
        const v = data[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
        sum += v * v;
      }
      return { min: mn, max: mx, rms: Math.sqrt(sum / count) };
    }
    let level = levels[0];
    for (let i = 1; i < levels.length; i++) {
      if (levels[i].bucketSize <= count / 2) level = levels[i];
      else break;
    }
    const B = level.bucketSize;
    const firstFull = Math.ceil(from / B) * B;
    const lastFull = Math.floor(to / B) * B;
    const edgeEnd = Math.min(to, firstFull);
    for (let i = from; i < edgeEnd; i++) {
      const v = data[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      sum += v * v;
    }
    if (lastFull > firstFull) {
      const b0 = firstFull / B;
      const b1 = lastFull / B;
      for (let b = b0; b < b1; b++) {
        if (level.mins[b] < mn) mn = level.mins[b];
        if (level.maxs[b] > mx) mx = level.maxs[b];
        sum += level.sums[b];
      }
    }
    const tailStart = Math.max(edgeEnd, lastFull);
    for (let i = tailStart; i < to; i++) {
      const v = data[i];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      sum += v * v;
    }
    return { min: mn, max: mx, rms: Math.sqrt(sum / count) };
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

    // Plot background
    ctx.fillStyle = this.colors.bgPanel;
    ctx.fillRect(0, plotTop, w, plotH);

    // Ruler + vertical grid
    this._drawRuler(startSample, spp, plotH);

    // Waveform – clipped to the plot area so clipped/overshooting samples
    // (> 1.0, common in decoded MP3/AAC) never paint over the ruler band.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, plotTop, w, plotH);
    ctx.clip();
    if (spp >= 1) {
      this._drawEnvelope(startSample, spp, plotTop, plotH, midY);
    } else {
      this._drawSamples(startSample, spp, plotTop, plotH, midY);
    }
    ctx.restore();

    // Selection overlay
    const sel = this.selection;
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

    // Fade wedges + draggable handles (clipped to the plot area)
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, plotTop, w, plotH);
    ctx.clip();
    this._drawFades(startSample, spp, plotTop, plotH);
    ctx.restore();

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
   * Peak + RMS envelope, one column per pixel, computed exactly across all
   * channels. When zoomed in, the vertical scale auto-expands to the visible
   * peak so quiet detail stays readable.
   * @private
   */
  _drawEnvelope(startSample, spp, plotTop, plotH, midY) {
    const ctx = this.ctx;
    const w = Math.ceil(this.cssWidth);
    const len = this.buffer.length;
    const channels = this.buffer.numberOfChannels;

    if (!this._pxMin || this._pxMin.length < w) {
      this._pxMin = new Float32Array(w);
      this._pxMax = new Float32Array(w);
      this._pxRms = new Float32Array(w);
      this._pxValid = new Uint8Array(w);
    }
    const pxMin = this._pxMin;
    const pxMax = this._pxMax;
    const pxRms = this._pxRms;
    const pxValid = this._pxValid;

    let visiblePeak = 0;
    for (let px = 0; px < w; px++) {
      const s0 = startSample + px * spp;
      if (s0 >= len) {
        pxValid[px] = 0;
        continue;
      }
      const s1 = Math.min(len, s0 + spp);
      const from = Math.max(0, Math.floor(s0));
      const to = Math.min(len, Math.ceil(s1));
      if (to <= from) {
        pxValid[px] = 0;
        continue;
      }
      let mn = Infinity;
      let mx = -Infinity;
      let sum = 0;
      let total = 0;
      for (let ch = 0; ch < channels; ch++) {
        const stats = this._rangeStats(ch, from, to);
        if (!stats) continue;
        if (stats.min < mn) mn = stats.min;
        if (stats.max > mx) mx = stats.max;
        sum += stats.rms * stats.rms * (to - from);
        total += (to - from);
      }
      if (!Number.isFinite(mn) || !Number.isFinite(mx)) {
        pxValid[px] = 0;
        continue;
      }
      pxMin[px] = mn;
      pxMax[px] = mx;
      pxRms[px] = total ? Math.sqrt(sum / total) : 0;
      pxValid[px] = 1;
      if (mx > visiblePeak) visiblePeak = mx;
      if (-mn > visiblePeak) visiblePeak = -mn;
    }

    // Auto vertical zoom when zoomed in (capped so silence is not blown up).
    let gain = 1;
    if (spp <= 4 && visiblePeak > 0.004) gain = Math.min(8, 0.94 / visiblePeak);
    const amp = (plotH / 2) * gain;

    // Zero line + faint half-scale guides
    ctx.strokeStyle = this.colors.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(midY) + 0.5);
    ctx.lineTo(w, Math.round(midY) + 0.5);
    for (let i = 0; i < 2; i++) {
      const level = i === 0 ? 0.5 : -0.5;
      const y = Math.round(midY - level * amp) + 0.5;
      if (y > plotTop + 3 && y < plotTop + plotH - 3) {
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
      }
    }
    ctx.stroke();

    // Peak envelope (translucent)
    ctx.fillStyle = this.colors.wave;
    ctx.globalAlpha = 0.4;
    ctx.beginPath();
    for (let px = 0; px < w; px++) {
      if (!pxValid[px]) continue;
      const yTop = Math.max(plotTop, Math.min(plotTop + plotH, midY - pxMax[px] * amp));
      const yBot = Math.max(plotTop, Math.min(plotTop + plotH, midY - pxMin[px] * amp));
      ctx.rect(px, yTop, 1, Math.max(1, yBot - yTop));
    }
    ctx.fill();

    // RMS core (solid) – shows loudness/dynamics inside the peak shape
    ctx.globalAlpha = 1;
    ctx.beginPath();
    for (let px = 0; px < w; px++) {
      if (!pxValid[px]) continue;
      const r = pxRms[px] * amp;
      if (r < 0.4) continue;
      ctx.rect(px, midY - r, 1, r * 2);
    }
    ctx.fill();

    if (gain !== 1) this._drawZoomBadge(gain, plotTop, plotH, w);
  }

  /**
   * Sample-level drawing when zoomed past 1 sample/px: sample-and-hold stems,
   * a polyline, sample dots, and auto vertical zoom.
   * @private
   */
  _drawSamples(startSample, spp, plotTop, plotH, midY) {
    const ctx = this.ctx;
    const w = this.cssWidth;
    const len = this.buffer.length;
    const data = this.buffer.getChannelData(0);
    const first = Math.max(0, Math.floor(startSample));
    const last = Math.min(len, Math.ceil(startSample + w * spp));

    let peak = 0;
    for (let i = first; i < last; i++) {
      const a = Math.abs(data[i]);
      if (a > peak) peak = a;
    }
    let gain = 1;
    if (peak > 0.004) gain = Math.min(8, 0.94 / peak);
    const amp = (plotH / 2) * gain;

    // Zero line + half-scale guides
    ctx.strokeStyle = this.colors.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(midY) + 0.5);
    ctx.lineTo(w, Math.round(midY) + 0.5);
    for (let i = 0; i < 2; i++) {
      const level = i === 0 ? 0.5 : -0.5;
      const y = Math.round(midY - level * amp) + 0.5;
      if (y > plotTop + 3 && y < plotTop + plotH - 3) {
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
      }
    }
    ctx.stroke();

    // Sample-and-hold stems once there is room between samples
    ctx.strokeStyle = this.colors.wave;
    ctx.lineWidth = 1;
    if (spp <= 0.5) {
      ctx.globalAlpha = 0.28;
      ctx.beginPath();
      for (let i = first; i < last; i++) {
        const x = Math.round((i - startSample) / spp) + 0.5;
        const y = midY - data[i] * amp;
        ctx.moveTo(x, midY);
        ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    // Polyline through the samples
    ctx.globalAlpha = 1;
    ctx.beginPath();
    let started = false;
    for (let i = first; i < last; i++) {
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

    // Sample dots once there is room between samples
    if (spp <= 0.5) {
      const r = spp <= 0.08 ? 2.6 : 1.8;
      ctx.fillStyle = this.colors.wave;
      for (let i = first; i < last; i++) {
        const x = (i - startSample) / spp + 0.5;
        const y = midY - data[i] * amp;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (gain !== 1) this._drawZoomBadge(gain, plotTop, plotH, w);
  }

  /** Small badge showing the automatic vertical zoom factor when zoomed in. */
  _drawZoomBadge(gain, plotTop, plotH, w) {
    const ctx = this.ctx;
    const label = '×' + (gain < 10 ? gain.toFixed(1) : Math.round(gain)) + ' vertical zoom';
    ctx.save();
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textBaseline = 'middle';
    const tw = ctx.measureText(label).width + 12;
    const x = Math.max(6, w - tw - 8);
    const y = plotTop + plotH - 22;
    ctx.fillStyle = 'rgba(14, 16, 20, 0.72)';
    ctx.fillRect(x, y, tw, 16);
    ctx.fillStyle = this.colors.dim;
    ctx.fillText(label, x + 6, y + 8.5);
    ctx.restore();
  }

  /**
   * Fade wedges and their draggable top handles. The handle marks where the
   * fade reaches full gain (in) / starts fading (out); dragging it sets the
   * duration. With zero duration the handle still sits in the corner so a
   * fade can be pulled out.
   * @private
   */
  _drawFades(startSample, spp, plotTop, plotH) {
    const ctx = this.ctx;
    const w = this.cssWidth;
    const len = this.buffer.length;
    const bottom = plotTop + plotH;
    const tabW = this.FADE_TAB_W;
    const tabH = this.FADE_TAB_H;

    for (const which of ['in', 'out']) {
      const fade = which === 'in' ? this.fades.in : this.fades.out;
      const active = this.activeFade === which;
      const rect = this._fadeHandleRect(which);
      if (!rect) continue;
      const { hx, x, y } = rect;
      const edgeX = which === 'in' ? (0 - startSample) / spp : (len - startSample) / spp;
      if ((hx < -60 && edgeX < -60) || (hx > w + 60 && edgeX > w + 60)) continue;

      if (fade > 0) {
        // Gain wedge: the audible area under the linear ramp.
        ctx.save();
        ctx.beginPath();
        if (which === 'in') {
          ctx.moveTo(edgeX, bottom);
          ctx.lineTo(hx, plotTop);
          ctx.lineTo(hx, bottom);
        } else {
          ctx.moveTo(hx, plotTop);
          ctx.lineTo(edgeX, bottom);
          ctx.lineTo(hx, bottom);
        }
        ctx.closePath();
        ctx.fillStyle = active ? 'rgba(232, 163, 61, 0.30)' : 'rgba(232, 163, 61, 0.15)';
        ctx.fill();
        ctx.strokeStyle = this.colors.selectionEdge;
        ctx.lineWidth = active ? 2 : 1.5;
        ctx.beginPath();
        if (which === 'in') {
          ctx.moveTo(edgeX, bottom);
          ctx.lineTo(hx, plotTop);
        } else {
          ctx.moveTo(hx, plotTop);
          ctx.lineTo(edgeX, bottom);
        }
        ctx.stroke();
        ctx.restore();
      }

      // Handle tab attached to the top of the plot area.
      ctx.save();
      ctx.globalAlpha = active ? 1 : (fade > 0 ? 0.92 : 0.62);
      ctx.fillStyle = this.colors.selectionEdge;
      const r = 4;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + tabW, y);
      ctx.lineTo(x + tabW, y + tabH - r);
      ctx.quadraticCurveTo(x + tabW, y + tabH, x + tabW - r, y + tabH);
      ctx.lineTo(x + r, y + tabH);
      ctx.quadraticCurveTo(x, y + tabH, x, y + tabH - r);
      ctx.closePath();
      ctx.fill();
      if (active) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      // Grip lines
      ctx.strokeStyle = 'rgba(12, 14, 18, 0.75)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x + tabW / 2 - 2, y + 4);
      ctx.lineTo(x + tabW / 2 - 2, y + tabH - 4);
      ctx.moveTo(x + tabW / 2 + 2, y + 4);
      ctx.lineTo(x + tabW / 2 + 2, y + tabH - 4);
      ctx.stroke();
      ctx.restore();
    }
  }

  /** Screen rect of a fade handle tab (CSS px, canvas-relative). */
  _fadeHandleRect(which) {
    if (!this.buffer) return null;
    const len = this.buffer.length;
    const fade = which === 'in' ? this.fades.in : this.fades.out;
    const handleSample = which === 'in' ? fade : len - fade;
    const hx = (handleSample - this.view.start) / this.view.samplesPerPixel;
    const tabW = this.FADE_TAB_W;
    const tabH = this.FADE_TAB_H;
    const x = Math.max(0, Math.min(Math.max(0, this.cssWidth - tabW), Math.round(hx) - tabW / 2));
    return { x, y: this.RULER_H, w: tabW, h: tabH, hx };
  }

  /** Which fade handle (if any) is under the given canvas-relative point. */
  _fadeHit(px, py) {
    if (!this.buffer) return null;
    const plotTop = this.RULER_H;
    if (py < plotTop - 5 || py > plotTop + this.FADE_TAB_H + 7) return null;
    for (const which of ['in', 'out']) {
      const rect = this._fadeHandleRect(which);
      if (!rect) continue;
      if (rect.hx < -6 || rect.hx > this.cssWidth + 6) continue;
      if (px >= rect.x - 5 && px <= rect.x + rect.w + 5) return which;
    }
    return null;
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

      // Fade handles take priority over selection edges.
      const fadeHit = this._fadeHit(px, py);
      if (fadeHit) {
        this.activeFade = fadeHit;
        this._drag = { mode: fadeHit === 'in' ? 'fade-in' : 'fade-out' };
        this._emitFade(true);
        this._requestDraw();
        return;
      }

      // Clicking anywhere else closes the active fade editor.
      if (this.activeFade) {
        this.activeFade = null;
        this._emitFade(false);
      }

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
      const py = e.clientY - rect.top;
      const sample = this.getSampleAtClientX(e.clientX);

      // Hover cursor (also when idle)
      this.hoverSample = sample;
      if (this.opts.onCursorMove) this.opts.onCursorMove(sample);
      this._requestDraw();

      if (!this._drag) {
        // Update cursor style for fade / edge-resize affordances.
        if (this._fadeHit(px, py)) {
          this.canvas.style.cursor = 'ew-resize';
        } else {
          this._updateCursor(px);
        }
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
      if (this._drag.mode === 'fade-in' || this._drag.mode === 'fade-out') {
        const len = this.buffer.length;
        if (this._drag.mode === 'fade-in') {
          this.fades.in = Math.max(0, Math.min(len - this.fades.out, Math.round(sample)));
          this.activeFade = 'in';
        } else {
          this.fades.out = Math.max(0, Math.min(len - this.fades.in, Math.round(len - sample)));
          this.activeFade = 'out';
        }
        this._emitFade(true);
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
        // Spec keeps it simple: update continuously while dragging.
        this._previewSelection(a, b);
      }
    });

    c.addEventListener('pointerup', (e) => {
      if (!this.buffer || !this._drag) return;
      const drag = this._drag;
      this._drag = null;
      try { c.releasePointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }

      if (drag.mode === 'fade-in' || drag.mode === 'fade-out') {
        this._emitFade(false);
        this._requestDraw();
        return;
      }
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
      if (this._drag && (this._drag.mode === 'fade-in' || this._drag.mode === 'fade-out')) {
        this._emitFade(false);
      }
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
