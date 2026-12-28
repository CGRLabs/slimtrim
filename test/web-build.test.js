import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const outDir = path.join(root, 'web-dist');
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');

/** Resolve a local URL from the built index.html to a file in web-dist. */
function resolveBuiltAsset(reference) {
  if (/^(https?:|data:|blob:|#)/.test(reference)) return null;
  const clean = reference.split(/[?#]/)[0];
  if (clean.startsWith('/slimtrim/')) return path.join(outDir, clean.slice('/slimtrim/'.length));
  if (clean.startsWith('/')) return path.join(outDir, clean.slice(1));
  return path.join(outDir, clean);
}

describe('hosted web build', () => {
  let html = '';

  beforeAll(() => {
    const result = spawnSync(process.execPath, [viteBin, 'build'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120000,
    });
    if (result.status !== 0) {
      throw new Error('vite build failed:\n' + (result.stderr || result.stdout));
    }
    html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
  });

  it('copies every classic script referenced by index.html', () => {
    for (const script of ['js/wav-encoder.js', 'js/mp3-encoder.js', 'js/audio-engine.js', 'js/waveform.js', 'js/media-types.js', 'js/main.js', 'js/vendor/lamejs.iife.js']) {
      expect(fs.existsSync(path.join(outDir, script)), script).toBe(true);
    }
  });

  it('resolves every local asset reference in the built index.html', () => {
    const references = Array.from(html.matchAll(/(?:src|href)="([^"]+)"/g), (match) => match[1]);
    expect(references.length).toBeGreaterThan(5);
    for (const reference of references) {
      const target = resolveBuiltAsset(reference);
      if (!target) continue;
      expect(fs.existsSync(target), reference).toBe(true);
    }
  });

  it('emits the optional browser runtime and its worker chunk', () => {
    const runtime = path.join(outDir, 'js', 'web-runtime.js');
    expect(fs.existsSync(runtime)).toBe(true);
    const assets = fs.readdirSync(path.join(outDir, 'assets'));
    expect(assets.some((name) => name.startsWith('browser-ai-worker-') && name.endsWith('.js'))).toBe(true);
  });
});
