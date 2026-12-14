# firebird-wasm-engine-st

Default **single-threaded** Firebird WebAssembly engine binary (`firebird-embedded-st.js` + `firebird-embedded-st.wasm`) for [`firebird-wasm`](https://www.npmjs.com/package/firebird-wasm).

## Usage

You normally do not need to install or import this package directly — `npm install firebird-wasm` installs it automatically via `optionalDependencies` and loads it by default.

- **Works everywhere:** Uses a standard `ArrayBuffer` heap (no `SharedArrayBuffer` and no `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` headers required).
- **Skip downloading WASM:** For Node.js native-only or CDN-loaded browser apps, run `npm install firebird-wasm --omit=optional`.
- **Multi-threaded alternative:** For preemptive statement and idle timeouts on cross-origin isolated pages or Node.js, install [`firebird-wasm-engine-mt`](https://www.npmjs.com/package/firebird-wasm-engine-mt).

See the [Engine Builds Guide](https://github.com/mariuz/electric-firebird/blob/main/docs/builds.md) for a side-by-side comparison. Licensed under **Apache-2.0**.
