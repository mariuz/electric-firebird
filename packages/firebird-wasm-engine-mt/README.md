# firebird-wasm-engine-mt

Optional multi-threaded (`-pthread` / `SharedArrayBuffer`) Firebird WebAssembly engine binary (`firebird-embedded.js` + `firebird-embedded.wasm`) for [`firebird-wasm`](https://www.npmjs.com/package/firebird-wasm).

Install alongside `firebird-wasm` when you want preemptive statement and idle timeouts in Node.js or in a cross-origin isolated browser Worker (`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`):

```bash
npm install firebird-wasm firebird-wasm-engine-mt
```

Then request `{ threads: true }` when opening or loading the engine (`loadFirebirdWasm({ threads: true })` / `new DirectTransport({ threads: true })`).
