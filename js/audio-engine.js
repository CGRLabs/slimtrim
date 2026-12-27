/**
 * SlimTrim - audio engine.
 * Classic script: exposes exactly one global, AudioEngine.
 * Keeps the original decoded buffer plus an op list, so undo history stays flat.
 */

class AudioEngine {
  /** Create an empty engine. */
  constructor() {
    this._ctx = null;
    this._original = null;
    this._buffer = null;
    this._name = '';
    this._ops = [];
    this._redoOps = [];
  }

  /**
   * Decode a File via AudioContext.decodeAudioData. Resets history.
   * @param {File|Blob} file
   * @returns {Promise<{ name: string, buffer: AudioBuffer }>}
   */
  async loadFile(file) {
    if (!file) {
      throw new Error('loadFile: a File is required.');
    }
    const data = await file.arrayBuffer();
    let decoded;
    try {
      decoded = await this._getContext().decodeAudioData(data);
    } catch (err) {
      const reason = err && err.message ? err.message : 'unsupported format';
      throw new Error('Could not decode "' + (file.name || 'audio') + '": ' + reason);
    }
    return this.loadBuffer(decoded, file.name || '');
  }

  /** Load an already-decoded buffer and reset history. */
  loadBuffer(buffer, name = '') {
    if (!buffer || typeof buffer.getChannelData !== 'function') {
      throw new Error('loadBuffer: a decoded AudioBuffer is required.');
    }
    this._original = buffer;
    this._buffer = buffer;
    this._name = name;
    this._ops = [];
    this._redoOps = [];
    return { name: this._name, buffer: this._buffer };
  }

  /** @returns {AudioBuffer|null} The current edited buffer, or null when empty. */
  get buffer() {
    return this._buffer;
  }

  /** @returns {string} The loaded file name, or '' when nothing is loaded. */
  get name() {
    return this._name;
  }

  /** @returns {boolean} Whether undo() would change anything. */
  get canUndo() {
    return this._ops.length > 0;
  }

  /** @returns {boolean} Whether redo() would change anything. */
  get canRedo() {
    return this._redoOps.length > 0;
  }

  /**
   * Keep only [startSample, endSample). Pushes a history op.
   * Out-of-range values are clamped; empty ranges are ignored.
   * Does not mutate the original buffer.
   * @param {number} startSample
   * @param {number} endSample
   */
  trimTo(startSample, endSample) {
    const range = this._normalizeRange(startSample, endSample);
    if (!range) return;
    this._pushOp({ type: 'trim', start: range.start, end: range.end });
  }

  /**
   * Delete [startSample, endSample) and join. Pushes a history op.
   * Out-of-range values are clamped; empty ranges (or a cut that would
   * remove everything) are ignored. Does not mutate the original buffer.
   * @param {number} startSample
   * @param {number} endSample
   */
  cut(startSample, endSample) {
    const range = this._normalizeRange(startSample, endSample);
    if (!range) return;
    if (this._buffer.length - (range.end - range.start) < 1) return;
    this._pushOp({ type: 'cut', start: range.start, end: range.end });
  }

  /** Apply a reversible DSP operation to [startSample, endSample). */
  process(startSample, endSample, effect, value = 0) {
    const range = this._normalizeRange(startSample, endSample);
    if (!range) return false;
    const supported = ['normalize', 'gain', 'fade-in', 'fade-out', 'gate', 'reverse'];
    if (supported.indexOf(effect) === -1) return false;
    this._pushOp({ type: 'process', start: range.start, end: range.end, effect, value });
    return true;
  }

  /**
   * Replace a processed range with per-channel PCM and record it for undo.
   * @param {number} startSample
   * @param {number} endSample
   * @param {Float32Array[]} channelSamples
   * @returns {boolean} Whether the replacement was accepted.
   */
  replaceRange(startSample, endSample, channelSamples) {
    const range = this._normalizeRange(startSample, endSample);
    if (!range || !Array.isArray(channelSamples) || channelSamples.length !== this._buffer.numberOfChannels) {
      return false;
    }
    const expectedLength = range.end - range.start;
    const replacements = channelSamples.map((samples) =>
      samples instanceof Float32Array && samples.length === expectedLength ? samples.slice() : null
    );
    if (replacements.some((samples) => samples === null)) return false;

    this._pushOp({
      type: 'process',
      start: range.start,
      end: range.end,
      effect: 'replace-audio',
      value: replacements,
    });
    return true;
  }

  /** Remove detected silent regions in the current buffer. */
  removeSilence(options = {}) {
    if (!this._buffer) return 0;
    const thresholdDb = Number.isFinite(options.thresholdDb) ? options.thresholdDb : -45;
    const minSilenceMs = Number.isFinite(options.minSilenceMs) ? options.minSilenceMs : 180;
    const regions = this.detectSilence(thresholdDb, minSilenceMs);
    if (regions.length === 0) return 0;

    let removeCount = 0;
    regions.forEach((region) => { removeCount += region.end - region.start; });
    this._pushOp({
      type: 'process',
      start: 0,
      end: this._buffer.length,
      effect: 'remove-silence',
      value: { thresholdDb, minSilenceMs },
    });
    return removeCount;
  }

  /** Detect contiguous regions below a loudness threshold. */
  detectSilence(thresholdDb = -45, minSilenceMs = 180) {
    if (!this._buffer) return [];
    return this._detectSilenceBuffer(this._buffer, thresholdDb, minSilenceMs);
  }

  _detectSilenceBuffer(buffer, thresholdDb = -45, minSilenceMs = 180) {
    const data = buffer.getChannelData(0);
    const frameSize = Math.max(64, Math.round(buffer.sampleRate * 0.01));
    const minFrames = Math.max(1, Math.round((minSilenceMs / 1000) * buffer.sampleRate / frameSize));
    const levels = [];

    for (let start = 0; start < data.length; start += frameSize) {
      const end = Math.min(data.length, start + frameSize);
      let sum = 0;
      for (let i = start; i < end; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / Math.max(1, end - start));
      levels.push(20 * Math.log10(rms + 1e-10) < thresholdDb);
    }

    const regions = [];
    let regionStart = -1;
    for (let i = 0; i < levels.length; i++) {
      if (levels[i] && regionStart < 0) regionStart = i;
      if ((!levels[i] || i === levels.length - 1) && regionStart >= 0) {
        const regionEnd = levels[i] && i === levels.length - 1 ? i + 1 : i;
        const frames = regionEnd - regionStart;
        if (frames >= minFrames) {
          regions.push({
            start: regionStart * frameSize,
            end: Math.min(data.length, regionEnd * frameSize),
          });
        }
        regionStart = -1;
      }
    }
    return regions;
  }

  /** @returns {boolean} true if an op was undone. */
  undo() {
    if (this._ops.length === 0) return false;
    this._redoOps.push(this._ops.pop());
    this._buffer = this._replay();
    return true;
  }

  /** Analyze peak level, RMS loudness, clipping, and detected silence. */
  analyze() {
    if (!this._buffer) return null;
    const buffer = this._buffer;
    let peak = 0;
    let sumSquares = 0;
    let samples = 0;
    let clipped = 0;

    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < data.length; i++) {
        const value = data[i];
        const absolute = Math.abs(value);
        peak = Math.max(peak, absolute);
        sumSquares += value * value;
        samples++;
        if (absolute >= 0.999) clipped++;
      }
    }

    const rms = Math.sqrt(sumSquares / Math.max(1, samples));
    const peakDb = 20 * Math.log10(peak + 1e-10);
    const rmsDb = 20 * Math.log10(rms + 1e-10);
    const silence = this._detectSilenceBuffer(buffer, -45, 180);
    let silenceSamples = 0;
    silence.forEach((region) => { silenceSamples += region.end - region.start; });

    return {
      peak,
      peakDb,
      rmsDb,
      clipped,
      clippedPercent: (clipped / Math.max(1, samples)) * 100,
      silencePercent: (silenceSamples / buffer.length) * 100,
      duration: buffer.duration,
      channels: buffer.numberOfChannels,
      sampleRate: buffer.sampleRate,
    };
  }

  /** @returns {boolean} true if an op was redone. */
  redo() {
    if (this._redoOps.length === 0) return false;
    this._ops.push(this._redoOps.pop());
    this._buffer = this._replay();
    return true;
  }

  /**
   * Nearest upward zero crossing on channel 0 within +/- maxDistance samples.
   * Returns the index of the first positive sample after a non-positive one.
   * @param {number} sampleIndex
   * @param {number} [maxDistance=2048]
   * @returns {number} The crossing index, or the clamped input if none is found.
   */
  findZeroCrossing(sampleIndex, maxDistance = 2048) {
    if (!this._buffer) return 0;
    const data = this._buffer.getChannelData(0);
    const length = data.length;
    const index = Math.max(0, Math.min(length - 1, Math.round(Number(sampleIndex) || 0)));
    const limit = Math.max(0, Math.min(length - 1, Math.floor(Number(maxDistance) || 0)));
    const isCrossing = function (i) {
      return i > 0 && i < length && data[i - 1] <= 0 && data[i] > 0;
    };
    for (let d = 0; d <= limit; d++) {
      const forward = index + d;
      if (forward < length && isCrossing(forward)) return forward;
      const backward = index - d;
      if (backward !== forward && backward > 0 && isCrossing(backward)) return backward;
    }
    return index;
  }

  /**
   * Find a nearby transition between active audio and silence.
   * Uses short RMS windows on channel 0 and no model or network dependency.
   * @param {number} sampleIndex
   * @param {'start'|'end'} edge
   * @param {number} [maxDistance=12000]
   * @param {number} [thresholdDb=-45]
   * @returns {number}
   */
  findSilenceBoundary(sampleIndex, edge = 'start', maxDistance = 12000, thresholdDb = -45) {
    if (!this._buffer) return 0;
    const data = this._buffer.getChannelData(0);
    const length = data.length;
    const index = Math.max(0, Math.min(length - 1, Math.round(Number(sampleIndex) || 0)));
    const limit = Math.max(0, Math.min(length - 1, Math.floor(Number(maxDistance) || 0)));
    const frameSize = Math.max(32, Math.round(this._buffer.sampleRate * 0.008));

    const rmsDb = (position) => {
      const start = Math.max(0, position - frameSize);
      const end = Math.min(length, position + frameSize);
      let sum = 0;
      let count = 0;
      for (let i = start; i < end; i++) {
        const value = data[i];
        sum += value * value;
        count++;
      }
      if (count === 0) return -120;
      return 20 * Math.log10(Math.sqrt(sum / count) + 1e-10);
    };

    for (let d = 0; d <= limit; d++) {
      const positions = d === 0 ? [index] : [index + d, index - d];
      for (let p = 0; p < positions.length; p++) {
        const position = positions[p];
        if (position <= frameSize || position >= length - frameSize) continue;
        const before = rmsDb(position - frameSize);
        const after = rmsDb(position + frameSize);
        const beforeActive = before > thresholdDb;
        const afterActive = after > thresholdDb;
        if (beforeActive === afterActive) continue;

        if (edge === 'end' && beforeActive && !afterActive) continue;
        if (edge === 'start' && !beforeActive && afterActive) continue;
        return position;
      }
    }
    return index;
  }

  /**
   * Render an export buffer:
   * slice to [startSample, endSample) (default whole buffer) -> fades (ms, in
   * source sample rate) -> resample (OfflineAudioContext) -> channel conversion.
   * @param {{ startSample?: number, endSample?: number, fadeInMs?: number,
   *           fadeOutMs?: number, sampleRate?: number, channels?: 'keep'|'mono'|'stereo' }} [opts]
   * @returns {Promise<AudioBuffer>}
   */
  async render(opts = {}) {
    const source = this._buffer;
    if (!source) {
      throw new Error('render: no audio loaded.');
    }

    const length = source.length;
    let start = Number(opts.startSample);
    let end = Number(opts.endSample);
    if (!Number.isFinite(start)) start = 0;
    if (!Number.isFinite(end)) end = length;
    start = Math.max(0, Math.min(length, Math.round(start)));
    end = Math.max(0, Math.min(length, Math.round(end)));
    if (end < start) {
      const swap = start;
      start = end;
      end = swap;
    }
    if (end <= start) {
      throw new Error('render: empty sample range.');
    }

    let result = this._sliceBuffer(source, start, end);

    const fadeInSamples = Math.min(result.length, this._msToSamples(opts.fadeInMs, result.sampleRate));
    const fadeOutSamples = Math.min(result.length, this._msToSamples(opts.fadeOutMs, result.sampleRate));
    this._applyFades(result, fadeInSamples, fadeOutSamples);

    const targetRate = Math.round(Number(opts.sampleRate));
    if (Number.isFinite(targetRate) && targetRate > 0 && targetRate !== result.sampleRate) {
      result = await this._resample(result, targetRate);
    }

    const channelMode = opts.channels === 'mono' || opts.channels === 'stereo' ? opts.channels : 'keep';
    return this._convertChannels(result, channelMode);
  }

  /**
   * Lazily create and reuse the AudioContext used for decoding and buffer allocation.
   * @returns {AudioContext}
   */
  _getContext() {
    if (!this._ctx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) {
        throw new Error('Web Audio API is not supported in this browser.');
      }
      this._ctx = new Ctor();
    }
    return this._ctx;
  }

  /**
   * Clamp and order a sample range against the current buffer.
   * @param {number} startSample
   * @param {number} endSample
   * @returns {{ start: number, end: number }|null} null when empty or invalid.
   */
  _normalizeRange(startSample, endSample) {
    if (!this._buffer) return null;
    const length = this._buffer.length;
    let start = Number(startSample);
    let end = Number(endSample);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    start = Math.max(0, Math.min(length, Math.round(start)));
    end = Math.max(0, Math.min(length, Math.round(end)));
    if (end < start) {
      const swap = start;
      start = end;
      end = swap;
    }
    if (end <= start) return null;
    return { start: start, end: end };
  }

  /**
   * Record an op, drop the redo stack and rebuild the derived buffer.
   * @param {{ type: 'trim'|'cut', start: number, end: number }} op
   */
  _pushOp(op) {
    this._ops.push(op);
    this._redoOps = [];
    this._buffer = this._replay();
  }

  /**
   * Rebuild the buffer by replaying applied ops on the original buffer.
   * @returns {AudioBuffer}
   */
  _replay() {
    let current = this._original;
    for (let i = 0; i < this._ops.length; i++) {
      const op = this._ops[i];
      if (op.type === 'trim') {
        current = this._sliceBuffer(current, op.start, op.end);
      } else if (op.type === 'cut') {
        current = this._cutBuffer(current, op.start, op.end);
      } else if (op.type === 'process') {
        current = this._processBuffer(current, op);
      }
    }
    return current;
  }

  _processBuffer(buffer, op) {
    const start = Math.max(0, Math.min(buffer.length, op.start));
    const end = Math.max(start, Math.min(buffer.length, op.end));
    const out = this._sliceBuffer(buffer, 0, buffer.length);

    if (op.effect === 'replace-audio') {
      if (!Array.isArray(op.value) || op.value.length !== out.numberOfChannels ||
          op.value.some((samples) => !(samples instanceof Float32Array) || samples.length !== end - start)) {
        throw new Error('replace-audio: invalid replacement samples.');
      }
      for (let ch = 0; ch < out.numberOfChannels; ch++) {
        out.getChannelData(ch).set(op.value[ch], start);
      }
      return out;
    }

    if (op.effect === 'reverse') {
      for (let ch = 0; ch < out.numberOfChannels; ch++) {
        const data = out.getChannelData(ch);
        const segment = data.slice(start, end);
        for (let i = 0; i < segment.length; i++) data[start + i] = segment[segment.length - 1 - i];
      }
      return out;
    }

    if (op.effect === 'normalize') {
      let peak = 0;
      for (let ch = 0; ch < out.numberOfChannels; ch++) {
        const data = out.getChannelData(ch);
        for (let i = start; i < end; i++) peak = Math.max(peak, Math.abs(data[i]));
      }
      if (peak > 0) {
        const target = Math.pow(10, (Number(op.value) || -1) / 20);
        const gain = target / peak;
        for (let ch = 0; ch < out.numberOfChannels; ch++) {
          const data = out.getChannelData(ch);
          for (let i = start; i < end; i++) data[i] *= gain;
        }
      }
      return out;
    }

    if (op.effect === 'gain') {
      const gain = Math.pow(10, (Number(op.value) || 0) / 20);
      for (let ch = 0; ch < out.numberOfChannels; ch++) {
        const data = out.getChannelData(ch);
        for (let i = start; i < end; i++) data[i] *= gain;
      }
      return out;
    }

    if (op.effect === 'fade-in' || op.effect === 'fade-out') {
      const length = end - start;
      for (let ch = 0; ch < out.numberOfChannels; ch++) {
        const data = out.getChannelData(ch);
        for (let i = 0; i < length; i++) {
          const progress = length <= 1 ? 1 : i / (length - 1);
          data[start + i] *= op.effect === 'fade-in' ? progress : 1 - progress;
        }
      }
      return out;
    }

    if (op.effect === 'gate') {
      const thresholdDb = Number(op.value);
      const threshold = Math.pow(10, (Number.isFinite(thresholdDb) ? thresholdDb : -45) / 20);
      for (let ch = 0; ch < out.numberOfChannels; ch++) {
        const data = out.getChannelData(ch);
        for (let i = start; i < end; i++) {
          if (Math.abs(data[i]) < threshold) data[i] = 0;
        }
      }
      return out;
    }

    if (op.effect === 'remove-silence') {
      const thresholdDb = op.value && Number.isFinite(op.value.thresholdDb) ? op.value.thresholdDb : -45;
      const minSilenceMs = op.value && Number.isFinite(op.value.minSilenceMs) ? op.value.minSilenceMs : 180;
      const regions = this._detectSilenceBuffer(out, thresholdDb, minSilenceMs);
      if (regions.length === 0) return out;

      const kept = [];
      let cursor = 0;
      regions.forEach((region) => {
        if (region.start > cursor) kept.push([cursor, region.start]);
        cursor = region.end;
      });
      if (cursor < out.length) kept.push([cursor, out.length]);

      if (kept.length === 0) return out;
      let length = 0;
      kept.forEach((range) => { length += range[1] - range[0]; });
      const result = this._getContext().createBuffer(out.numberOfChannels, length, out.sampleRate);
      let offset = 0;
      for (let ch = 0; ch < out.numberOfChannels; ch++) {
        const sourceData = out.getChannelData(ch);
        const targetData = result.getChannelData(ch);
        offset = 0;
        kept.forEach((range) => {
          targetData.set(sourceData.subarray(range[0], range[1]), offset);
          offset += range[1] - range[0];
        });
      }
      return result;
    }

    return out;
  }

  /**
   * Copy [start, end) of a buffer into a new buffer.
   * @param {AudioBuffer} buffer
   * @param {number} start
   * @param {number} end
   * @returns {AudioBuffer}
   */
  _sliceBuffer(buffer, start, end) {
    const out = this._getContext().createBuffer(buffer.numberOfChannels, end - start, buffer.sampleRate);
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      out.copyToChannel(buffer.getChannelData(ch).subarray(start, end), ch);
    }
    return out;
  }

  /**
   * Copy a buffer without [start, end), joining the two remaining parts.
   * @param {AudioBuffer} buffer
   * @param {number} start
   * @param {number} end
   * @returns {AudioBuffer}
   */
  _cutBuffer(buffer, start, end) {
    const out = this._getContext().createBuffer(
      buffer.numberOfChannels,
      buffer.length - (end - start),
      buffer.sampleRate
    );
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const data = buffer.getChannelData(ch);
      if (start > 0) out.copyToChannel(data.subarray(0, start), ch, 0);
      if (end < buffer.length) out.copyToChannel(data.subarray(end), ch, start);
    }
    return out;
  }

  /**
   * Convert milliseconds to a whole number of samples.
   * @param {number} ms
   * @param {number} sampleRate
   * @returns {number}
   */
  _msToSamples(ms, sampleRate) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0) return 0;
    return Math.round((value / 1000) * sampleRate);
  }

  /**
   * Apply linear fade-in/out ramps in place, per channel.
   * @param {AudioBuffer} buffer
   * @param {number} fadeInSamples
   * @param {number} fadeOutSamples
   */
  _applyFades(buffer, fadeInSamples, fadeOutSamples) {
    if (fadeInSamples <= 0 && fadeOutSamples <= 0) return;
    const length = buffer.length;
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < fadeInSamples; i++) {
        data[i] *= i / fadeInSamples;
      }
      for (let i = 0; i < fadeOutSamples; i++) {
        data[length - 1 - i] *= i / fadeOutSamples;
      }
    }
  }

  /**
   * Resample a buffer through an OfflineAudioContext.
   * @param {AudioBuffer} buffer
   * @param {number} targetRate
   * @returns {Promise<AudioBuffer>}
   */
  async _resample(buffer, targetRate) {
    const OfflineCtor = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineCtor) {
      throw new Error('Cannot resample: OfflineAudioContext is not supported in this browser.');
    }
    const length = Math.max(1, Math.ceil((buffer.length * targetRate) / buffer.sampleRate));
    let offline;
    try {
      offline = new OfflineCtor(buffer.numberOfChannels, length, targetRate);
    } catch (err) {
      const reason = err && err.message ? err.message : 'unsupported sample rate';
      throw new Error('Cannot resample to ' + targetRate + ' Hz: ' + reason);
    }
    const source = offline.createBufferSource();
    source.buffer = buffer;
    source.connect(offline.destination);
    source.start(0);
    try {
      return await offline.startRendering();
    } catch (err) {
      const reason = err && err.message ? err.message : 'unknown error';
      throw new Error('Resampling to ' + targetRate + ' Hz failed: ' + reason);
    }
  }

  /**
   * Convert the channel count: mono averages all channels, stereo duplicates
   * mono or keeps the first two channels.
   * @param {AudioBuffer} buffer
   * @param {'keep'|'mono'|'stereo'} mode
   * @returns {AudioBuffer}
   */
  _convertChannels(buffer, mode) {
    const target = mode === 'mono' ? 1 : mode === 'stereo' ? 2 : buffer.numberOfChannels;
    if (target === buffer.numberOfChannels) return buffer;

    const out = this._getContext().createBuffer(target, buffer.length, buffer.sampleRate);
    const length = buffer.length;
    if (target === 1) {
      const mono = out.getChannelData(0);
      for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < length; i++) {
          mono[i] += data[i];
        }
      }
      for (let i = 0; i < length; i++) {
        mono[i] /= buffer.numberOfChannels;
      }
    } else if (buffer.numberOfChannels === 1) {
      const data = buffer.getChannelData(0);
      out.getChannelData(0).set(data);
      out.getChannelData(1).set(data);
    } else {
      out.getChannelData(0).set(buffer.getChannelData(0));
      out.getChannelData(1).set(buffer.getChannelData(1));
    }
    return out;
  }
}
