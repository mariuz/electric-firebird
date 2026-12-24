import { defineConfig } from 'vite';
import { firebirdWasm } from 'firebird-wasm/vite';

// `firebirdWasm()` serves the installed WASM engine binaries in `vite dev` /
// `vite preview`, emits them into `dist/` during `vite build`, and provides
// `virtual:firebird-wasm/worker` without any `copy-engine.mjs` script.
export default defineConfig({
  plugins: [firebirdWasm({ crossOriginIsolation: true })],
});
