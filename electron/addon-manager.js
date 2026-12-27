'use strict';

const fs = require('fs');
const path = require('path');
const { app, net, ipcMain } = require('electron');

let noiseSessionPromise = null;

const ADDON_ROOT = () => path.join(app.getPath('userData'), 'addons');

const PACKAGES = {
  vad: {
    id: 'vad',
    name: 'Smart voice activity',
    license: 'MIT',
    licenseUrl: 'https://huggingface.co/onnx-community/silero-vad/resolve/main/LICENSE',
    files: [
      {
        name: 'model.onnx',
        url: 'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx',
      },
    ],
  },
  noise: {
    id: 'noise',
    name: 'Noise reduction',
    license: 'MIT',
    licenseUrl: 'https://github.com/Xiaobin-Rong/ul-unas/blob/00f7c700da43d38347f30a6ccebd86fcbc798e07/LICENSE',
    files: [
      {
        name: 'model.onnx',
        url: 'https://raw.githubusercontent.com/Xiaobin-Rong/ul-unas/00f7c700da43d38347f30a6ccebd86fcbc798e07/ulunas_onnx/onnx_models/ulunas_stream_simple.onnx',
      },
    ],
  },
  transcription: {
    id: 'transcription',
    name: 'Speech transcription',
    license: 'Apache-2.0',
    licenseUrl: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/README.md',
    files: [
      { name: 'config.json', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/config.json' },
      { name: 'generation_config.json', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/generation_config.json' },
      { name: 'preprocessor_config.json', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/preprocessor_config.json' },
      { name: 'tokenizer.json', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/tokenizer.json' },
      { name: 'tokenizer_config.json', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/tokenizer_config.json' },
      { name: 'merges.txt', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/merges.txt' },
      { name: 'vocab.json', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/vocab.json' },
      { name: 'normalizer.json', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/normalizer.json' },
      { name: 'onnx/encoder_model_quantized.onnx', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/onnx/encoder_model_quantized.onnx' },
      { name: 'onnx/decoder_model_merged_quantized.onnx', url: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/onnx/decoder_model_merged_quantized.onnx' },
    ],
  },
};

function addonDir(id) {
  return path.join(ADDON_ROOT(), id);
}

function manifestPath(id) {
  return path.join(addonDir(id), 'manifest.json');
}

function readManifest(id) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath(id), 'utf8'));
  } catch (_) {
    return null;
  }
}

async function downloadFile(url, target, onProgress) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const response = await net.fetch(url);
  if (!response.ok) throw new Error('download failed: ' + response.status + ' ' + response.statusText);
  const buffer = await response.arrayBuffer();
  fs.writeFileSync(target, Buffer.from(buffer));
  if (onProgress) onProgress(buffer.byteLength);
}

async function installAddon(id, sender) {
  const packageInfo = PACKAGES[id];
  if (!packageInfo) throw new Error('unknown addon: ' + id);
  const dir = addonDir(id);
  fs.mkdirSync(dir, { recursive: true });
  let downloaded = 0;
  for (let i = 0; i < packageInfo.files.length; i++) {
    const file = packageInfo.files[i];
    const target = path.join(dir, file.name);
    await downloadFile(file.url, target, (bytes) => {
      downloaded += bytes;
      if (sender) sender.send('addon-progress', { id, phase: 'download', index: i + 1, total: packageInfo.files.length, bytes: downloaded });
    });
  }
  const manifest = {
    id,
    name: packageInfo.name,
    license: packageInfo.license,
    licenseUrl: packageInfo.licenseUrl,
    installedAt: new Date().toISOString(),
  };
  fs.writeFileSync(manifestPath(id), JSON.stringify(manifest, null, 2));
  return manifest;
}

function listAddons() {
  return Object.keys(PACKAGES).map((id) => {
    const manifest = readManifest(id);
    return {
      id,
      name: PACKAGES[id].name,
      license: PACKAGES[id].license,
      licenseUrl: PACKAGES[id].licenseUrl,
      status: manifest ? 'installed' : 'available',
      files: PACKAGES[id].files.map((file) => file.url),
    };
  });
}

async function runVad(pcm, sampleRate) {
  const ort = require('onnxruntime-node');
  const modelPath = path.join(addonDir('vad'), 'model.onnx');
  if (!fs.existsSync(modelPath)) throw new Error('VAD model is not installed');

  const session = await ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'] });
  const targetRate = 16000;
  const resampled = new Float32Array(Math.max(1, Math.round(pcm.length * targetRate / sampleRate)));
  for (let i = 0; i < resampled.length; i++) {
    const position = i * sampleRate / targetRate;
    const left = Math.floor(position);
    const right = Math.min(pcm.length - 1, left + 1);
    const fraction = position - left;
    resampled[i] = pcm[left] * (1 - fraction) + pcm[right] * fraction;
  }

  let state = new Float32Array(2 * 1 * 128);
  const srTensor = new ort.Tensor('int64', new BigInt64Array([BigInt(targetRate)]), []);
  const regions = [];
  let start = -1;

  for (let offset = 0; offset < resampled.length; offset += 512) {
    let frame = resampled.subarray(offset, Math.min(resampled.length, offset + 512));
    if (frame.length < 512) {
      const padded = new Float32Array(512);
      padded.set(frame);
      frame = padded;
    }
    const input = new ort.Tensor('float32', frame, [1, 512]);
    const stateTensor = new ort.Tensor('float32', state, [2, 1, 128]);
    const result = await session.run({ input, state: stateTensor, sr: srTensor });
    const probability = result.output.data[0];
    state = result.stateN.data;

    const active = probability >= 0.5;
    if (active && start < 0) start = offset;
    if (!active && start >= 0) {
      regions.push({ start: Math.round(start * sampleRate / targetRate), end: Math.round(offset * sampleRate / targetRate) });
      start = -1;
    }
  }
  if (start >= 0) regions.push({ start: Math.round(start * sampleRate / targetRate), end: pcm.length });
  return regions;
}

async function runWhisper(pcm, sampleRate, onProgress) {
  const dir = addonDir('transcription');
  if (!fs.existsSync(path.join(dir, 'onnx', 'encoder_model_quantized.onnx'))) throw new Error('Whisper model is not installed');
  const transformers = require('@huggingface/transformers');
  transformers.env.allowRemoteModels = false;
  transformers.env.allowLocalModels = true;
  const transcriber = await transformers.pipeline('automatic-speech-recognition', dir, {
    device: 'cpu',
    dtype: 'q8',
    progress_callback: onProgress || undefined,
  });
  const targetRate = 16000;
  const resampled = new Float32Array(Math.max(1, Math.round(pcm.length * targetRate / sampleRate)));
  for (let i = 0; i < resampled.length; i++) {
    const position = i * sampleRate / targetRate;
    const left = Math.floor(position);
    const right = Math.min(pcm.length - 1, left + 1);
    const fraction = position - left;
    resampled[i] = pcm[left] * (1 - fraction) + pcm[right] * fraction;
  }
  const result = await transcriber(resampled, { chunk_length_s: 30, stride_length_s: 5, return_timestamps: true });
  return { text: result.text || '', chunks: result.chunks || [] };
}

async function runNoiseReduction(channels, sampleRate, sender) {
  if (!Array.isArray(channels) || channels.length === 0 ||
      !Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error('Noise reduction requires audio channels and a valid sample rate.');
  }
  const pcmChannels = channels.map((channel) => {
    if (!(channel instanceof Float32Array) && !Array.isArray(channel)) {
      throw new Error('Noise reduction requires Float32 PCM channels.');
    }
    return Float32Array.from(channel);
  });
  const channelLength = pcmChannels[0].length;
  if (channelLength === 0 || pcmChannels.some((channel) => channel.length !== channelLength)) {
    throw new Error('Noise reduction requires non-empty channels of equal length.');
  }

  const modelPath = path.join(addonDir('noise'), 'model.onnx');
  if (!fs.existsSync(modelPath)) throw new Error('Noise reduction model is not installed.');
  if (!noiseSessionPromise) {
    const ort = require('onnxruntime-node');
    noiseSessionPromise = ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'] })
      .catch((error) => {
        noiseSessionPromise = null;
        throw error;
      });
  }
  const session = await noiseSessionPromise;
  const { enhancePcmWithSession } = require('./noise-reducer');
  const enhancedChannels = [];
  for (let channel = 0; channel < pcmChannels.length; channel++) {
    const enhanced = await enhancePcmWithSession(
      session,
      pcmChannels[channel],
      sampleRate,
      (fraction) => {
        if (sender) {
          sender.send('addon-inference-progress', {
            id: 'noise',
            progress: (channel + fraction) / pcmChannels.length,
          });
        }
      }
    );
    enhancedChannels.push(enhanced);
  }
  return enhancedChannels;
}

function setupAddonManager() {
  ipcMain.handle('addons:list', () => listAddons());
  ipcMain.handle('addons:install', async (event, id) => installAddon(id, event.sender));
  ipcMain.handle('addons:analyze', async (event, id, pcm, sampleRate) => {
    if (id === 'vad') return { regions: await runVad(Float32Array.from(pcm), Number(sampleRate)) };
    if (id === 'transcription') {
      const dir = addonDir('transcription');
      if (!fs.existsSync(path.join(dir, 'onnx', 'encoder_model_quantized.onnx'))) throw new Error('Whisper model is not installed');
      return await runWhisper(Float32Array.from(pcm), Number(sampleRate), (progress) => event.sender.send('addon-inference-progress', progress));
    }
    throw new Error('unknown inference addon: ' + id);
  });
  ipcMain.handle('addons:enhance', async (event, channels, sampleRate) =>
    runNoiseReduction(channels, Number(sampleRate), event.sender));
  ipcMain.handle('addons:remove', async (_event, id) => {
    if (!PACKAGES[id]) throw new Error('unknown addon: ' + id);
    const dir = addonDir(id);
    if (id === 'noise' && noiseSessionPromise) {
      const session = await noiseSessionPromise;
      await session.release();
      noiseSessionPromise = null;
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
        return { id, status: 'available' };
      } catch (error) {
        if (attempt === 7) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  });
}

module.exports = { setupAddonManager, listAddons };
