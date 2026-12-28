import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'slimtrim-addons-'));
const handlers = {};
let fetchImpl = async () => { throw new Error('net.fetch was not stubbed'); };

// addon-manager.js is CommonJS and requires('electron'); inject a stub into
// Node's module cache before loading it.
const require = createRequire(import.meta.url);
const electronEntry = require.resolve('electron');
require.cache[electronEntry] = {
  id: electronEntry,
  filename: electronEntry,
  loaded: true,
  exports: {
    app: { getPath: () => tmpRoot },
    net: { fetch: (...args) => fetchImpl(...args) },
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
  },
};
const addonManager = require('../electron/addon-manager.js');

function rms(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

function tone(frequency, sampleRate, seconds) {
  const length = Math.round(sampleRate * seconds);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.sin(2 * Math.PI * frequency * i / sampleRate);
  return out;
}

describe('add-on manager', () => {
  beforeAll(() => {
    addonManager.setupAddonManager();
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('lists every model package, including the higher-accuracy transcription model', async () => {
    const list = await handlers['addons:list']();
    expect(list.map((item) => item.id)).toEqual(['vad', 'noise', 'transcription', 'transcription-base']);
    expect(list.every((item) => item.status === 'available')).toBe(true);
    const base = list.find((item) => item.id === 'transcription-base');
    expect(base.files.some((url) => url.includes('Xenova/whisper-base.en'))).toBe(true);
  });

  it('installs atomically, reports byte progress, and removes cleanly', async () => {
    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
    fetchImpl = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? '5' : null) },
      body: {
        getReader: () => {
          let index = 0;
          return {
            read: async () => (index < chunks.length
              ? { done: false, value: chunks[index++] }
              : { done: true }),
          };
        },
      },
    });

    const events = [];
    const sender = { isDestroyed: () => false, send: (channel, payload) => events.push({ channel, payload }) };
    const manifest = await handlers['addons:install']({ sender }, 'vad');
    expect(manifest.id).toBe('vad');
    expect(manifest.bytes).toBe(5);

    const dir = path.join(tmpRoot, 'addons', 'vad');
    expect(fs.existsSync(path.join(dir, 'model.onnx'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'model.onnx.part'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'model.onnx')).length).toBe(5);

    const progress = events.filter((event) => event.channel === 'addon-progress');
    expect(progress.length).toBe(2);
    expect(progress[progress.length - 1].payload).toMatchObject({ id: 'vad', phase: 'download', index: 1, total: 1, fileBytes: 5, fileTotal: 5 });

    const listed = await handlers['addons:list']();
    expect(listed.find((item) => item.id === 'vad').status).toBe('installed');

    await handlers['addons:remove']({}, 'vad');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('rejects unknown add-on ids', async () => {
    await expect(handlers['addons:install']({ sender: null }, 'nope')).rejects.toThrow('unknown addon');
    await expect(handlers['addons:remove']({}, 'nope')).rejects.toThrow('unknown addon');
  });

  it('resamples to 16 kHz with anti-alias filtering', () => {
    const rate = 48000;
    const low = addonManager.resampleTo16k(tone(1000, rate, 0.5), rate);
    const high = addonManager.resampleTo16k(tone(11000, rate, 0.5), rate);
    expect(low.length).toBe(8000);
    expect(high.length).toBe(8000);
    expect(rms(low)).toBeGreaterThan(0.6);
    // 11 kHz is above the 7.2 kHz cutoff and would alias to 5 kHz without filtering.
    expect(rms(high)).toBeLessThan(0.15);
    // 16 kHz input passes through untouched.
    const already = tone(440, 16000, 0.1);
    expect(addonManager.resampleTo16k(already, 16000)).toBe(already);
  });
});
