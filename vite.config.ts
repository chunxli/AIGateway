import { defineConfig } from 'vite';

export default defineConfig({
  root: 'portal',
  base: '/portal/',
  build: {
    outDir: '../portal-dist',
    emptyOutDir: true,
    rollupOptions: {
      output: { entryFileNames: 'app.js', assetFileNames: 'app.[ext]', inlineDynamicImports: true },
    },
  },
});
