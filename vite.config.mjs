import fs from 'node:fs';
import path from 'node:path';
import { createLogger, defineConfig } from 'vite';

// The editor is a set of classic <script> files loaded directly from index.html
// (no build step, works from file://). Vite only bundles module scripts, so the
// hosted build must copy these files verbatim next to the generated index.html.
const CLASSIC_SCRIPTS = [
  'js/wav-encoder.js',
  'js/vendor/lamejs.iife.js',
  'js/vendor/lamejs.LICENSE.txt',
  'js/mp3-encoder.js',
  'js/audio-engine.js',
  'js/waveform.js',
  'js/media-types.js',
  'js/main.js',
];

function copyClassicScripts() {
  let outDir = '';
  return {
    name: 'slimtrim-copy-classic-scripts',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      for (const relativePath of CLASSIC_SCRIPTS) {
        const source = path.resolve(relativePath);
        const target = path.join(outDir, relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target);
      }
    },
  };
}

// Classic scripts are intentionally not bundled; hide Vite's notice about it.
const logger = createLogger();
const baseWarn = logger.warn;
logger.warn = (message, options) => {
  if (typeof message === 'string' && message.includes('can\'t be bundled without type="module"')) return;
  baseWarn(message, options);
};

export default defineConfig({
  base: '/slimtrim/',
  customLogger: logger,
  plugins: [copyClassicScripts()],
  build: {
    outDir: 'web-dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: 'index.html',
        'web-runtime': 'js/web-runtime.js',
      },
      output: {
        entryFileNames: (chunk) => chunk.name === 'web-runtime'
          ? 'js/web-runtime.js'
          : 'assets/[name]-[hash].js',
      },
    },
  },
  test: {
    // Several tests download ONNX models from Hugging Face / GitHub, so allow
    // slow links and one retry instead of failing on a transient socket error.
    testTimeout: 45000,
    hookTimeout: 45000,
    retry: 1,
  },
});
