'use strict';

const ort = require('onnxruntime-node');

const MODEL_SAMPLE_RATE = 16000;
const FFT_SIZE = 512;
const HOP_SIZE = 256;
const BIN_COUNT = FFT_SIZE / 2 + 1;
const WINDOW = new Float64Array(FFT_SIZE);
const ROOTS_REAL = new Float64Array(FFT_SIZE / 2);
const ROOTS_IMAG = new Float64Array(FFT_SIZE / 2);
const BIT_REVERSED = new Uint16Array(FFT_SIZE);

for (let i = 0; i < FFT_SIZE; i++) {
  WINDOW[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / FFT_SIZE);
  let value = i;
  let reversed = 0;
  for (let bit = 0; bit < 9; bit++) {
    reversed = (reversed << 1) | (value & 1);
    value >>>= 1;
  }
  BIT_REVERSED[i] = reversed;
}
for (let i = 0; i < FFT_SIZE / 2; i++) {
  const angle = 2 * Math.PI * i / FFT_SIZE;
  ROOTS_REAL[i] = Math.cos(angle);
  ROOTS_IMAG[i] = Math.sin(angle);
}

function fft(real, imag, inverse = false) {
  for (let i = 0; i < FFT_SIZE; i++) {
    const reversed = BIT_REVERSED[i];
    if (reversed > i) {
      [real[i], real[reversed]] = [real[reversed], real[i]];
      [imag[i], imag[reversed]] = [imag[reversed], imag[i]];
    }
  }

  for (let size = 2; size <= FFT_SIZE; size *= 2) {
    const half = size / 2;
    const rootStep = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let i = 0; i < half; i++) {
        const even = start + i;
        const odd = even + half;
        const root = i * rootStep;
        const rootImag = inverse ? ROOTS_IMAG[root] : -ROOTS_IMAG[root];
        const oddReal = real[odd] * ROOTS_REAL[root] - imag[odd] * rootImag;
        const oddImag = real[odd] * rootImag + imag[odd] * ROOTS_REAL[root];
        const evenReal = real[even];
        const evenImag = imag[even];
        real[even] = evenReal + oddReal;
        imag[even] = evenImag + oddImag;
        real[odd] = evenReal - oddReal;
        imag[odd] = evenImag - oddImag;
      }
    }
  }

  if (inverse) {
    for (let i = 0; i < FFT_SIZE; i++) {
      real[i] /= FFT_SIZE;
      imag[i] /= FFT_SIZE;
    }
  }
}

function reflectedIndex(index, length) {
  if (length <= 1) return 0;
  const period = 2 * (length - 1);
  const wrapped = ((index % period) + period) % period;
  return wrapped < length ? wrapped : period - wrapped;
}

function resampleLinear(samples, sourceRate, targetRate, outputLength) {
  if (sourceRate === targetRate && outputLength === samples.length) return samples;
  const output = new Float32Array(outputLength);
  for (let i = 0; i < output.length; i++) {
    const position = Math.min(samples.length - 1, i * sourceRate / targetRate);
    const left = Math.floor(position);
    const right = Math.min(samples.length - 1, left + 1);
    const fraction = position - left;
    output[i] = samples[left] * (1 - fraction) + samples[right] * fraction;
  }
  return output;
}

function spectrumForFrame(samples, frameIndex) {
  const real = new Float64Array(FFT_SIZE);
  const imag = new Float64Array(FFT_SIZE);
  const frameStart = frameIndex * HOP_SIZE - FFT_SIZE / 2;
  for (let i = 0; i < FFT_SIZE; i++) {
    real[i] = samples[reflectedIndex(frameStart + i, samples.length)] * WINDOW[i];
  }
  fft(real, imag);

  const spectrum = new Float32Array(BIN_COUNT * 2);
  for (let i = 0; i < BIN_COUNT; i++) {
    spectrum[i * 2] = real[i];
    spectrum[i * 2 + 1] = imag[i];
  }
  return spectrum;
}

function addSpectrumFrame(spectrum, frameIndex, output, weight) {
  const real = new Float64Array(FFT_SIZE);
  const imag = new Float64Array(FFT_SIZE);
  for (let i = 0; i < BIN_COUNT; i++) {
    real[i] = spectrum[i * 2];
    imag[i] = spectrum[i * 2 + 1];
  }
  for (let i = 1; i < FFT_SIZE / 2; i++) {
    real[FFT_SIZE - i] = real[i];
    imag[FFT_SIZE - i] = -imag[i];
  }
  imag[0] = 0;
  imag[FFT_SIZE / 2] = 0;
  fft(real, imag, true);

  const frameStart = frameIndex * HOP_SIZE;
  for (let i = 0; i < FFT_SIZE; i++) {
    const index = frameStart + i;
    output[index] += real[i] * WINDOW[i];
    weight[index] += WINDOW[i] * WINDOW[i];
  }
}

/**
 * Run UL-UNAS streaming speech enhancement on mono PCM.
 * @param {{ run: (feeds: object) => Promise<object> }} session
 * @param {Float32Array} pcm
 * @param {number} sampleRate
 * @param {(fraction: number) => void} [onProgress]
 * @returns {Promise<Float32Array>}
 */
async function enhancePcmWithSession(session, pcm, sampleRate, onProgress = () => {}) {
  if (!session || typeof session.run !== 'function') {
    throw new Error('Noise reduction requires an ONNX session.');
  }
  if (!(pcm instanceof Float32Array) || pcm.length === 0) {
    throw new Error('Noise reduction requires non-empty Float32 PCM samples.');
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error('Noise reduction requires a valid sample rate.');
  }

  const targetLength = Math.max(1, Math.round(pcm.length * MODEL_SAMPLE_RATE / sampleRate));
  const input = resampleLinear(pcm, sampleRate, MODEL_SAMPLE_RATE, targetLength);
  const frameCount = Math.floor(input.length / HOP_SIZE) + 1;
  const paddedLength = (frameCount - 1) * HOP_SIZE + FFT_SIZE;
  const output = new Float32Array(paddedLength);
  const weight = new Float32Array(paddedLength);
  let convCache = new Float32Array(5358);
  let tfaCache = new Float32Array(402);
  let interCache = new Float32Array(1056);

  for (let frame = 0; frame < frameCount; frame++) {
    const result = await session.run({
      mix: new ort.Tensor('float32', spectrumForFrame(input, frame), [1, BIN_COUNT, 1, 2]),
      conv_cache: new ort.Tensor('float32', convCache, [1, 5358]),
      tfa_cache: new ort.Tensor('float32', tfaCache, [1, 402]),
      inter_cache: new ort.Tensor('float32', interCache, [1, 1056]),
    });

    const enhanced = result.enh && result.enh.data;
    if (!enhanced || enhanced.length !== BIN_COUNT * 2) {
      throw new Error('Noise reduction model returned an invalid audio frame.');
    }
    for (let i = 0; i < enhanced.length; i++) {
      if (!Number.isFinite(enhanced[i])) {
        throw new Error('Noise reduction model returned non-finite audio samples.');
      }
    }
    if (!result.conv_cache_out || !result.tfa_cache_out || !result.inter_cache_out) {
      throw new Error('Noise reduction model returned invalid streaming state.');
    }

    addSpectrumFrame(enhanced, frame, output, weight);
    convCache = result.conv_cache_out.data;
    tfaCache = result.tfa_cache_out.data;
    interCache = result.inter_cache_out.data;
    onProgress((frame + 1) / frameCount);
  }

  const centered = new Float32Array(input.length);
  for (let i = 0; i < centered.length; i++) {
    const sumIndex = i + FFT_SIZE / 2;
    if (weight[sumIndex] > 0) centered[i] = output[sumIndex] / weight[sumIndex];
  }
  return resampleLinear(centered, MODEL_SAMPLE_RATE, sampleRate, pcm.length);
}

module.exports = { enhancePcmWithSession };
