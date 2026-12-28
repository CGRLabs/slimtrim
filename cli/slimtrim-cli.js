#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

let ffmpeg;
try {
  ffmpeg = require('@ffmpeg-installer/ffmpeg').path;
} catch (_) {
  ffmpeg = 'ffmpeg';
}

function parseArgs(argv) {
  const values = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        values[key] = next;
        i++;
      } else {
        values[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, values };
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim() || command + ' exited with code ' + code));
    });
  });
}

async function probe(input) {
  const result = await run(ffmpeg, ['-hide_banner', '-i', input, '-f', 'null', '-']);
  return result.stderr;
}

function secondsToTime(value) {
  const seconds = Math.max(0, Number(value) || 0);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0
    ? h + ':' + String(m).padStart(2, '0') + ':' + s.toFixed(3).padStart(6, '0')
    : m + ':' + s.toFixed(3).padStart(6, '0');
}

async function analyze(input) {
  const info = await probe(input);
  const result = await run(ffmpeg, [
    '-hide_banner', '-i', input, '-map', '0:a:0', '-af',
    'astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-',
    '-f', 'null', '-',
  ]);
  const durationMatch = info.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  let duration = null;
  if (durationMatch) duration = Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3]);
  const rateMatch = info.match(/(\d+) Hz/);
  const channelsMatch = info.match(/(?:Hz,\s*)([^,]+),/);
  const rmsMatch = result.stderr.match(/RMS level dB:\s*(-?\d+(?:\.\d+)?)/);
  const peakMatch = result.stderr.match(/Peak level dB:\s*(-?\d+(?:\.\d+)?)/);
  return {
    input,
    duration,
    durationFormatted: duration === null ? null : secondsToTime(duration),
    sampleRate: rateMatch ? Number(rateMatch[1]) : null,
    channels: channelsMatch ? channelsMatch[1].trim() : null,
    rmsDb: rmsMatch ? Number(rmsMatch[1]) : null,
    peakDb: peakMatch ? Number(peakMatch[1]) : null,
  };
}

const BIT_DEPTHS = ['8', '16', '24', '32', 'float32'];

function finiteNumber(value, name, options = {}) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(name + ' must be a number (got ' + value + ')');
  if (options.min !== undefined && number < options.min) {
    throw new Error(name + ' must be >= ' + options.min + ' (got ' + value + ')');
  }
  if (options.max !== undefined && number > options.max) {
    throw new Error(name + ' must be <= ' + options.max + ' (got ' + value + ')');
  }
  return number;
}

function parseRange(value, label) {
  const parts = String(value).split(':');
  if (parts.length !== 2) throw new Error(label + ' expects start:end in seconds');
  const start = finiteNumber(parts[0], label + ' start', { min: 0 });
  const end = finiteNumber(parts[1], label + ' end', { min: 0 });
  if (end <= start) throw new Error(label + ' end must be greater than start');
  return { start, end };
}

/**
 * Build the FFmpeg audio filter chain applied after trim/cut.
 * A fade-out is anchored to the end of the audio via reverse/fade/reverse so
 * the output length never has to be probed first.
 */
function buildAudioFilters(options) {
  const filters = [];
  if (options.normalize) filters.push('loudnorm=I=-14:LRA=11:TP=-1');
  if (options.gate !== undefined && options.gate !== true) {
    const threshold = finiteNumber(options.gate, '--gate', { min: -90, max: 0 });
    filters.push('agate=threshold=' + threshold + ':ratio=2:attack=5:release=100');
  }
  if (options.reverse) filters.push('areverse');
  if (options.fadeIn !== undefined && options.fadeIn !== true) {
    const fadeIn = finiteNumber(options.fadeIn, '--fade-in', { min: 0 });
    if (fadeIn > 0) filters.push('afade=t=in:d=' + fadeIn);
  }
  if (options.fadeOut !== undefined && options.fadeOut !== true) {
    const fadeOut = finiteNumber(options.fadeOut, '--fade-out', { min: 0 });
    if (fadeOut > 0) filters.push('areverse', 'afade=t=in:d=' + fadeOut, 'areverse');
  }
  return filters;
}

/**
 * Build a single filter_complex graph: trim/cut -> DSP chain -> [out].
 */
function buildFilterGraph(options) {
  const chains = [];
  if (options.cut) {
    const range = parseRange(options.cut, 'cut');
    chains.push('[0:a]atrim=start=0:end=' + range.start + ',asetpts=PTS-STARTPTS[before]');
    chains.push('[0:a]atrim=start=' + range.end + ',asetpts=PTS-STARTPTS[after]');
    chains.push('[before][after]concat=n=2:v=0:a=1[joined]');
  } else if (options.trim) {
    const range = parseRange(options.trim, 'trim');
    chains.push('[0:a]atrim=start=' + range.start + ':end=' + range.end + ',asetpts=PTS-STARTPTS[joined]');
  } else {
    chains.push('[0:a]anull[joined]');
  }
  const filters = buildAudioFilters(options);
  if (filters.length) {
    chains.push('[joined]' + filters.join(',') + '[out]');
  } else {
    chains.push('[joined]anull[out]');
  }
  return chains.join(';');
}

function resolveFormat(output, options) {
  if (options.format === 'mp3' || options.format === 'wav') return options.format;
  if (options.format !== undefined && options.format !== true) {
    throw new Error('--format must be wav or mp3 (got ' + options.format + ')');
  }
  const ext = path.extname(output).toLowerCase();
  if (ext === '.mp3') return 'mp3';
  if (ext === '.wav') return 'wav';
  return options.defaultFormat === 'mp3' ? 'mp3' : 'wav';
}

async function exportAudio(input, output, options) {
  if (!fs.existsSync(input)) throw new Error('input file not found: ' + input);
  const format = resolveFormat(output, options);
  const args = ['-y', '-hide_banner', '-i', input];
  args.push('-filter_complex', buildFilterGraph(options), '-map', '[out]');
  if (options.rate !== undefined && options.rate !== true) {
    args.push('-ar', String(Math.round(finiteNumber(options.rate, '--rate', { min: 1000, max: 384000 }))));
  }
  if (options.channels === 'mono' || options.channels === 'stereo') {
    args.push('-ac', options.channels === 'mono' ? '1' : '2');
  } else if (options.channels !== undefined && options.channels !== 'keep' && options.channels !== true) {
    throw new Error('--channels must be mono, stereo, or keep (got ' + options.channels + ')');
  }
  if (format === 'mp3') {
    const bitrate = options.bitrate !== undefined && options.bitrate !== true
      ? Math.round(finiteNumber(options.bitrate, '--bitrate', { min: 8, max: 320 }))
      : 192;
    args.push('-codec:a', 'libmp3lame', '-b:a', bitrate + 'k', '-f', 'mp3');
  } else {
    const bitdepth = options.bitdepth !== undefined && options.bitdepth !== true ? String(options.bitdepth) : '16';
    if (!BIT_DEPTHS.includes(bitdepth)) {
      throw new Error('--bitdepth must be one of ' + BIT_DEPTHS.join(', ') + ' (got ' + options.bitdepth + ')');
    }
    const codecs = { 8: 'pcm_u8', 16: 'pcm_s16le', 24: 'pcm_s24le', 32: 'pcm_s32le', float32: 'pcm_f32le' };
    args.push('-c:a', codecs[bitdepth], '-f', 'wav');
  }
  args.push(output);
  await run(ffmpeg, args);
  const stat = fs.statSync(output);
  return { output, format, bytes: stat.size };
}

function usage() {
  return [
    'SlimTrim CLI',
    '',
    'Usage:',
    '  slimtrim analyze --input file.wav',
    '  slimtrim trim --input file.wav --start 1.25 --end 4.75 --output out.wav',
    '  slimtrim cut --input file.wav --start 1.25 --end 4.75 --output out.wav',
    '  slimtrim export --input file.wav --output out.mp3 --preset podcast',
    '',
    'Options:',
    '  --format wav|mp3  --bitdepth 16|24|32|8|float32  --rate 48000',
    '  --channels mono|stereo|keep  --bitrate 128  --normalize  --gate -45',
    '  --reverse  --fade-in 0.1  --fade-out 0.2  --json',
    '',
    'Presets: --preset podcast|music|video (export command).',
    'Output format follows --format, then the output extension, then the preset.',
  ].join('\n');
}

async function main() {
  const { positionals, values } = parseArgs(process.argv.slice(2));
  const command = positionals[0];
  if (!command || values.help) {
    process.stdout.write(usage() + '\n');
    process.exitCode = 0;
    return;
  }

  const input = values.input;
  if (typeof input !== 'string' || !input) throw new Error('--input is required');
  if (command !== 'analyze' && (typeof values.output !== 'string' || !values.output)) {
    throw new Error('analyze requires --input; edit/export commands require --input and --output');
  }
  if (command !== 'analyze' && !fs.existsSync(input)) {
    throw new Error('input file not found: ' + input);
  }

  const shared = () => ({
    format: values.format,
    channels: values.channels,
    rate: values.rate,
    bitdepth: values.bitdepth,
    bitrate: values.bitrate,
    normalize: values.normalize,
    gate: values.gate,
    reverse: values.reverse,
    fadeIn: values['fade-in'],
    fadeOut: values['fade-out'],
  });

  let result;
  if (command === 'analyze') {
    result = await analyze(input);
  } else if (command === 'trim') {
    const start = values.start === undefined ? 0 : finiteNumber(values.start, '--start', { min: 0 });
    if (values.end === undefined) throw new Error('--end is required for trim');
    const end = finiteNumber(values.end, '--end', { min: 0 });
    if (end <= start) throw new Error('--end must be greater than --start');
    result = await exportAudio(input, values.output, { ...shared(), trim: start + ':' + end });
  } else if (command === 'cut') {
    if (values.start === undefined || values.end === undefined) throw new Error('--start and --end are required for cut');
    const start = finiteNumber(values.start, '--start', { min: 0 });
    const end = finiteNumber(values.end, '--end', { min: 0 });
    if (end <= start) throw new Error('--end must be greater than --start');
    result = await exportAudio(input, values.output, { ...shared(), cut: start + ':' + end });
  } else if (command === 'export') {
    const preset = values.preset;
    const presetValues = preset === 'podcast'
      ? { defaultFormat: 'mp3', bitrate: 128, channels: 'mono', rate: 44100, fadeIn: 0.01, fadeOut: 0.04 }
      : preset === 'music'
        ? { defaultFormat: 'wav', bitdepth: '24', channels: 'keep' }
        : preset === 'video'
          ? { defaultFormat: 'wav', bitdepth: '16', channels: 'stereo', rate: 48000, fadeIn: 0.005, fadeOut: 0.02 }
          : {};
    const sharedOptions = shared();
    const pick = (key) => {
      const value = sharedOptions[key];
      return value === undefined || value === true ? presetValues[key] : value;
    };
    result = await exportAudio(input, values.output, {
      format: values.format,
      defaultFormat: presetValues.defaultFormat,
      channels: pick('channels'),
      rate: pick('rate'),
      bitdepth: pick('bitdepth'),
      bitrate: pick('bitrate'),
      normalize: sharedOptions.normalize,
      gate: sharedOptions.gate,
      reverse: sharedOptions.reverse,
      fadeIn: pick('fadeIn'),
      fadeOut: pick('fadeOut'),
    });
  } else {
    throw new Error('unknown command: ' + command);
  }

  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main().catch((error) => {
  process.stderr.write(JSON.stringify({ ok: false, error: error.message }) + '\n');
  process.exitCode = 1;
});
