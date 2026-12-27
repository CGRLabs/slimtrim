'use strict';

self.onmessage = (event) => {
  const message = event.data || {};
  if (message.type !== 'analyze-rms') return;

  const samples = message.samples;
  const thresholdDb = Number.isFinite(message.thresholdDb) ? message.thresholdDb : -45;
  const frameSize = Math.max(64, Math.round(Number(message.sampleRate || 44100) * 0.01));
  if (!(samples instanceof Float32Array)) {
    self.postMessage({ type: 'analysis-result', regions: [], error: 'invalid PCM samples' });
    return;
  }

  const threshold = Math.pow(10, thresholdDb / 20);
  const regions = [];
  let regionStart = -1;

  for (let start = 0; start < samples.length; start += frameSize) {
    const end = Math.min(samples.length, start + frameSize);
    let sum = 0;
    for (let i = start; i < end; i++) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / Math.max(1, end - start));
    const silent = rms < threshold;

    if (silent && regionStart < 0) regionStart = start;
    if (!silent && regionStart >= 0) {
      regions.push({ start: regionStart, end: start });
      regionStart = -1;
    }
  }

  if (regionStart >= 0) regions.push({ start: regionStart, end: samples.length });
  self.postMessage({ type: 'analysis-result', regions });
};
