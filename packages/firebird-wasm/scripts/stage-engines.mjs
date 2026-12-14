/**
 * stage-engines.mjs – Synchronize version & LICENSE and copy compiled WASM
 * binaries (when present in `packages/firebird-wasm/dist/wasm/`) into the split
 * optional workspace packages `packages/firebird-wasm-engine-st` and
 * `packages/firebird-wasm-engine-mt` (M40).
 *
 * Safe to run when `dist/wasm/` is absent (e.g. CI's fast unit-test job).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.resolve(coreDir, '..');
const repoDir = path.resolve(packagesDir, '..');

// Keep packages/firebird-wasm/CHANGELOG.md synchronized with root CHANGELOG.md
const rootChangelog = path.join(repoDir, 'CHANGELOG.md');
if (fs.existsSync(rootChangelog)) {
  fs.copyFileSync(rootChangelog, path.join(coreDir, 'CHANGELOG.md'));
}
const corePkgPath = path.join(coreDir, 'package.json');
const corePkg = JSON.parse(fs.readFileSync(corePkgPath, 'utf8'));
let coreUpdated = false;
if (corePkg.optionalDependencies?.['firebird-wasm-engine-st'] !== corePkg.version) {
  corePkg.optionalDependencies = {
    ...corePkg.optionalDependencies,
    'firebird-wasm-engine-st': corePkg.version,
  };
  coreUpdated = true;
}
if (corePkg.peerDependencies?.['firebird-wasm-engine-mt'] !== corePkg.version) {
  corePkg.peerDependencies = {
    ...corePkg.peerDependencies,
    'firebird-wasm-engine-mt': corePkg.version,
  };
  coreUpdated = true;
}
if (coreUpdated) {
  fs.writeFileSync(corePkgPath, JSON.stringify(corePkg, null, 2) + '\n', 'utf8');
}
const srcWasmDir = path.join(coreDir, 'dist/wasm');
const licenseSrc = path.join(coreDir, 'LICENSE');

const ENGINES = [
  {
    pkgName: 'firebird-wasm-engine-st',
    files: ['firebird-embedded-st.js', 'firebird-embedded-st.wasm'],
  },
  {
    pkgName: 'firebird-wasm-engine-mt',
    files: ['firebird-embedded.js', 'firebird-embedded.wasm'],
  },
];

for (const eng of ENGINES) {
  const engDir = path.join(packagesDir, eng.pkgName);
  if (!fs.existsSync(engDir)) continue;

  // Keep engine package version synchronized with firebird-wasm
  const engPkgPath = path.join(engDir, 'package.json');
  const engPkg = JSON.parse(fs.readFileSync(engPkgPath, 'utf8'));
  if (engPkg.version !== corePkg.version) {
    engPkg.version = corePkg.version;
    fs.writeFileSync(engPkgPath, JSON.stringify(engPkg, null, 2) + '\n', 'utf8');
  }

  // Copy Apache-2.0 LICENSE if not yet present (or keep identical)
  if (fs.existsSync(licenseSrc)) {
    fs.copyFileSync(licenseSrc, path.join(engDir, 'LICENSE'));
  }

  // Stage compiled .js/.wasm artifacts when available
  const destWasmDir = path.join(engDir, 'wasm');
  fs.mkdirSync(destWasmDir, { recursive: true });
  for (const f of eng.files) {
    const src = path.join(srcWasmDir, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(destWasmDir, f));
    }
  }
}
