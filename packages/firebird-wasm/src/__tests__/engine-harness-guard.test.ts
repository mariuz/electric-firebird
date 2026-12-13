/**
 * engine-harness-guard.test.ts – Verifies the shared WASM engine-availability
 * harness (`./helpers/engine`) and enforces that every milestone feature test
 * file (`m*-features.test.ts`, `m*-improvements.test.ts`) uses the shared
 * harness instead of hand-rolled `firebird-embedded-st.js` file checks or
 * unguarded `openDatabase` / `FirebirdBrowser` calls (M39 Item 1).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertEngineRequirement,
  hasWasmEngine,
  isEngineRequired,
  resolveWasmEnginePath,
  wasmVariantFilename,
} from './helpers/engine';

describe('M39 Item 1: Shared WASM engine-availability test harness', () => {
  it('detects FB_REQUIRE_ENGINE flags accurately', () => {
    expect(isEngineRequired({})).toBe(false);
    expect(isEngineRequired({ FB_REQUIRE_ENGINE: '0' })).toBe(false);
    expect(isEngineRequired({ FB_REQUIRE_ENGINE: 'false' })).toBe(false);
    expect(isEngineRequired({ FB_REQUIRE_ENGINE: '1' })).toBe(true);
    expect(isEngineRequired({ FB_REQUIRE_ENGINE: 'true' })).toBe(true);
    expect(isEngineRequired({ FB_REQUIRE_ENGINE: 'YES' })).toBe(true);
  });

  it('returns false when engine is missing and FB_REQUIRE_ENGINE is unset, and throws when FB_REQUIRE_ENGINE=1', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-no-engine-'));
    try {
      expect(resolveWasmEnginePath('st', emptyDir, false)).toBeNull();
      expect(hasWasmEngine('st', emptyDir)).toBe(false);
      expect(assertEngineRequirement('st', {}, emptyDir)).toBe(false);
      expect(() =>
        assertEngineRequirement('st', { FB_REQUIRE_ENGINE: '1' }, emptyDir),
      ).toThrow(/FB_REQUIRE_ENGINE is set, but firebird-embedded-st\.js was not found/);

      // Populate dummy glue file and verify detection succeeds
      const dummySt = path.join(emptyDir, wasmVariantFilename('st'));
      fs.writeFileSync(dummySt, '// stub\n', 'utf8');
      expect(resolveWasmEnginePath('st', emptyDir, false)).toBe(dummySt);
      expect(assertEngineRequirement('st', { FB_REQUIRE_ENGINE: '1' }, emptyDir)).toBe(true);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('enforces that every mNN-*.test.ts suite uses ./helpers/engine rather than hand-rolled guards', () => {
    const testsDir = __dirname;
    const files = fs
      .readdirSync(testsDir)
      .filter((f) => /^m\d+-.*\.test\.ts$/.test(f))
      .sort();

    expect(files.length).toBeGreaterThanOrEqual(21);

    const violations: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(path.join(testsDir, file), 'utf8');
      const usesEngineApi =
        /\b(?:openDatabase|FirebirdBrowser|loadFirebirdWasm|DirectTransport)\b/.test(content);
      const importsHelper = /from\s+['"]\.\/helpers\/engine['"]/.test(content);
      const handRolledCheck = /dist\/wasm\/firebird-embedded(?:-st)?\.js/.test(content);

      if (handRolledCheck) {
        violations.push(`${file}: contains hand-rolled dist/wasm/firebird-embedded*.js check`);
      }
      if (usesEngineApi && !importsHelper) {
        violations.push(`${file}: uses WASM engine APIs without importing ./helpers/engine`);
      }
    }

    expect(violations).toEqual([]);
  });
});
