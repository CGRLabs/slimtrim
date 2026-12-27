'use strict';

/**
 * SlimTrim - MP3 export wrapper around the vendored lamejs encoder.
 * Classic script: exposes exactly one global, encodeMP3.
 * Depends on the global `lamejs` defined by js/vendor/lamejs.iife.js
 * (a JavaScript port of LAME, LGPL-3.0 - see js/vendor/lamejs.LICENSE.txt).
 */

const encodeMP3 = (() => {
  const FRAME = 1152;            // samples per MPEG audio frame
  const FRAMES_PER_CHUNK = 32;   // ~37 ms of audio per chunk at 44.1 kHz

  /** MP3 sample rates accepted by the encoder. */
  const SUPPORTED_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

  /** CBR bitrates offered in the UI (kbps). */
  const BITRATES = [32, 48, 56, 64, 96, 128, 160, 192, 256, 320];

  /**
   * Bitrates (kbps) that MPEG Layer III allows at a given sample rate:
   * MPEG-1 (>= 32 kHz) up to 320, MPEG-2 (16-24 kHz) up to 160,
   * MPEG-2.5 (8-12 kHz) up to 56. LAME silently clamps anything higher.
   * @param {number} sampleRate
   * @returns {number[]}
   */
  function allowedBitrates(sampleRate) {
    const cap = sampleRate >= 32000 ? 320 : sampleRate >= 16000 ? 160 : 56;
    return BITRATES.filter((kbps) => kbps <= cap);
  }

  /**
   * Convert float samples (-1..1) to signed 16-bit PCM with clipping.
   * Samples outside [-1, 1) are clamped so the encoder never sees wraparound.
   * @param {Float32Array} data
   * @returns {Int16Array}
   */
  function floatToInt16(data) {
    const out = new Int16Array(data.length);
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v !== v) { out[i] = 0; continue; } // NaN -> silence
      if (v <= -1) out[i] = -32768;
      else if (v >= 1) out[i] = 32767;
      else out[i] = Math.round(v < 0 ? v * 0x8000 : v * 0x7FFF);
    }
    return out;
  }

  /**
   * Encode an AudioBuffer as a constant-bitrate MP3 Blob.
   * Work is done in small chunks with an event-loop yield in between, so the
   * page stays responsive and onProgress can drive the export button label.
   *
   * The buffer must have 1 or 2 channels and a sample rate from SUPPORTED_RATES
   * (8000-48000 Hz) - callers resample / convert channels beforehand via
   * AudioEngine.render(). MP3 has no bit-depth concept, so 16-bit input is used
   * internally regardless of the WAV bit-depth setting.
   *
   * @param {AudioBuffer} buffer
   * @param {{ bitrate?: number, onProgress?: (fraction: number) => void }} [opts]
   * @returns {Promise<Blob>} audio/mpeg
   */
  async function encodeMP3(buffer, opts = {}) {
    if (!buffer) {
      throw new Error('encodeMP3: an AudioBuffer is required.');
    }
    if (typeof lamejs === 'undefined' || !lamejs.Mp3Encoder) {
      throw new Error('encodeMP3: the lamejs encoder is not loaded.');
    }
    const channels = buffer.numberOfChannels;
    if (channels < 1 || channels > 2) {
      throw new Error('encodeMP3: MP3 supports 1 or 2 channels (got ' + channels + ').');
    }
    const sampleRate = buffer.sampleRate;
    if (SUPPORTED_RATES.indexOf(sampleRate) === -1) {
      throw new Error('encodeMP3: unsupported sample rate ' + sampleRate + ' Hz for MP3.');
    }
    let bitrate = Math.round(Number(opts.bitrate));
    if (!Number.isFinite(bitrate) || bitrate <= 0) bitrate = 192;

    const frames = buffer.length;
    if (frames === 0) {
      throw new Error('encodeMP3: the buffer is empty.');
    }

    const left = floatToInt16(buffer.getChannelData(0));
    const right = channels === 2 ? floatToInt16(buffer.getChannelData(1)) : null;

    let encoder;
    try {
      encoder = new lamejs.Mp3Encoder(channels, sampleRate, bitrate);
    } catch (err) {
      throw new Error('encodeMP3: ' + (err && err.message ? err.message : err));
    }

    const parts = [];
    const chunkFrames = FRAME * FRAMES_PER_CHUNK;
    for (let offset = 0; offset < frames; offset += chunkFrames) {
      const chunkEnd = Math.min(frames, offset + chunkFrames);
      for (let i = offset; i < chunkEnd; i += FRAME) {
        const end = Math.min(frames, i + FRAME);
        const l = left.subarray(i, end);
        const r = right ? right.subarray(i, end) : undefined;
        const encoded = encoder.encodeBuffer(l, r);
        if (encoded.length > 0) parts.push(encoded);
      }
      if (opts.onProgress) opts.onProgress(chunkEnd / frames);
      // Yield so the browser can repaint (button progress) between chunks.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const tail = encoder.flush();
    if (tail.length > 0) parts.push(tail);
    if (parts.length === 0) {
      throw new Error('encodeMP3: the encoder produced no audio.');
    }
    return new Blob(parts, { type: 'audio/mpeg' });
  }

  encodeMP3.SUPPORTED_RATES = SUPPORTED_RATES;
  encodeMP3.BITRATES = BITRATES;
  encodeMP3.allowedBitrates = allowedBitrates;
  return encodeMP3;
})();
