# Publishing to npm

The packages are [`firebird-wasm`](https://www.npmjs.com/package/firebird-wasm) (`packages/firebird-wasm`, slim TypeScript/JS core) and its two split WebAssembly engine packages [`firebird-wasm-engine-st`](https://www.npmjs.com/package/firebird-wasm-engine-st) (`packages/firebird-wasm-engine-st`, default single-threaded engine in `optionalDependencies`) and [`firebird-wasm-engine-mt`](https://www.npmjs.com/package/firebird-wasm-engine-mt) (`packages/firebird-wasm-engine-mt`, opt-in multi-threaded engine).

> **The one thing that makes this different from an ordinary npm package:**
> `npm run build` does *not* produce the engine. `firebird-embedded.wasm` comes
> from a separate hour-long Emscripten build, and a package published without
> it installs perfectly and then 404s the engine in every consumer's browser.
> `prepublishOnly` runs `scripts/check-publish.mjs` to make that impossible.
> It also runs each engine build in `dist/wasm` (`scripts/check-engine.mjs`,
> `npm run check:engine -w packages/firebird-wasm` on its own): it creates a database,
> answers `SELECT 1 FROM rdb$database` and keeps a row, or the publish is refused. 0.20.1
> shipped a pair of `.wasm` files of the right names and sizes that trapped on every attach
> (`null function or function signature mismatch`); the files check alone let it through.
> The safest engine to publish is CI's: the `v*` release carries `firebird-embedded*.{js,wasm}`
> and their `SHA256SUMS.txt`.

---

## 1. Before the first publish

```bash
npm adduser          # or: npm login
npm whoami           # confirm
```

Enable two-factor authentication on the npm account and set it to
**"Authorization and writes"**. Publishing then needs a one-time password,
which is what stops a stolen laptop from shipping a release.

---

## 2. Build a release

Order matters, because `clean` deletes `dist` and the artifact lives there:

```bash
npm run clean    -w packages/firebird-wasm
npm run build:wasm -w packages/firebird-wasm   # ~1 hour → dist/wasm/
npm run build    -w packages/firebird-wasm     # seconds  → dist/*.js
```

`build:wasm` needs the vendored Emscripten at the pinned version:

```bash
EMSDK_VERSION=$(cat packages/firebird-wasm/wasm/emsdk-version.txt)
(cd third_party/emsdk && ./emsdk install "$EMSDK_VERSION" \
  && ./emsdk activate "$EMSDK_VERSION")
source third_party/emsdk/emsdk_env.sh
```

If you already have a good artifact from CI, download it instead of spending
the hour:

```bash
gh run download --name firebird-wasm \
  --dir packages/firebird-wasm/dist/wasm
npm run build -w packages/firebird-wasm
```

---

## 3. Verify before publishing

```bash
npm test -w packages/firebird-wasm
npm run check:bundle -w packages/firebird-wasm
npm run size -w packages/firebird-wasm
(cd e2e && npx playwright test --config playwright.wasm.config.ts)
(cd e2e && npx playwright test --config playwright.demo.config.ts)
```

Then check what the tarball will actually contain:

```bash
cd packages/firebird-wasm
npm pack --dry-run
```

Expect roughly (slim dual ESM `dist/esm/` + CJS `dist/` + `.d.ts` declarations in `firebird-wasm`, with the compiled `.wasm` binaries packaged separately in `firebird-wasm-engine-st` and `firebird-wasm-engine-mt`):

```
firebird-wasm:            ~1.9 MB packed /  ~9.5 MB unpacked
firebird-wasm-engine-st:  ~3.4 MB packed / ~10.4 MB unpacked
firebird-wasm-engine-mt:  ~3.5 MB packed / ~10.5 MB unpacked
```

If you see thousands of files or hundreds of megabytes, the `files` field in
`package.json` has been lost — without it npm falls back to walking the whole
directory and ships the entire Firebird source tree and every build directory
(measured: 13,545 files, 458 MB).

**Install the tarball somewhere else and use it.** This is the check that
catches everything the others miss:

```bash
npm pack --pack-destination /tmp
mkdir /tmp/smoke && cd /tmp/smoke && npm init -y
npm install /tmp/firebird-wasm-0.1.0.tgz --omit=optional
```

`--omit=optional` simulates a browser-only consumer with no Firebird client
library installed. Then confirm the engine actually runs from the installed
copy:

```js
import { DirectTransport } from 'firebird-wasm/browser';

const engine = new DirectTransport();
await engine.init();
const db = await engine.createDatabase('/tmp/smoke.fdb');
await engine.execute(db, 0, 'CREATE TABLE t (id INTEGER, price NUMERIC(10,2))');
await engine.execute(db, 0, 'INSERT INTO t VALUES (1, 20.25)');
console.log((await engine.query(db, 0, 'SELECT * FROM t')).rows);
// [{ ID: 1, PRICE: '20.25' }]
```

---

## 4. Version and publish

```bash
cd packages/firebird-wasm
npm version patch      # or minor / major — writes the tag commit
npm publish --otp=123456
```

`prepublishOnly` runs the publish check first and aborts on anything missing, or on an
engine build that cannot create a database and run a statement (each build in a child
process, `CHECK_ENGINE_TIMEOUT_MS`, 60 s by default: a trap in the threaded build's worker
can leave the engine silent rather than throwing).

Then push the tag and cut a GitHub release:

```bash
git push --follow-tags
gh release create v0.1.0 --notes-file ../../ANNOUNCEMENT.md
```

### Releasing a pre-release first

Worth doing for `0.1.0`, since nothing has been installed from npm yet:

```bash
npm version 0.1.0-rc.1
npm publish --tag next --otp=123456
```

`--tag next` keeps it off `latest`, so `npm i firebird-wasm` still resolves to
the last stable version and only `npm i firebird-wasm@next` gets the candidate.

---

## 5. What the package contains

| Field | Value | Why |
|-------|-------|-----|
| `files` | `dist`, `README.md`, `CHANGELOG.md`, `LICENSE` | Everything else is source, submodules and build trees |
| `dependencies` | `node-firebird-driver` | Imported directly by `src/firebird.ts` |
| `optionalDependencies` | `node-firebird-driver-native` | Needs Firebird's client library; a browser consumer must not be blocked by it |
| `exports["."]` | Node backend | Native driver, talks to a Firebird server |
| `exports["./browser"]` | WASM backend | No native code, no server |

The native driver is **optional** deliberately. It was previously a hard
dependency, which meant anyone installing this for browser use was made to
install a native module they would never call. As an optional dependency the
install succeeds without it and the browser entry point works; only
`import 'firebird-wasm'` (the Node backend) needs it.

`node-firebird-driver` was imported but never declared — it resolved
transitively under npm's hoisting and would have failed under pnpm or Yarn
PnP. It is now a direct dependency.

---

## 6. Automated Publishing on Tag Release (npm OIDC Trusted Publishing)

[`.github/workflows/build-wasm.yml`](../.github/workflows/build-wasm.yml) (`publish-npm` job) automatically publishes `firebird-wasm` to npm with cryptographic `--provenance` attestations and **zero long-lived secrets** using [npm Trusted Publishing (OIDC)](https://docs.npmjs.com/trusted-publishers):

1. **Automatic on `v*` tag push:**
   - Pushing a tag (`git tag -a v0.30.0 -m "v0.30.0" && git push origin v0.30.0`) builds the WASM engine from source, runs the real-engine Vitest + Playwright suites, uploads `firebird-embedded*.{js,wasm}` and `SHA256SUMS.txt` to the GitHub Release, verifies that `vX.Y.Z` matches `packages/firebird-wasm/package.json` (`X.Y.Z`), runs `check-publish.mjs` + `check-bundle-size.mjs`, and runs `npm publish --access public --provenance` (`--tag next` for pre-releases like `v0.31.0-rc.1`, `--tag latest` otherwise).
2. **Fast publish-only dispatch for an existing `v*` tag (< 1 min):**
   - Run `gh workflow run build-wasm.yml --ref v0.30.0 -f publish_only=true` (or trigger **Build WASM** in the GitHub Actions UI on tag `v0.30.0` with `publish_only: true`) to reuse the already-built `.wasm` assets from the GitHub Release (or latest `Build Firebird WASM` run) under the exact same `build-wasm.yml` OIDC identity without recompiling C++.

### One-Time Trusted Publisher Configuration on npmjs.com

Register the same GitHub Actions Trusted Publisher entry on `npmjs.com` for **`firebird-wasm`**, **`firebird-wasm-engine-st`**, and **`firebird-wasm-engine-mt`** (note: for the very first publish of a brand-new package name on npm, initialize `firebird-wasm-engine-st` and `firebird-wasm-engine-mt` once with `npm publish --access public` locally, then run `npm trust github <pkg> --repo mariuz/electric-firebird --file build-wasm.yml --allow-publish --yes` with `npm@latest`):

- **Organization or user:** `mariuz`
- **Repository:** `electric-firebird`
- **Workflow filename:** `build-wasm.yml`
- **Environment name:** *(leave blank)*

---

## 7. After publishing

```bash
npm view firebird-wasm
npm dist-tag ls firebird-wasm
npm dist-tag ls firebird-wasm-engine-st
npm dist-tag ls firebird-wasm-engine-mt
```

When promoting a stable `latest` release that supersedes an earlier `next` release candidate (for example after `1.0.3` supersedes `1.0.0-rc.1`), remove or advance the `next` dist-tag across all three packages so `npm install firebird-wasm@next` never resolves to an older pre-release, and deprecate any superseded broken versions:

```bash
for pkg in firebird-wasm firebird-wasm-engine-st firebird-wasm-engine-mt; do
  npm dist-tag rm "$pkg" next
  npm deprecate "${pkg}@1.0.0-rc.1" "Superseded by 1.0.3 (1.0.0-rc.1 engine packages omitted .wasm binaries)"
  npm deprecate "${pkg}@1.0.0" "Repaired in 1.0.2+ (1.0.0 engine packages omitted .wasm binaries)"
done
```

Check the package page renders the README, and install it once from the real
registry in a clean directory.

Publishing is not reversible. `npm unpublish` is only permitted within 72
hours and only if nothing depends on the version; after that the fix is to
publish a new version and `npm deprecate` the bad one.

[trusted]: https://docs.npmjs.com/trusted-publishers
