import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ort from 'onnxruntime-node';
import noiseReducer from '../electron/noise-reducer.js';

const { enhancePcmWithSession } = noiseReducer;
const modelUrl = 'https://raw.githubusercontent.com/Xiaobin-Rong/ul-unas/00f7c700da43d38347f30a6ccebd86fcbc798e07/ulunas_onnx/onnx_models/ulunas_stream_simple.onnx';

function createIdentitySession() {
  return {
    async run(feeds) {
      return {
        enh: feeds.mix,
        conv_cache_out: feeds.conv_cache,
        tfa_cache_out: feeds.tfa_cache,
        inter_cache_out: feeds.inter_cache,
      };
    },
  };
}

describe('Noise reduction', () => {
  it('keeps replacement audio undoable', () => {
    const context = vm.createContext({ window: {} });
    const sourcePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'js', 'audio-engine.js');
    vm.runInContext(fs.readFileSync(sourcePath, 'utf8'), context);
    const AudioEngine = vm.runInContext('AudioEngine', context);
    const engine = new AudioEngine();
    const original = {
      numberOfChannels: 1,
      length: 4,
      sampleRate: 16000,
      getChannelData: () => new Float32Array([0.1, 0.2, 0.3, 0.4]),
    };
    context.window.AudioContext = class {
      createBuffer(channelCount, length, sampleRate) {
        const channels = Array.from({ length: channelCount }, () => new Float32Array(length));
        return {
          numberOfChannels: channelCount,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: (channel) => channels[channel],
          copyToChannel: (samples, channel, offset = 0) => channels[channel].set(samples, offset),
        };
      }
    };
    engine.loadBuffer(original);
    const replacement = vm.runInContext('new Float32Array([0.7, 0.8])', context);

    expect(engine.replaceRange(1, 3, [vm.runInContext('new Float32Array([0.1])', context)])).toBe(false);
    expect(engine.canUndo).toBe(false);
    expect(engine.replaceRange(1, 3, [replacement])).toBe(true);
    expect(Array.from(engine.buffer.getChannelData(0))).toEqual(Array.from(new Float32Array([0.1, 0.7, 0.8, 0.4])));
    expect(engine.undo()).toBe(true);
    expect(Array.from(engine.buffer.getChannelData(0))).toEqual(Array.from(new Float32Array([0.1, 0.2, 0.3, 0.4])));
    expect(engine.redo()).toBe(true);
    expect(Array.from(engine.buffer.getChannelData(0))).toEqual(Array.from(new Float32Array([0.1, 0.7, 0.8, 0.4])));
  });

  it('reconstructs same-rate audio when model frames are unchanged', async () => {
    const samples = Float32Array.from({ length: 3200 }, (_, i) =>
      0.4 * Math.sin(2 * Math.PI * 440 * i / 16000)
    );
    const reconstructed = await enhancePcmWithSession(createIdentitySession(), samples, 16000);
    let maxError = 0;
    for (let i = 0; i < samples.length; i++) {
      maxError = Math.max(maxError, Math.abs(samples[i] - reconstructed[i]));
    }

    expect(reconstructed).toHaveLength(samples.length);
    expect(maxError).toBeLessThan(1e-5);
  });

  it('preserves sample count and finite output when resampling around the model rate', async () => {
    const samples = Float32Array.from({ length: 4410 }, (_, i) => Math.sin(2 * Math.PI * 440 * i / 44100));
    const enhanced = await enhancePcmWithSession(createIdentitySession(), samples, 44100);

    expect(enhanced).toHaveLength(samples.length);
    expect(Array.from(enhanced).every(Number.isFinite)).toBe(true);
  });

  it('runs the pinned UL-UNAS model and reports progress', async () => {
    const response = await fetch(modelUrl);
    if (!response.ok) throw new Error('Could not download the UL-UNAS test model: ' + response.status);
    const session = await ort.InferenceSession.create(
      Buffer.from(await response.arrayBuffer()),
      { executionProviders: ['cpu'] }
    );
    try {
      const samples = Float32Array.from({ length: 3200 }, (_, i) =>
        0.3 * Math.sin(2 * Math.PI * 220 * i / 16000) +
        0.02 * Math.sin(2 * Math.PI * 3200 * i / 16000)
      );
      let progress = 0;
      const enhanced = await enhancePcmWithSession(session, samples, 16000, (fraction) => {
        progress = fraction;
      });

      expect(enhanced).toHaveLength(samples.length);
      expect(Array.from(enhanced).every(Number.isFinite)).toBe(true);
      expect(progress).toBe(1);
    } finally {
      await session.release();
    }
  });
});
