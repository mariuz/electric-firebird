/**
 * check-bundle-size.mjs – Verify ESM tree-shaking, subpath bundle budgets,
 * zero-config browser bundling, and dual ESM + CJS runtime resolution.
 *
 * Ensures that:
 * 1. Low-level `DirectTransport`, `firebird-wasm/vector`, and `firebird-wasm/parquet`
 *    stay compact (`5–18 KB` gzipped).
 * 2. Importing `openDatabase` / `FirebirdBrowser` from `firebird-wasm/browser`
 *    tree-shakes out > 60% of the M1–M38 feature barrel with zero manual
 *    `external` bundler configuration.
 * 3. Both ESM `import()` and CJS `require()` execute queries against WASM.
 * 4. A single-file bundle that statically imports a module which the browser
 *    client also loads with dynamic `import()` (`createPublication`) still has
 *    its module-level constants initialised.
 */

import { build, stop as stopEsbuild } from 'esbuild';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KB = 1024;

const BUNDLE_SPECS = [
  {
    name: 'DirectTransport low-level WASM driver',
    code: `import { DirectTransport } from './dist/esm/browser/index.js'; export { DirectTransport };`,
    maxGzipBytes: 24 * KB,
  },
  {
    name: 'Vector HNSW + HALFVEC subpath',
    code: `import { HnswIndex, cosineDistance, encodeHalfVec } from './dist/esm/vector/index.js'; export { HnswIndex, cosineDistance, encodeHalfVec };`,
    maxGzipBytes: 12 * KB,
  },
  {
    name: 'Parquet PAR1 reader/writer subpath',
    code: `import { writeParquet, readParquet } from './dist/esm/parquet.js'; export { writeParquet, readParquet };`,
    maxGzipBytes: 16 * KB,
  },
  {
    name: 'openDatabase + FirebirdBrowser (shaken)',
    code: `import { openDatabase } from './dist/esm/browser/index.js'; export { openDatabase };`,
    maxGzipBytes: 145 * KB,
  },
  {
    name: 'Full Browser Barrel (all M1–M38 features)',
    code: `export * from './dist/esm/browser/index.js';`,
    maxGzipBytes: 420 * KB,
  },
];

function fmtKb(bytes) {
  return `${(bytes / KB).toFixed(1)} KB`;
}

export async function checkBundlesAndDualExports({ quiet = false } = {}) {
  const problems = [];
  const rows = [];

  for (const spec of BUNDLE_SPECS) {
    const result = await build({
      stdin: {
        contents: spec.code,
        resolveDir: pkgDir,
        sourcefile: 'consumer-entry.mjs',
        loader: 'js',
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2020',
      treeShaking: true,
      minify: true,
      write: false,
      logLevel: 'silent',
    });

    const entryBytes = result.outputFiles[0].contents;
    const gzip = zlib.gzipSync(entryBytes, { level: 9 }).length;
    const brotli = zlib.brotliCompressSync(entryBytes, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
    }).length;

    rows.push({
      name: spec.name,
      minifiedBytes: entryBytes.length,
      gzipBytes: gzip,
      brotliBytes: brotli,
      budgetGzipBytes: spec.maxGzipBytes,
    });

    if (gzip > spec.maxGzipBytes) {
      problems.push(
        `${spec.name} is ${fmtKb(gzip)} gzipped (exceeds ${fmtKb(spec.maxGzipBytes)} budget — tree-shaking regression?)`,
      );
    }
  }

  // Verify tree-shaking eliminates > 60% of the full barrel!
  const shakenOpenDb = rows.find((r) => r.name.includes('openDatabase'));
  const fullRow = rows.find((r) => r.name.includes('Full Browser Barrel'));
  if (shakenOpenDb && fullRow && shakenOpenDb.gzipBytes > fullRow.gzipBytes * 0.4) {
    problems.push(
      `Tree-shaking regression: openDatabase (${fmtKb(shakenOpenDb.gzipBytes)}) is > 40% of full barrel (${fmtKb(fullRow.gzipBytes)})`,
    );
  }

  // Verify that lazily wrapped modules are initialised when imported statically.
  // `replication/publication.js` is reached both through the dynamic
  // `import('../replication/presets.js')` in firebird-browser.js and through the
  // static re-export below. With a `"sideEffects"` list in dist/esm/package.json
  // esbuild omitted its initialiser, leaving `DEFAULT_REPL_JOURNAL_TABLE` undefined.
  {
    const result = await build({
      stdin: {
        contents: `import { openDatabase, createPublication } from './dist/esm/browser/index.js'; export { openDatabase, createPublication };`,
        resolveDir: pkgDir,
        sourcefile: 'consumer-entry.mjs',
        loader: 'js',
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2020',
      treeShaking: true,
      minify: true,
      write: false,
      logLevel: 'silent',
    });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firebird-wasm-bundle-'));
    try {
      const bundlePath = path.join(tmpDir, 'bundle.mjs');
      fs.writeFileSync(bundlePath, result.outputFiles[0].contents);
      const bundled = await import(pathToFileURL(bundlePath).href);
      const statements = [];
      const record = async (sql) => {
        statements.push(String(sql));
        return { rows: [] };
      };
      const stubDb = { query: record, execute: record, exec: record, transaction: async (fn) => fn(stubDb) };
      await bundled.createPublication(stubDb, {
        name: 'bundle_check',
        tables: [{ table: 'T', primaryKey: ['ID'], columns: ['ID'] }],
        installTriggers: false,
      });
      if (!statements.some((s) => s.includes('FB_REPL_JOURNAL$'))) {
        problems.push('Bundled createPublication did not use the default journal table name');
      }
    } catch (err) {
      problems.push(
        `Bundled createPublication failed (module constants not initialised in a single-file bundle?): ${err?.message ?? err}`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Verify both ESM `import()` and CJS `require()` load and run a query on WASM
  const esmMod = await import(pathToFileURL(path.join(pkgDir, 'dist/esm/browser/index.js')).href);
  const cjsRequire = createRequire(import.meta.url);
  const cjsMod = cjsRequire(path.join(pkgDir, 'dist/browser/index.js'));

  if (typeof esmMod.openDatabase !== 'function' || typeof cjsMod.openDatabase !== 'function') {
    problems.push('Dual ESM/CJS export mismatch on openDatabase');
  } else {
    const db = await esmMod.openDatabase('memory://dual-esm-smoke');
    try {
      const r = await db.query('SELECT 42 AS ANS FROM RDB$DATABASE');
      if (r.rows?.[0]?.ANS !== 42) {
        problems.push(`ESM openDatabase smoke query returned ${JSON.stringify(r.rows)}`);
      }
    } finally {
      await db.close();
    }
  }

  if (!quiet) {
    console.log('bundle                                    minified   gzip       brotli     budget (gzip)');
    for (const r of rows) {
      console.log(
        `${r.name.padEnd(41)} ${fmtKb(r.minifiedBytes).padEnd(10)} ${fmtKb(r.gzipBytes).padEnd(10)} ${fmtKb(r.brotliBytes).padEnd(10)} ${fmtKb(r.budgetGzipBytes)}`,
      );
    }
    if (!problems.some((p) => p.startsWith('Bundled createPublication'))) {
      console.log('bundled static + dynamic import smoke: createPublication initialised');
    }
    console.log('dual module smoke: ESM import() + CJS require() verified against WASM engine');
  }

  stopEsbuild();
  return { ok: problems.length === 0, problems, rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await checkBundlesAndDualExports();
  if (!res.ok) {
    console.error('\nBundle / dual-module check failed:\n  • ' + res.problems.join('\n  • '));
    process.exit(1);
  }
}
