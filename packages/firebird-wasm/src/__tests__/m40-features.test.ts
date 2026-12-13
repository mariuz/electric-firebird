/**
 * m40-features.test.ts – Verification Suite for M40:
 *   Optional WASM Engine Packages (`firebird-wasm-engine-st` & `firebird-wasm-engine-mt`)
 *   & 79%-Smaller Slim Core Split.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HAS_MT_WASM, itWithEngine } from './helpers/engine';
import {
  VERSION,
  cdnArtifacts,
  loadFirebirdWasm,
  openDatabase,
  wasmEnginePackage,
} from '../index';

const pkgDir = path.resolve(__dirname, '../..');
const packagesDir = path.resolve(pkgDir, '..');

describe('M40: Optional WASM Engine Packages (firebird-wasm-engine-st & firebird-wasm-engine-mt) & Slim Core', () => {
  it('M40 Item 1 & 2: structures firebird-wasm-engine-st & firebird-wasm-engine-mt and excludes dist/wasm/** from core package.json', () => {
    const corePkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    expect(corePkg.files).toContain('!dist/wasm/**');
    expect(corePkg.optionalDependencies['firebird-wasm-engine-st']).toBe(VERSION);
    expect(corePkg.peerDependencies['firebird-wasm-engine-mt']).toBeDefined();
    expect(corePkg.peerDependenciesMeta['firebird-wasm-engine-mt']).toEqual({ optional: true });

    for (const [pkgName, expectedVariant, expectedThreads, expectedGlue] of [
      ['firebird-wasm-engine-st', 'st', false, 'firebird-embedded-st.js'],
      ['firebird-wasm-engine-mt', 'mt', true, 'firebird-embedded.js'],
    ] as const) {
      const engDir = path.join(packagesDir, pkgName);
      const engPkg = JSON.parse(fs.readFileSync(path.join(engDir, 'package.json'), 'utf8'));
      expect(engPkg.name).toBe(pkgName);
      expect(engPkg.version).toBe(VERSION);

      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require(engDir);
      expect(mod.variant).toBe(expectedVariant);
      expect(mod.threads).toBe(expectedThreads);
      expect(mod.glueFilename).toBe(expectedGlue);
      expect(typeof mod.loadFactory).toBe('function');
    }
  });

  it('M40 Item 3: selects the matching split engine package in wasmEnginePackage() & cdnArtifacts()', () => {
    expect(wasmEnginePackage()).toBe('firebird-wasm-engine-st');
    expect(wasmEnginePackage('auto')).toBe('firebird-wasm-engine-st');
    expect(wasmEnginePackage(false)).toBe('firebird-wasm-engine-st');
    expect(wasmEnginePackage(true)).toBe('firebird-wasm-engine-mt');

    expect(cdnArtifacts().glueUrl).toBe(
      `https://cdn.jsdelivr.net/npm/firebird-wasm-engine-st@${VERSION}/wasm/firebird-embedded-st.js`,
    );
    expect(cdnArtifacts({ threads: true, cdn: 'unpkg' }).glueUrl).toBe(
      `https://unpkg.com/firebird-wasm-engine-mt@${VERSION}/wasm/firebird-embedded.js`,
    );
  });

  it('M40 Item 4: shrinks core firebird-wasm published tarball below 2.50 MB packed (< 12 MB unpacked)', async () => {
    const distIndex = path.join(pkgDir, 'dist/index.js');
    if (!fs.existsSync(distIndex)) return;

    const sizeMod = await import('../../scripts/size-budget.mjs');
    const footprint = sizeMod.measurePackageFootprint(pkgDir);
    const MB = 1024 * 1024;
    expect(footprint.packedGzipBytes).toBeLessThan(2.5 * MB);
    expect(footprint.unpackedBytes).toBeLessThan(12.0 * MB);
  });

  itWithEngine('M40 Item 5: loads staged WASM engine packages and runs live SQL queries', async () => {
    const db = await openDatabase('memory://m40-split-engine');
    try {
      await db.execute('CREATE TABLE M40_PKG (ID INT NOT NULL PRIMARY KEY, PKG VARCHAR(40) NOT NULL)');
      await db.execute('INSERT INTO M40_PKG VALUES (?, ?)', [1, wasmEnginePackage(false)]);
      const res = await db.query<{ ID: number; PKG: string }>('SELECT ID, PKG FROM M40_PKG');
      expect(res.rows).toEqual([{ ID: 1, PKG: 'firebird-wasm-engine-st' }]);
    } finally {
      await db.close();
    }

    if (HAS_MT_WASM) {
      const mtMod = await loadFirebirdWasm({ threads: true });
      expect(typeof mtMod._fb_init).toBe('function');
    }
  });
});
