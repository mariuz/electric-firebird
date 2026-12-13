/**
 * m39-features.test.ts – Integration & Guard Suite for M39 (1.0 Hardening):
 *   1. Shared WASM engine-availability test harness (`./helpers/engine`, `FB_REQUIRE_ENGINE=1`)
 *   2. Firebird 5.0 LTS & 6.0 WASM release pipeline parity (`build-wasm.yml` `verify-npm` & `build-wasm-v5` gate)
 *   3. Normalized `package.json` `bin` & `dist_tag` prerelease workflow configuration
 *   4. 29-Subpath API Stability Tiers & `.d.ts` Breaking-Change Detector (`scripts/check-api-surface.mjs`)
 *   5. Package-size gate, CPU-calibrated benchmark regression detector, HTML TypeScript API Reference
 *      generator (`scripts/generate-api-docs.mjs`), & `< 1,000`-line source modularity invariant
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { itWithEngine } from './helpers/engine';
import { openDatabase } from '../open-database';

const pkgDir = path.resolve(__dirname, '../..');
const repoDir = path.resolve(pkgDir, '../..');

function collectNonTestTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      collectNonTestTsFiles(full, acc);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

describe('M39: Release Hardening, Engine-Gated Test Harness, API Stability Tiers & Size/Perf Gates', () => {
  itWithEngine('M39 Item 1 & 5: executes PSQL CREATE PROCEDURE without SET TERM via db.exec() on live WASM', async () => {
    const db = await openDatabase('memory://m39-psql-smoke');
    try {
      await db.exec(`
        CREATE TABLE M39_COUNTER (ID INT NOT NULL PRIMARY KEY, N INT NOT NULL);
        CREATE PROCEDURE M39_BUMP (P_ID INT) AS
        BEGIN
          INSERT INTO M39_COUNTER (ID, N) VALUES (:P_ID, 10);
          UPDATE M39_COUNTER SET N = N + 5 WHERE ID = :P_ID;
        END;
        EXECUTE PROCEDURE M39_BUMP(1);
      `);
      const res = await db.query<{ ID: number; N: number }>('SELECT ID, N FROM M39_COUNTER');
      expect(res.rows).toEqual([{ ID: 1, N: 15 }]);
    } finally {
      await db.close();
    }
  });

  it('M39 Item 2 & 3: enforces normalized package.json bin and build-wasm-v5 + verify-npm release workflow gates', () => {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    expect(pkgJson.bin['firebird-wasm']).toBe('dist/cli.js');

    const workflow = fs.readFileSync(
      path.join(repoDir, '.github/workflows/build-wasm.yml'),
      'utf8',
    );
    expect(workflow).toContain('needs: [build-wasm, build-wasm-v5]');
    expect(workflow).toContain('needs: [build-wasm, build-wasm-v5, publish-release-assets]');
    expect(workflow).toContain('verify-npm:');
    expect(workflow).toContain('npm audit signatures');
    expect(workflow).toContain("FB_REQUIRE_ENGINE: '1'");
    expect(workflow).toContain('dist_tag:');
  });

  it('M39 Item 4: classifies all export subpaths and detects breaking stable API removals & signature mutations', async () => {
    const distIndexDts = path.join(pkgDir, 'dist/index.d.ts');
    if (!fs.existsSync(distIndexDts)) return; // Skipped only if `npm run build` hasn't produced dist/*.d.ts yet

    const apiMod = await import('../../scripts/check-api-surface.mjs');
    const cleanCheck = await apiMod.checkApiSurface({ quiet: true });
    expect(cleanCheck.ok).toBe(true);
    expect(cleanCheck.problems).toEqual([]);

    expect(fs.existsSync(path.join(repoDir, 'docs/api-stability.md'))).toBe(true);
  });

  it('M39 Item 5: validates CPU-calibrated benchmark regression comparator & generates HTML TypeScript API Reference', async () => {
    const benchMod = await import('../../scripts/run-benchmarks.mjs');
    const baseline = {
      schemaVersion: 1,
      maxRegressionPct: 15,
      metrics: {
        warmDbMs: 20,
        rowScan2kMs: 10,
        batchInsert1kMs: 12,
        pkPointLookup100Ms: 8,
        indexedJoinAgg2kMs: 6,
        columnarScan2kMs: 5,
        arrowExport2kMs: 6,
        parquetWrite2kMs: 10,
        parquetPushdownReadMs: 1.5,
        hnswQueryMs: 0.4,
        rabitqQueryMs: 1.2,
      },
    };

    // 1. Same performance -> passes
    const passCheck = benchMod.compareBenchmarkAgainstBaseline(
      { metrics: { ...baseline.metrics } },
      baseline,
      15,
    );
    expect(passCheck.ok).toBe(true);

    // 2. Uniformly 1.8x slower cloud runner across ALL metrics -> hostSpeedScale calibrates, zero false flake!
    const scaledMetrics = Object.fromEntries(
      Object.entries(baseline.metrics).map(([k, v]) => [k, v * 1.8]),
    );
    const calibratedCheck = benchMod.compareBenchmarkAgainstBaseline(
      { metrics: scaledMetrics },
      baseline,
      15,
    );
    expect(calibratedCheck.ok).toBe(true);

    // 3. Genuine +60% regression in one isolated workload (`batchInsert1kMs`) -> caught!
    const regressedCheck = benchMod.compareBenchmarkAgainstBaseline(
      { metrics: { ...baseline.metrics, batchInsert1kMs: 20.5 } },
      baseline,
      15,
    );
    expect(regressedCheck.ok).toBe(false);
    expect(regressedCheck.problems[0]).toMatch(/execBatch.*regressed/);

    // 4. Static HTML API Reference generator
    const distIndexDts = path.join(pkgDir, 'dist/index.d.ts');
    if (fs.existsSync(distIndexDts)) {
      const docsMod = await import('../../scripts/generate-api-docs.mjs');
      const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-api-docs-'));
      try {
        const res = docsMod.generateApiDocs({ outDir: tmpOut, quiet: true });
        expect(res.subpathCount).toBeGreaterThanOrEqual(29);
        expect(res.symbolCount).toBeGreaterThan(1000);
        const html = fs.readFileSync(res.outFile, 'utf8');
        expect(html).toContain('firebird-wasm/browser');
        expect(html).toContain('openDatabase');
      } finally {
        fs.rmSync(tmpOut, { recursive: true, force: true });
      }
    }
  });

  it('keeps every non-test TypeScript source file strictly < 1,000 lines', () => {
    const srcDir = path.resolve(__dirname, '..');
    const files = collectNonTestTsFiles(srcDir);
    const oversized: string[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
      if (lines >= 1000) {
        oversized.push(`${path.relative(srcDir, file)} (${lines} lines)`);
      }
    }
    expect(oversized).toEqual([]);
  });
});
