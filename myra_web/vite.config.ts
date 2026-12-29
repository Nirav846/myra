import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  return {
    root: import.meta.dirname,
    envDir: path.resolve(import.meta.dirname, '..'),
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
        'buffer/': 'buffer',
        'stream': 'stream-browserify',
        'assert': 'assert',
      },
    },
    build: {
      target: ['es2022'],
      rollupOptions: {
        input: path.resolve(import.meta.dirname, 'index.html'),
      },
    },
    optimizeDeps: {
      rolldownOptions: {
        transform: {
          target: 'esnext',
        },
      },
    },
    define: {
      'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY),
      global: 'globalThis',
      Buffer: ['buffer', 'Buffer'],
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      proxy: {
        '/api': 'http://localhost:8000',
      },
    },
  };
});
