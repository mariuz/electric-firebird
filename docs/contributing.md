# Contributing

Thank you for your interest in contributing to electric-firebird!

---

## Development setup

### 1. Clone and install

```bash
git clone --recurse-submodules https://github.com/mariuz/electric-firebird.git
cd electric-firebird
npm install
```

### 2. Start a Firebird server

The unit tests and e2e tests require a running Firebird instance.  The easiest
way is Docker:

```bash
docker run -d \
  --name firebird \
  -e ISC_PASSWORD=masterkey \
  -p 3050:3050 \
  firebirdsql/firebird:latest
```

### 3. Build

```bash
npm run build -w packages/firebird-wasm
```

### 4. Run tests

```bash
# Unit & WASM integration tests (Vitest)
FIREBIRD_PASSWORD=masterkey npm test -w packages/firebird-wasm

# End-to-end tests
cd e2e
FIREBIRD_PASSWORD=masterkey npx playwright test
```

**A test that needs the WASM engine uses the shared engine harness.** CI's unit-test job
(Build & Unit Tests) builds no engine, so any test that opens `FirebirdBrowser`, `openDatabase()`,
or `DirectTransport` uses `itWithEngine` / `describeWithEngine` from
`src/__tests__/helpers/engine.ts`:

```ts
import { describeWithEngine, itWithEngine } from './helpers/engine';

itWithEngine('does something with the engine', async () => { … });

// Or for an entire suite (use `.mt` when testing the threaded build specifically):
describeWithEngine('my engine feature', () => { … });
```

- When no engine is built (as in `CI` → *Build & Unit Tests*), `itWithEngine` and `describeWithEngine` skip cleanly.
- When `FB_REQUIRE_ENGINE=1` is set (as in `Build WASM` and `Build Firebird 5.0 LTS WASM`), a missing engine fails immediately so engine suites can never pass by silently skipping.
- `src/__tests__/engine-harness-guard.test.ts` checks every `mNN-*.test.ts` file automatically and fails CI if a new milestone suite omits `./helpers/engine` or hand-rolls a path check.

Tests that need no engine (codecs, parsers, pure functions) stay plain `it` and run everywhere.

### 5. Run the decode benchmark

```bash
npm run bench                             # print the table
npm run bench -- bench-results/decode.json  # …and record it
```

Measures the built package, so run the build first. It needs no database: the
result sets are synthetic, and what it times is the decode path between the
engine's JSON/binary buffers and the rows a caller gets.

CI runs this and **fails on a regression**. The checks are ratios against the
`Object.fromEntries` construction that decoding used to do, not wall-clock
limits — see `docs/plans/typed-results.md` for what each scenario can and
cannot detect. If one trips, the cause is in `src/browser/engine-transport.ts`,
and the message says which of the two failure modes it looks like.

Times on your machine will not match the ones in the plan, and are not
supposed to. Only the ratios are comparable across machines.

---

## Project structure

```
electric-firebird/
├── docs/                        ← documentation (Markdown)
├── e2e/                         ← Playwright end-to-end tests
├── packages/
│   └── firebird-wasm/
│       ├── bench/                ← decode benchmark + regression guard
│       ├── src/
│       │   ├── __tests__/       ← Vitest unit & WASM integration tests
│       │   ├── browser/         ← Browser/WASM entry point (FirebirdBrowser, VFS, transport)
│       │   ├── drizzle/         ← Drizzle-style query builder & schema codegen
│       │   ├── electric/        ← ElectricSQL client shape sync & write queue
│       │   ├── electric-server/ ← Firebird-backed Electric shape server
│       │   ├── frameworks/      ← Shared reactive query-store core
│       │   ├── fts/             ← Okapi BM25 full-text search, stemming UDRs & RRF hybrid search
│       │   ├── kysely/          ← Kysely dialect & TypeScript schema codegen
│       │   ├── react/           ← React hooks & provider
│       │   ├── repl/            ← <firebird-repl> Web Component + 5-tab Inspector
│       │   ├── replication/     ← Logical/journal & native FBCHANGELOG replication
│       │   ├── rxdb/            ← RxDB storage adapter
│       │   ├── solid/           ← SolidJS hooks & context
│       │   ├── svelte/          ← Svelte 5 context & reactive stores
│       │   ├── tanstack/        ← TanStack Query & TanStack DB adapters
│       │   ├── vector/          ← Vector embeddings codec, HNSW ANN index, UDRs & search
│       │   ├── vue/             ← Vue 3 composables & provider
│       │   ├── firebird.ts      ← Node.js backend (FirebirdLite)
│       │   ├── index.ts         ← Node.js entry point
│       │   ├── types.ts         ← Shared types
│       │   └── wasm-loader.ts   ← WASM loader & ICU locale data loader
│       └── wasm/                ← WASM build artefacts
│           ├── build.sh
│           ├── CMakeLists.txt
│           ├── fb_wasm_api.cpp
│           └── fb_wasm_stubs.cpp
└── package.json
```

---

## Coding guidelines

- **TypeScript** — all source files are TypeScript with strict mode enabled.
- **Async/await** — prefer async/await over raw Promises for readability.
- **JSDoc comments** — public API members should have JSDoc comments
  explaining their purpose and usage, with `@example` blocks where helpful.
- **No default exports** — use named exports for all public symbols.
- **Error handling** — always roll back transactions on error; never swallow
  exceptions silently.

---

## Adding features

### Adding a new public API method

1. Add the method to the appropriate class in `src/firebird.ts` (Node.js) or
   `src/browser/firebird-browser.ts` (browser).
2. Export any new types from `src/types.ts`.
3. Re-export from the appropriate entry point (`src/index.ts` or
   `src/browser/index.ts`).
4. Write unit tests in `src/__tests__/`.
5. Update [docs/api.md](./api.md).

### Extending the WASM C API

1. Add the new `extern "C"` function to `wasm/fb_wasm_api.cpp`.
2. Add the function signature to the `EXPORTED_FUNCTIONS` list in
   `wasm/CMakeLists.txt`.
3. Add the corresponding TypeScript declaration to the `FirebirdWasmModule`
   interface in `src/wasm-loader.ts`.
4. Update [docs/api.md](./api.md).

### When the link needs a symbol

Prefer compiling the Firebird source that defines it to stubbing it in
`wasm/fb_wasm_stubs.cpp`: a stub that is wrong does not fail, it makes a
feature quietly do nothing (`EXECUTE STATEMENT` did, until 0.9.0).  A stub
belongs there only when it is accurate in a browser engine, and its comment
says why; when that reason changes, the stub is a bug.  Match signatures to
the headers of the Firebird revision the submodule is on — currently
**`master`, 6.0.0** (with `v5.0-release` also supported via `FB_TARGET_VERSION=5`).

---

## Running the linter

```bash
npm run lint -w packages/firebird-wasm
```

The rules are `eslint:recommended` and `@typescript-eslint/recommended` (`packages/firebird-wasm/.eslintrc.cjs`); an
unused parameter that an interface requires is named with a leading underscore. CI runs the linter on every pull request.

---

## Submitting a pull request

1. Fork the repository and create a feature branch.
2. Make your changes and add tests.
3. Run the linter and tests locally.
4. Open a pull request against the `main` branch with a clear description of
   what the change does and why.

---

## Reporting issues

Please open a GitHub issue with:
- A minimal reproducible example
- The Firebird version in use (`SELECT rdb$get_context('SYSTEM', 'ENGINE_VERSION') FROM rdb$database`)
- Your OS and Node.js version (`node --version`)
- The full error message / stack trace
