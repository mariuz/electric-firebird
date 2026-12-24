/**
 * build-esm.mjs – Compile and finalize the tree-shakeable ESM build (`dist/esm/`).
 *
 * Why a dedicated ESM build alongside CommonJS (`dist/`):
 * 1. Bundlers (Vite, Rollup, Webpack, esbuild) only perform full cross-module
 *    dead-code elimination (`export * from './features-barrel'`) over native ESM.
 *    `dist/esm/package.json` deliberately carries NO `"sideEffects"` field: see
 *    the comment where that file is written below.
 * 2. Node.js native ESM (`import ... from 'firebird-wasm'`) requires explicit
 *    `.js` / `/index.js` extensions on relative specifiers and a scoped
 *    `dist/esm/package.json` (`{ "type": "module" }`), while leaving `dist/wasm/`
 *    in CommonJS mode so Emscripten's glue keeps `__dirname` intact.
 * 3. Rewriting `wasm-loader.js`'s Node glue lookup to a dynamic URL with
 *    `@vite-ignore` / `webpackIgnore` lets browser bundlers bundle
 *    `firebird-wasm/browser` with zero manual `external` configuration.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const esmDir = path.join(pkgDir, 'dist', 'esm');

// Remove stale `dist/esm` only — NEVER touch `dist/wasm`!
fs.rmSync(esmDir, { recursive: true, force: true });

const tscBin = path.resolve(pkgDir, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tscBin, '-p', path.join(pkgDir, 'tsconfig.esm.json')], {
  cwd: pkgDir,
  stdio: 'inherit',
});

fs.writeFileSync(
  path.join(esmDir, 'package.json'),
  JSON.stringify(
    {
      // No "sideEffects" field here, on purpose. `firebird-browser.js` loads
      // `replication/presets.js`, `schema.js`, `arrow-ingest.js` and others with
      // dynamic `import()`. In a single-file esbuild bundle those modules (and all
      // they import) become lazily initialised, and when the package declares
      // them side-effect free esbuild leaves out the initialiser call for a
      // *static* import of the same module. Module-level constants such as
      // `DEFAULT_REPL_JOURNAL_TABLE` are then `undefined` at run time, and
      // `import { openDatabase, createPublication } from 'firebird-wasm/browser'`
      // fails with "Cannot read properties of undefined (reading 'trim')".
      // Bundlers still drop unused declarations without the field; the cost is a
      // few kB (see `check:bundle`, which also guards against this regression).
      type: 'module',
    },
    null,
    2,
  ) + '\n',
);

function resolveRelativeEsmSpecifier(fromFile, spec) {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return spec;
  if (/\.(?:js|mjs|cjs|json|wasm)$/i.test(spec)) return spec;

  const baseDir = path.dirname(fromFile);
  const candidateFile = path.resolve(baseDir, `${spec}.js`);
  const candidateDirIndex = path.resolve(baseDir, spec, 'index.js');

  if (fs.existsSync(candidateFile)) {
    return `${spec}.js`;
  }
  if (fs.existsSync(candidateDirIndex)) {
    return `${spec.replace(/\/+$/, '')}/index.js`;
  }
  return `${spec}.js`;
}

function transformEsmFile(filePath) {
  let code = fs.readFileSync(filePath, 'utf8');
  const relFromEsm = path.relative(esmDir, filePath).replace(/\\/g, '/');

  // 1. Rewrite static `from '...'` and side-effect `import '...'`
  code = code.replace(
    /(\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?)(['"])(\.\.?\/[^'"]+)\2/g,
    (full, prefix, quote, spec) => {
      const resolved = resolveRelativeEsmSpecifier(filePath, spec);
      return `${prefix}${quote}${resolved}${quote}`;
    },
  );

  // 2. Rewrite dynamic `import('./...')`
  code = code.replace(
    /(\bimport\s*\(\s*)(['"])(\.\.?\/[^'"]+)\2(\s*\))/g,
    (full, open, quote, spec, close) => {
      const resolved = resolveRelativeEsmSpecifier(filePath, spec);
      return `${open}${quote}${resolved}${quote}${close}`;
    },
  );

  // 3. In `wasm-loader.js`, replace CJS `require(...)` with a Node-ESM dynamic
  //    `import()` probing the split optional engine package first and falling
  //    back to `../wasm/`, with `@vite-ignore` / `webpackIgnore` hints so
  //    Vite/Webpack/esbuild browser builds need zero manual `external` rules!
  if (relFromEsm === 'wasm-loader.js') {
    const cjsGluePattern =
      /if\s*\(typeof globalThis !== 'undefined' && typeof globalThis\['process'\] !== 'undefined'\)\s*\{[\s\S]*?return glue;\s*\}\s*catch\s*\{\s*try\s*\{[\s\S]*?return glue;\s*\}\s*catch\s*\{/;
    const esmGlueReplacement = [
      "if (typeof globalThis !== 'undefined' && Boolean(globalThis['process']?.versions?.node)) {",
      "    const isSt = glueFile === 'firebird-embedded-st.js';",
      "    const wasmName = isSt ? 'firebird-embedded-st.js' : 'firebird-embedded.js';",
      "    const pkgSpec = (isSt ? 'firebird-wasm-engine-st' : 'firebird-wasm-engine-mt') + '/wasm/' + wasmName;",
      '    try {',
      '      const mod = await import(/* @vite-ignore */ /* webpackIgnore: true */ pkgSpec);',
      '      return mod.default ?? mod;',
      '    } catch {',
      '      try {',
      '        const metaBase = import.meta.url;',
      "        const glueUrl = new URL('../wasm/' + wasmName, metaBase).href;",
      '        const mod = await import(/* @vite-ignore */ /* webpackIgnore: true */ glueUrl);',
      '        return mod.default ?? mod;',
      '      } catch {',
    ].join('\n');
    if (!cjsGluePattern.test(code)) {
      throw new Error('build-esm: expected Node glue loader block in dist/esm/wasm-loader.js');
    }
    code = code.replace(cjsGluePattern, esmGlueReplacement);
  }

  // 4. Inject `createRequire(import.meta.url)` only into the 3 Node-targeted ESM files
  //    that dynamically load optional native addons (`node-firebird-driver-native`).
  const NODE_REQUIRE_FILES = new Set([
    'cli.js',
    'node-native-bindings.js',
    'electric-server/index.js',
  ]);
  if (NODE_REQUIRE_FILES.has(relFromEsm) && /\brequire\s*\(/.test(code)) {
    const shim =
      "import { createRequire as __fbCreateRequire } from 'node:module';\n" +
      'const require = __fbCreateRequire(import.meta.url);\n';
    if (code.startsWith('#!')) {
      const nl = code.indexOf('\n');
      code = `${code.slice(0, nl + 1)}${shim}${code.slice(nl + 1)}`;
    } else {
      code = `${shim}${code}`;
    }
  }

  fs.writeFileSync(filePath, code, 'utf8');
}

function walkJs(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full);
    else if (entry.isFile() && entry.name.endsWith('.js')) transformEsmFile(full);
  }
}

walkJs(esmDir);
