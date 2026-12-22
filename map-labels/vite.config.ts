import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  resolve: {
    // The @annotorious packages are file: links, so their imports resolve
    // against their own node_modules. Without this, the build bundles a
    // second OpenSeadragon, and the annotator hooks into the wrong one.
    dedupe: ['openseadragon']
  },
  server: {
    open: true
  }
});
