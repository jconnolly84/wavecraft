import { defineConfig } from 'vite';

// base './' so the build works from any sub-path (GitHub Pages serves it at /wavecraft/).
export default defineConfig({
  base: './',
  build: { chunkSizeWarningLimit: 2500 },
});
