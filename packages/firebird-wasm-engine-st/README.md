# firebird-wasm-engine-st

Default single-threaded Firebird WebAssembly engine binary (`firebird-embedded-st.js` + `firebird-embedded-st.wasm`) for [`firebird-wasm`](https://www.npmjs.com/package/firebird-wasm).

Installed automatically via `firebird-wasm`'s `optionalDependencies`. Needs no `SharedArrayBuffer` and no `COOP`/`COEP` cross-origin isolation headers.

- For Node.js native-driver-only or CDN-only installs without any bundled `.wasm`, install with `npm install firebird-wasm --omit=optional`.
- For the multi-threaded `SharedArrayBuffer` / `-pthread` engine build (preemptive statement & idle timeouts on cross-origin isolated pages), also install [`firebird-wasm-engine-mt`](https://www.npmjs.com/package/firebird-wasm-engine-mt).
