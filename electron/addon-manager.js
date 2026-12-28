'use strict';

const fs = require('fs');
const path = require('path');
const { app, net, ipcMain } = require('electron');

// Cached inference sessions/pipelines keyed by addon id, so repeated runs do
// not reload the model from disk.
const sessions = new Map();
const whisperPipelines = new Map();

const ADDON_ROOT = () => path.join(app.getPath('userData'), 'addons');

const WHISPER_FILES = (repo) => [
  { name: 'config.json', url: 'https://huggingface.co/' + repo + '/resolve/main/config.json' },
  { name: 'generation_config.json', url: 'https://huggingface.co/' + repo + '/resolve/main/generation_config.json' },
  { name: 'preprocessor_config.json', url: 'https://huggingface.co/' + repo + '/resolve/main/preprocessor_config.json' },
  { name: 'tokenizer.json', url: 'https://huggingface.co/' + repo + '/resolve/main/tokenizer.json' },
  { name: 'tokenizer_config.json', url: 'https://huggingface.co/' + repo + '/resolve/main/tokenizer_config.json' },
  { name: 'merges.txt', url: 'https://huggingface.co/' + repo + '/resolve/main/merges.txt' },
  { name: 'vocab.json', url: 'https://huggingface.co/' + repo + '/resolve/main/vocab.json' },
  { name: 'normalizer.json', url: 'https://huggingface.co/' + repo + '/resolve/main/normalizer.json' },
  { name: 'onnx/encoder_model_quantized.onnx', url: 'https://huggingface.co/' + repo + '/resolve/main/onnx/encoder_model_quantized.onnx' },
  { name: 'onnx/decoder_model_merged_quantized.onnx', url: 'https://huggingface.co/' + repo + '/resolve/main/onnx/decoder_model_merged_quantized.onnx' },
];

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
    name: 'Speech transcription (fast)',
    license: 'Apache-2.0',
    licenseUrl: 'https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/README.md',
    files: WHISPER_FILES('Xenova/whisper-tiny.en'),
  },
  'transcription-base': {
    id: 'transcription-base',
    name: 'Speech transcription (higher accuracy)',
    license: 'Apache-2.0',
    licenseUrl: 'https://huggingface.co/Xenova/whisper-base.en/resolve/main/README.md',
    files: WHISPER_FILES('Xenova/whisper-base.en'),
  },
};

const WHISPER_IDS = new Set(['transcription', 'transcription-base']);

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

function send(sender, channel, payload) {
  if (sender && !sender.isDestroyed()) sender.send(channel, payload);
}

/**
 * Download a file to a temporary .part path, report byte progress, then move
 * it into place atomically so an interrupted download never looks complete.
 */
async function downloadFile(url, target, onChunk) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const response = await net.fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error('download failed: ' + response.status + ' ' + response.statusText + ' (' + url + ')');
  const total = Number(response.headers.get('content-length')) || 0;
  const temp = target + '.part';
  const fd = fs.openSync(temp, 'w');
  let received = 0;
  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        fs.writeSync(fd, value, 0, value.byteLength);
        received += value.byteLength;
        if (onChunk) onChunk(value.byteLength, received, total);
      }
    } else {
      const buffer = Buffer.from(await response.arrayBuffer());
      fs.writeSync(fd, buffer, 0, buffer.length);
      received = buffer.length;
      if (onChunk) onChunk(buffer.length, received, total);
    }
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  fs.renameSync(temp, target);
  return received;
}

async function installAddon(id, sender) {
  const packageInfo = PACKAGES[id];
  if (!packageInfo) throw new Error('unknown addon: ' + id);
  const dir = addonDir(id);
  fs.mkdirSync(dir, { recursive: true });
  let bytes = 0;
  for (let i = 0; i < packageInfo.files.length; i++) {
    const file = packageInfo.files[i];
    const target = path.join(dir, file.name);
    await downloadFile(file.url, target, (delta, fileBytes, fileTotal) => {
      bytes += delta;
      send(sender, 'addon-progress', {
        id,
        phase: 'download',
        index: i + 1,
        total: packageInfo.files.length,
        file: file.name,
        fileBytes,
        fileTotal,
        bytes,
      });
    });
  }
  const manifest = {
    id,
    name: packageInfo.name,
    license: packageInfo.license,
    licenseUrl: packageInfo.licenseUrl,
    bytes,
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

async function getSession(id, modelPath) {
  if (!sessions.has(id)) {
    const ort = require('onnxruntime-node');
    const promise = ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'] })
      .catch((error) => {
        sessions.delete(id);
        throw error;
      });
    sessions.set(id, promise);
  }
  return sessions.get(id);
}

async function releaseSession(id) {
  const pending = sessions.get(id);
  if (!pending) return;
  sessions.delete(id);
  try {
    const session = await pending;
    if (session && typeof session.release === 'function') await session.release();
  } catch (_) {
    // Session failed to load; nothing to release.
  }
}

function getWhisperPipeline(id, dir, onProgress) {
  if (!whisperPipelines.has(id)) {
    const promise = (async () => {
      const transformers = require('@huggingface/transformers');
      transformers.env.allowRemoteModels = false;
      transformers.env.allowLocalModels = true;
      return transformers.pipeline('automatic-speech-recognition', dir, {
        device: 'cpu',
        dtype: 'q8',
        progress_callback: onProgress || undefined,
      });
    })().catch((error) => {
      whisperPipelines.delete(id);
      throw error;
    });
    whisperPipelines.set(id, promise);
  }
  return whisperPipelines.get(id);
}

async function releaseWhisperPipeline(id) {
  const pending = whisperPipelines.get(id);
  if (!pending) return;
  whisperPipelines.delete(id);
  try {
    const transcriber = await pending;
    if (transcriber && typeof transcriber.dispose === 'function') await transcriber.dispose();
  } catch (_) {
    // Pipeline failed to load; nothing to release.
  }
}

/**
 * 4th-order Butterworth low-pass (two cascaded RBJ biquads), used as an
 * anti-alias filter before decimating speech audio down to 16 kHz.
 */
function lowPass(samples, sampleRate, cutoffHz) {
  const w0 = 2 * Math.PI * cutoffHz / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const b0 = (1 - cos) / 2;
  const b1 = 1 - cos;
  const b2 = (1 - cos) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * cos;
  const a2 = 1 - alpha;
  let stage = samples;
  for (let pass = 0; pass < 2; pass++) {
    const out = new Float32Array(stage.length);
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < stage.length; i++) {
      const x = stage[i];
      const y = (b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      out[i] = y;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
    }
    stage = out;
  }
  return stage;
}

/**
 * Resample PCM to 16 kHz for the speech models, low-pass filtering first when
 * downsampling so high frequencies do not alias into the speech band.
 */
function resampleTo16k(pcm, sampleRate) {
  const targetRate = 16000;
  if (sampleRate === targetRate) return pcm;
  const source = sampleRate > targetRate ? lowPass(pcm, sampleRate, 7200) : pcm;
  const output = new Float32Array(Math.max(1, Math.round(pcm.length * targetRate / sampleRate)));
  const ratio = sampleRate / targetRate;
  for (let i = 0; i < output.length; i++) {
    const position = Math.min(source.length - 1, i * ratio);
    const left = Math.floor(position);
    const right = Math.min(source.length - 1, left + 1);
    const fraction = position - left;
    output[i] = source[left] * (1 - fraction) + source[right] * fraction;
  }
  return output;
}

/** Merge speech regions separated by less than maxGap samples. */
function mergeRegions(regions, maxGap) {
  const merged = [];
  for (const region of regions) {
    const last = merged[merged.length - 1];
    if (last && region.start - last.end <= maxGap) {
      last.end = Math.max(last.end, region.end);
    } else {
      merged.push({ start: region.start, end: region.end });
    }
  }
  return merged;
}

async function runVad(pcm, sampleRate, sender) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error('Speech analysis requires a valid sample rate.');
  }
  const modelPath = path.join(addonDir('vad'), 'model.onnx');
  if (!fs.existsSync(modelPath)) throw new Error('VAD model is not installed');
  const ort = require('onnxruntime-node');
  const session = await getSession('vad', modelPath);
  const targetRate = 16000;
  const resampled = resampleTo16k(pcm, sampleRate);
  const frameSize = 512;

  let state = new Float32Array(2 * 1 * 128);
  const srTensor = new ort.Tensor('int64', new BigInt64Array([BigInt(targetRate)]), []);
  const regions = [];
  let start = -1;

  for (let offset = 0; offset < resampled.length; offset += frameSize) {
    let frame = resampled.subarray(offset, Math.min(resampled.length, offset + frameSize));
    if (frame.length < frameSize) {
      const padded = new Float32Array(frameSize);
      padded.set(frame);
      frame = padded;
    }
    const input = new ort.Tensor('float32', frame, [1, frameSize]);
    const stateTensor = new ort.Tensor('float32', state, [2, 1, 128]);
    const result = await session.run({ input, state: stateTensor, sr: srTensor });
    const probability = result.output.data[0];
    state = result.stateN.data;

    const active = probability >= 0.5;
    if (active && start < 0) start = offset;
    if (!active && start >= 0) {
      regions.push({
        start: Math.round(start * sampleRate / targetRate),
        end: Math.round(offset * sampleRate / targetRate),
      });
      start = -1;
    }
    if (sender) {
      send(sender, 'addon-inference-progress', {
        id: 'vad',
        progress: Math.min(1, (offset + frameSize) / Math.max(1, resampled.length)),
      });
    }
  }
  if (start >= 0) regions.push({ start: Math.round(start * sampleRate / targetRate), end: pcm.length });
  return mergeRegions(regions, Math.round(sampleRate * 0.25));
}

async function runWhisper(id, pcm, sampleRate, onProgress) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error('Transcription requires a valid sample rate.');
  }
  const dir = addonDir(id);
  if (!fs.existsSync(path.join(dir, 'onnx', 'encoder_model_quantized.onnx'))) {
    throw new Error('Whisper model is not installed');
  }
  const transcriber = await getWhisperPipeline(id, dir, onProgress);
  const resampled = resampleTo16k(pcm, sampleRate);
  const result = await transcriber(resampled, { chunk_length_s: 30, stride_length_s: 5, return_timestamps: true });
  return { text: (result.text || '').trim(), chunks: result.chunks || [] };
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
  const session = await getSession('noise', modelPath);
  const { enhancePcmWithSession } = require('./noise-reducer');
  const enhancedChannels = [];
  for (let channel = 0; channel < pcmChannels.length; channel++) {
    const enhanced = await enhancePcmWithSession(
      session,
      pcmChannels[channel],
      sampleRate,
      (fraction) => {
        send(sender, 'addon-inference-progress', {
          id: 'noise',
          progress: (channel + fraction) / pcmChannels.length,
        });
      }
    );
    enhancedChannels.push(enhanced);
  }
  return enhancedChannels;
}

async function removeAddon(id) {
  if (!PACKAGES[id]) throw new Error('unknown addon: ' + id);
  await releaseSession(id);
  await releaseWhisperPipeline(id);
  const dir = addonDir(id);
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
      return { id, status: 'available' };
    } catch (error) {
      if (attempt === 7) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  return { id, status: 'available' };
}

function setupAddonManager() {
  ipcMain.handle('addons:list', () => listAddons());
  ipcMain.handle('addons:install', async (event, id) => installAddon(id, event.sender));
  ipcMain.handle('addons:analyze', async (event, id, pcm, sampleRate) => {
    const samples = Float32Array.from(pcm || []);
    const rate = Number(sampleRate);
    if (id === 'vad') return { regions: await runVad(samples, rate, event.sender) };
    if (WHISPER_IDS.has(id)) {
      return await runWhisper(id, samples, rate, (progress) => {
        send(event.sender, 'addon-inference-progress', progress);
      });
    }
    throw new Error('unknown inference addon: ' + id);
  });
  ipcMain.handle('addons:enhance', async (event, channels, sampleRate) =>
    runNoiseReduction(channels, Number(sampleRate), event.sender));
  ipcMain.handle('addons:remove', async (_event, id) => removeAddon(id));
}

module.exports = { setupAddonManager, listAddons, resampleTo16k };
