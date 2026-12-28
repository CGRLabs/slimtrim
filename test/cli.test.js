import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slimtrim-test-'));
const input = path.join(tempDir, 'input.wav');
const outputDir = tempDir;

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

beforeAll(async () => {
  await run(ffmpegInstaller.path, [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-ac', '1', '-ar', '44100', input,
  ]);
  expect(fs.existsSync(input)).toBe(true);
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function cli(args) {
  const result = await run(process.execPath, ['cli/slimtrim-cli.js', ...args]);
  if (result.code !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}

async function cliRaw(args) {
  return run(process.execPath, ['cli/slimtrim-cli.js', ...args]);
}

/** Measure peak/mean volume of an audio file (optionally a slice) with FFmpeg. */
function volume(file, extraInputArgs = []) {
  const result = spawnSync(ffmpegInstaller.path, [
    '-hide_banner', ...extraInputArgs, '-i', file, '-af', 'volumedetect', '-f', 'null', '-',
  ], { encoding: 'utf8' });
  const text = result.stderr || '';
  const mean = text.match(/mean_volume:\s*(-?[\d.]+) dB/);
  const max = text.match(/max_volume:\s*(-?[\d.]+) dB/);
  return {
    meanVolume: mean ? Number(mean[1]) : null,
    maxVolume: max ? Number(max[1]) : null,
  };
}

describe('SlimTrim model runtimes', () => {
  it('loads ONNX Runtime Node and runs Silero VAD float model', async () => {
    const ort = await import('onnxruntime-node');
    const response = await fetch('https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx');
    const model = Buffer.from(await response.arrayBuffer());
    const session = await ort.InferenceSession.create(model, { executionProviders: ['cpu'] });
    const input = new ort.Tensor('float32', new Float32Array(512), [1, 512]);
    const state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
    const sr = new ort.Tensor('int64', new BigInt64Array([16000n]), []);
    const result = await session.run({ input, state, sr });
    expect(Number(result.output.data[0])).toBeGreaterThanOrEqual(0);
  });

  it('loads Transformers.js Whisper pipeline API', async () => {
    const transformers = await import('@huggingface/transformers');
    expect(typeof transformers.pipeline).toBe('function');
  });
});

describe('SlimTrim add-on sources', () => {
  it('exposes live direct Silero VAD weight URL', async () => {
    const response = await fetch('https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx');
    expect(response.status).toBe(200);
  });

  it('exposes live direct Whisper Tiny quantized weight URLs', async () => {
    const encoder = await fetch('https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/onnx/encoder_model_quantized.onnx');
    const decoder = await fetch('https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/onnx/decoder_model_merged_quantized.onnx');
    const license = await fetch('https://huggingface.co/Xenova/whisper-tiny.en/resolve/main/README.md');
    expect(encoder.status).toBe(200);
    expect(decoder.status).toBe(200);
    expect(license.status).toBe(200);
  });
});

describe('SlimTrim CLI', () => {
  it('returns successful help output', async () => {
    const result = await run(process.execPath, ['cli/slimtrim-cli.js', '--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('SlimTrim CLI');
  });

  it('analyzes a WAV file and returns JSON', async () => {
    const result = await cli(['analyze', '--input', input, '--json']);
    expect(result.input).toBe(input);
    expect(result.duration).toBeGreaterThan(1.9);
    expect(result.sampleRate).toBe(44100);
  });

  it('trims to an exact range', async () => {
    const output = path.join(outputDir, 'trimmed.wav');
    const result = await cli(['trim', '--input', input, '--start', '0.25', '--end', '1.25', '--output', output, '--json']);
    expect(result.format).toBe('wav');
    expect(fs.statSync(output).size).toBeGreaterThan(1000);
  });

  it('cuts a range and joins the remaining audio', async () => {
    const output = path.join(outputDir, 'cut.wav');
    const result = await cli(['cut', '--input', input, '--start', '0.5', '--end', '1.0', '--output', output, '--json']);
    expect(result.format).toBe('wav');
    expect(fs.statSync(output).size).toBeGreaterThan(1000);
  });

  it('exports a podcast MP3 preset', async () => {
    const output = path.join(outputDir, 'podcast.mp3');
    const result = await cli(['export', '--input', input, '--preset', 'podcast', '--output', output, '--json']);
    expect(result.format).toBe('mp3');
    expect(fs.statSync(output).size).toBeGreaterThan(1000);
  });

  it('keeps the podcast preset audible (fade-out anchored to the end)', async () => {
    const output = path.join(outputDir, 'podcast-level.mp3');
    await cli(['export', '--input', input, '--preset', 'podcast', '--output', output, '--json']);
    const full = volume(output);
    // A fade-out that starts at 0 mutes everything after 40 ms (mean ~-59 dB).
    expect(full.meanVolume).toBeGreaterThan(-35);
    expect(full.maxVolume).toBeGreaterThan(-21);
  });

  it('applies DSP filters after a cut', async () => {
    const plain = path.join(outputDir, 'cut-plain.wav');
    const faded = path.join(outputDir, 'cut-faded.wav');
    await cli(['cut', '--input', input, '--start', '0.5', '--end', '1.0', '--output', plain, '--json']);
    await cli(['cut', '--input', input, '--start', '0.5', '--end', '1.0', '--fade-out', '0.5', '--output', faded, '--json']);
    expect(volume(plain, ['-ss', '1.35']).maxVolume).toBeGreaterThan(-21);
    expect(volume(faded, ['-ss', '1.35']).maxVolume).toBeLessThan(-26);
    expect(volume(faded).maxVolume).toBeGreaterThan(-21);
  });

  it('converts channels and sample rate', async () => {
    const output = path.join(outputDir, 'stereo-48k.wav');
    const result = await cli(['trim', '--input', input, '--start', '0', '--end', '1', '--channels', 'stereo', '--rate', '48000', '--output', output, '--json']);
    expect(result.format).toBe('wav');
    const probe = spawnSync(ffmpegInstaller.path, ['-hide_banner', '-i', output, '-f', 'null', '-'], { encoding: 'utf8' });
    expect(probe.stderr).toContain('48000 Hz, stereo');
  });

  it('rejects an invalid range', async () => {
    const result = await cliRaw(['trim', '--input', input, '--start', '1.5', '--end', '1.0', '--output', path.join(outputDir, 'bad.wav'), '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).ok).toBe(false);
  });

  it('returns a machine-readable error for unknown commands', async () => {
    const result = await run(process.execPath, ['cli/slimtrim-cli.js', 'unknown']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).ok).toBe(false);
  });
});
