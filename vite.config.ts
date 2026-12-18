import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [react(), tailwindcss()],
    define: {
      // Sensitive keys removed from client-side define to prevent exposure in bundled JS.
      // Use server-side proxy for API calls requiring these keys.
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
      dedupe: ['react', 'react-dom'],
    },
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react-router-dom',
        'zustand',
        'zustand/middleware',
        'appwrite',
        'lucide-react',
        'mermaid',
        'micromark-extension-mark',
        'motion/react',
        'react-markdown',
        'react-pdf',
        'react-syntax-highlighter',
        'react-syntax-highlighter/dist/esm/styles/prism',
        'rehype-katex',
        'rehype-raw',
        'remark-breaks',
        'remark-gfm',
        'remark-math',
        'unist-util-visit',
        'unist-util-visit-parents',
      ],
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
