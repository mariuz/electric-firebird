# firebird-wasm-engine-mt

Optional **multi-threaded** (`-pthread` / `SharedArrayBuffer`) Firebird WebAssembly engine binary (`firebird-embedded.js` + `firebird-embedded.wasm`) for [`firebird-wasm`](https://www.npmjs.com/package/firebird-wasm).

## Installation & Usage

Install alongside `firebird-wasm` when you want preemptive statement and idle timeouts in Node.js or in a cross-origin isolated browser Worker (`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`):

```bash
npm install firebird-wasm firebird-wasm-engine-mt
```

Request `{ threads: true }` when loading the engine:

```ts
import { DirectTransport, FirebirdBrowser } from 'firebird-wasm/browser';

const db = new FirebirdBrowser('memory://app', {
  transport: new DirectTransport({ threads: true }),
});
```

Most browser apps should use the default [`firebird-wasm-engine-st`](https://www.npmjs.com/package/firebird-wasm-engine-st) build instead, which needs no COOP/COEP headers. See [Engine Builds](https://github.com/mariuz/electric-firebird/blob/main/docs/builds.md) for details. Licensed under **Apache-2.0**.
