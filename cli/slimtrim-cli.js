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

function buildAudioFilter(options) {
  const filters = [];
  if (options.trim) {
    const parts = options.trim.split(':');
    if (parts.length === 2) filters.push('atrim=start=' + parts[0] + ':end=' + parts[1]);
  }
  if (options.normalize) filters.push('loudnorm=I=-14:LRA=11:TP=-1');
  if (options.gate) filters.push('agate=threshold=' + options.gate + ':ratio=2:attack=5:release=100');
  if (options.reverse) filters.push('areverse');
  if (options.fadeIn) filters.push('afade=t=in:d=' + options.fadeIn);
  if (options.fadeOut) filters.push('afade=t=out:st=' + (options.fadeOutStart || 0) + ':d=' + options.fadeOut);
  if (options.channels === 'mono') filters.push('pan=mono|c0=0.5*c0+0.5*c1');
  if (options.channels === 'stereo') filters.push('aformat=channel_layouts=stereo');
  return filters;
}

async function exportAudio(input, output, options) {
  if (!fs.existsSync(input)) throw new Error('input file not found: ' + input);
  const ext = path.extname(output).toLowerCase();
  const format = ext === '.mp3' ? 'mp3' : 'wav';
  const args = ['-y', '-hide_banner', '-i', input];
  const filters = buildAudioFilter(options);
  if (options.cut) {
    const parts = options.cut.split(':');
    args.push('-filter_complex',
      '[0:a]atrim=start=0:end=' + parts[0] + '[before];' +
      '[0:a]atrim=start=' + parts[1] + '[after];' +
      '[before][after]concat=n=2:v=0:a=1'
    );
  } else if (filters.length) {
    args.push('-af', filters.join(','));
  }
  if (options.rate) args.push('-ar', String(options.rate));
  if (format === 'mp3') {
    args.push('-codec:a', 'libmp3lame', '-b:a', (options.bitrate || 192) + 'k');
  } else if (options.bitdepth === '24') {
    args.push('-c:a', 'pcm_s24le');
  } else if (options.bitdepth === '32') {
    args.push('-c:a', 'pcm_s32le');
  } else if (options.bitdepth === '8') {
    args.push('-c:a', 'pcm_u8');
  } else if (options.bitdepth === 'float32') {
    args.push('-c:a', 'pcm_f32le');
  } else {
    args.push('-c:a', 'pcm_s16le');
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
    '  --channels mono|stereo  --bitrate 128  --normalize  --gate -45',
    '  --reverse  --fade-in 0.1  --fade-out 0.2  --json',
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
  if (command !== 'analyze' && (!input || !values.output)) {
    throw new Error('analyze requires --input; edit/export commands require --input and --output');
  }
  if (!input) throw new Error('--input is required');

  let result;
  if (command === 'analyze') {
    result = await analyze(input);
  } else if (command === 'trim') {
    const start = values.start || '0';
    const end = values.end;
    if (!end) throw new Error('--end is required for trim');
    result = await exportAudio(input, values.output, { trim: start + ':' + end, channels: values.channels, rate: values.rate, bitdepth: values.bitdepth, bitrate: values.bitrate, normalize: values.normalize, gate: values.gate, reverse: values.reverse, fadeIn: values['fade-in'], fadeOut: values['fade-out'] });
  } else if (command === 'cut') {
    const start = values.start;
    const end = values.end;
    if (!start || !end) throw new Error('--start and --end are required for cut');
    result = await exportAudio(input, values.output, { cut: start + ':' + end, channels: values.channels, rate: values.rate, bitdepth: values.bitdepth, bitrate: values.bitrate, normalize: values.normalize, gate: values.gate, reverse: values.reverse, fadeIn: values['fade-in'], fadeOut: values['fade-out'] });
  } else if (command === 'export') {
    const preset = values.preset;
    const presetValues = preset === 'podcast'
      ? { format: 'mp3', bitrate: 128, channels: 'mono', rate: 44100, fadeIn: 0.01, fadeOut: 0.04 }
      : preset === 'music'
        ? { format: 'wav', bitdepth: '24', channels: 'keep' }
        : preset === 'video'
          ? { format: 'wav', bitdepth: '16', channels: 'stereo', rate: 48000, fadeIn: 0.005, fadeOut: 0.02 }
          : {};
    result = await exportAudio(input, values.output, {
      ...presetValues,
      channels: values.channels || presetValues.channels,
      rate: values.rate || presetValues.rate,
      bitdepth: values.bitdepth || presetValues.bitdepth,
      bitrate: values.bitrate || presetValues.bitrate,
      normalize: values.normalize,
      gate: values.gate,
      reverse: values.reverse,
      fadeIn: values['fade-in'] || presetValues.fadeIn,
      fadeOut: presetValues.fadeOut ? (presetValues.fadeOut) : values['fade-out'],
      fadeOutStart: 0,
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
