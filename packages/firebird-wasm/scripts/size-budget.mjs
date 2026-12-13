/**
 * size-budget.mjs – what the engine and published npm tarball cost to download,
 * plus hard ceilings on both (M39 Item 5).
 *
 * Checks:
 *   1. Each WASM artifact's raw, gzip, and brotli sizes against `BUDGETS`.
 *   2. Published `firebird-wasm` package unpacked & compressed tarball sizes
 *      (computed directly over the `package.json` `"files"` manifest without
 *      re-entering `npm pack` / `prepublishOnly`).
 *
 * Usage: node scripts/size-budget.mjs        (after npm run build:wasm && npm run build)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_DIR = path.resolve(PKG_DIR, '..', '..');
const WASM_DIR = path.join(PKG_DIR, 'dist/wasm');
const MB = 1024 * 1024;

function locateWasmArtifact(file) {
  const optPkg = file.includes('-st.') ? 'firebird-wasm-engine-st' : 'firebird-wasm-engine-mt';
  const inWorkspacePkg = path.join(REPO_DIR, 'packages', optPkg, 'wasm', file);
  if (fs.existsSync(inWorkspacePkg)) return inWorkspacePkg;
  return path.join(WASM_DIR, file);
}

const BUDGETS = {
  'firebird-embedded.wasm': { raw: 10.5 * MB, gzip: 3.6 * MB },
  'firebird-embedded-st.wasm': { raw: 10.5 * MB, gzip: 3.6 * MB },
  'firebird-embedded.js': { raw: 1.0 * MB, gzip: 0.35 * MB },
  'firebird-embedded-st.js': { raw: 1.0 * MB, gzip: 0.35 * MB },
};

const PACKAGE_BUDGET = {
  // Core `firebird-wasm` package now excludes `dist/wasm/**` (M40 optional engine split):
  // shrunk from 8.70 MB packed / 29.15 MB unpacked down to ~1.85 MB packed / ~9.17 MB unpacked!
  unpackedBytes: 12.0 * MB,
  packedGzipBytes: 2.5 * MB,
};

function collectPublishedFiles(pkgDir) {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const excludesWasm = Array.isArray(pkgJson.files) && pkgJson.files.includes('!dist/wasm/**');
  const acc = [];
  const topFiles = ['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE'];
  for (const f of topFiles) {
    const full = path.join(pkgDir, f);
    if (fs.existsSync(full)) acc.push(full);
  }
  function walkDist(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__') continue;
        if (excludesWasm && entry.name === 'wasm' && path.dirname(full) === path.join(pkgDir, 'dist')) {
          continue;
        }
        walkDist(full);
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.map') || entry.name.startsWith('.tsbuildinfo')) continue;
        acc.push(full);
      }
    }
  }
  walkDist(path.join(pkgDir, 'dist'));
  return acc;
}

export function measurePackageFootprint(pkgDir = PKG_DIR) {
  const files = collectPublishedFiles(pkgDir);
  let unpackedBytes = 0;
  let jsOnlyUnpackedBytes = 0;
  const tarChunks = [];

  for (const f of files) {
    const buf = fs.readFileSync(f);
    unpackedBytes += buf.length;
    const rel = path.relative(pkgDir, f).replace(/\\/g, '/');
    if (!rel.startsWith('dist/wasm/')) {
      jsOnlyUnpackedBytes += buf.length;
    }
    // 512-byte tar header approximation + file payload padded to 512-byte block
    const header = Buffer.alloc(512);
    header.write(rel.slice(0, 99), 0, 'utf8');
    tarChunks.push(header, buf);
    const rem = buf.length % 512;
    if (rem !== 0) tarChunks.push(Buffer.alloc(512 - rem));
  }
  const packedGzipBytes = zlib.gzipSync(Buffer.concat(tarChunks), { level: 9 }).length;

  return {
    fileCount: files.length,
    unpackedBytes,
    jsOnlyUnpackedBytes,
    packedGzipBytes,
  };
}

const fmt = (bytes) => `${(bytes / MB).toFixed(2)} MB`;

export function runSizeBudgetCheck({ quiet = false } = {}) {
  const problems = [];
  const wasmRows = [];

  if (!quiet) {
    console.log('artifact                     raw        gzip       brotli     budget (raw / gzip)');
  }
  for (const [file, budget] of Object.entries(BUDGETS)) {
    const full = locateWasmArtifact(file);
    if (!fs.existsSync(full)) {
      problems.push(`${file} is missing: run npm run build:wasm`);
      continue;
    }
    const bytes = fs.readFileSync(full);
    const gzip = zlib.gzipSync(bytes, { level: 9 }).length;
    const brotli = zlib.brotliCompressSync(bytes, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
    }).length;
    wasmRows.push({ file, raw: bytes.length, gzip, brotli });
    if (!quiet) {
      console.log(
        `${file.padEnd(28)} ${fmt(bytes.length).padEnd(10)} ${fmt(gzip).padEnd(10)} ` +
          `${fmt(brotli).padEnd(10)} ${fmt(budget.raw)} / ${fmt(budget.gzip)}`,
      );
    }
    if (bytes.length > budget.raw) {
      problems.push(`${file} is ${fmt(bytes.length)} raw, over its ${fmt(budget.raw)} budget`);
    }
    if (gzip > budget.gzip) {
      problems.push(`${file} is ${fmt(gzip)} gzipped, over its ${fmt(budget.gzip)} budget`);
    }
  }

  const pkgStats = measurePackageFootprint(PKG_DIR);
  if (!quiet) {
    console.log(
      `\nnpm package (${pkgStats.fileCount} files):   ${fmt(pkgStats.packedGzipBytes)} packed (.tgz) / ` +
        `${fmt(pkgStats.unpackedBytes)} unpacked (JS/TS core without WASM: ${fmt(pkgStats.jsOnlyUnpackedBytes)}) ` +
        `[budget: ${fmt(PACKAGE_BUDGET.packedGzipBytes)} / ${fmt(PACKAGE_BUDGET.unpackedBytes)}]`,
    );
  }
  if (pkgStats.packedGzipBytes > PACKAGE_BUDGET.packedGzipBytes) {
    problems.push(
      `npm tarball is ${fmt(pkgStats.packedGzipBytes)} packed, over its ${fmt(PACKAGE_BUDGET.packedGzipBytes)} budget`,
    );
  }
  if (pkgStats.unpackedBytes > PACKAGE_BUDGET.unpackedBytes) {
    problems.push(
      `npm package is ${fmt(pkgStats.unpackedBytes)} unpacked, over its ${fmt(PACKAGE_BUDGET.unpackedBytes)} budget`,
    );
  }

  return { ok: problems.length === 0, problems, wasmRows, pkgStats };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const res = runSizeBudgetCheck();
  if (!res.ok) {
    console.error('\nOver budget:\n  ' + res.problems.join('\n  '));
    console.error('\nIf the growth is intended, raise the budget in scripts/size-budget.mjs and say why.');
    process.exit(1);
  }
  console.log('\nWithin budget.');
}
