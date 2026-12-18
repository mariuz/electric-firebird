# Installation

## Choose Your Install

```bash
npm install firebird-wasm
```

`firebird-wasm` splits its TypeScript/JS core (`~1.9 MB` packed) from the compiled WebAssembly binaries so you only download what your project uses:

| Scenario | Command | What It Installs |
|----------|---------|------------------|
| **Browser, Web Worker, or Node.js WASM (Recommended)** | `npm install firebird-wasm` | `firebird-wasm` + `firebird-wasm-engine-st` (single-threaded WASM engine via `optionalDependencies` — needs **no** `COOP`/`COEP` headers and **no** native build tools) |
| **Multi-Threaded WASM (`SharedArrayBuffer`)** | `npm install firebird-wasm firebird-wasm-engine-mt` | Adds the `-pthread` WASM engine (`{ threads: true }`) for preemptive statement & idle timeouts on cross-origin isolated pages or Node.js |
| **CDN-Loaded Browser App or Node Native Only** | `npm install firebird-wasm --omit=optional` | Core JS/TS library only (`0 MB` of `.wasm` in `node_modules`) — load WASM from jsDelivr/unpkg via `cdnArtifacts()`, or connect natively with `FirebirdLite` |
| **Pre-releases (`@next`)** | `npm install firebird-wasm@next` | Latest release candidate, when one is newer than the stable release |

---

## Native Prerequisites (Only for `FirebirdLite` on Node.js)

If you use the WASM engine (`openDatabase('memory://...')`, `FirebirdBrowser`, or `DirectTransport`), **nothing needs to be installed on your OS** — even in Node.js.

If you connect natively to a Firebird 3 / 4 / 5 server or `.fdb` file via `FirebirdLite` (`node-firebird-driver-native`), install the Firebird client library on the host:

- **Linux:** `apt install libfbclient2` (ensure `libfbclient.so` resolves to `libfbclient.so.2`)
- **macOS:** `brew install firebird` (`libfbclient.dylib`)
- **Windows:** `fbclient.dll` from the [official Firebird packages](https://firebirdsql.org/en/server-packages/)

*(For serverless native embedded `.fdb` files without a running Firebird daemon, also keep Firebird's `plugins/libEngine13.*` next to `libfbclient`.)*

---

## Building From Source

```bash
git clone --recurse-submodules https://github.com/mariuz/electric-firebird.git
cd electric-firebird
npm install
npm run build -w packages/firebird-wasm
```

### Compiling the C++ WASM Engine (Optional)

You only need to compile the C++ engine if you are editing `packages/firebird-wasm/wasm/` (~45–60 minutes on a cold cache). Otherwise, download the prebuilt artifact from the latest CI run or GitHub Release:

```bash
# Option A: Download prebuilt WASM from GitHub Actions
gh run download --name firebird-wasm --dir packages/firebird-wasm/dist/wasm
npm run build -w packages/firebird-wasm

# Option B: Compile from C++ with the pinned vendored Emscripten SDK
EMSDK_VERSION=$(cat packages/firebird-wasm/wasm/emsdk-version.txt)
(cd third_party/emsdk && ./emsdk install "$EMSDK_VERSION" && ./emsdk activate "$EMSDK_VERSION")
source third_party/emsdk/emsdk_env.sh

npm run build:wasm -w packages/firebird-wasm
npm run build -w packages/firebird-wasm
```

See [Engine Builds](./builds.md) for single-threaded vs multi-threaded build details, and [Contributing](./contributing.md) for running Vitest and Playwright test suites.
