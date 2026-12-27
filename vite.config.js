import { defineConfig } from 'vite';

export default defineConfig({
  base: '/slimtrim/',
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
});
