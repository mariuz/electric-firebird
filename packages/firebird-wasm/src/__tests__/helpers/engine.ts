/**
 * Shared WASM engine-availability test harness (M39 Item 1).
 *
 * - In fast unit-test jobs where no WASM binary is built (`CI` -> Build & Unit Tests),
 *   `itWithEngine` / `describeWithEngine` skip cleanly.
 * - In WASM CI jobs (`Build WASM` / `Build Firebird 5.0 LTS WASM`), setting
 *   `FB_REQUIRE_ENGINE=1` turns a missing engine into an immediate hard failure
 *   so suites can never pass by silently skipping.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'vitest';

export type WasmEngineVariant = 'st' | 'mt';

const DIST_WASM_DIR = path.resolve(__dirname, '../../../dist/wasm');

export function wasmVariantFilename(variant: WasmEngineVariant = 'st'): string {
  return variant === 'mt' ? 'firebird-embedded.js' : 'firebird-embedded-st.js';
}

export function wasmVariantPackageName(variant: WasmEngineVariant = 'st'): string {
  return variant === 'mt' ? 'firebird-wasm-engine-mt' : 'firebird-wasm-engine-st';
}

/**
 * Locate the requested WASM glue script either in `dist/wasm/` or in an installed
 * optional engine package (`firebird-wasm-engine-st` / `firebird-wasm-engine-mt`).
 */
export function resolveWasmEnginePath(
  variant: WasmEngineVariant = 'st',
  searchDir: string = DIST_WASM_DIR,
  allowPackageFallback: boolean = searchDir === DIST_WASM_DIR,
): string | null {
  const filename = wasmVariantFilename(variant);
  const direct = path.join(searchDir, filename);
  if (fs.existsSync(direct)) {
    return direct;
  }
  if (allowPackageFallback) {
    try {
      return require.resolve(`${wasmVariantPackageName(variant)}/wasm/${filename}`);
    } catch {
      // Optional engine package not installed
    }
  }
  return null;
}

export function isEngineRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env['FB_REQUIRE_ENGINE']?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function hasWasmEngine(
  variant: WasmEngineVariant = 'st',
  searchDir: string = DIST_WASM_DIR,
): boolean {
  return resolveWasmEnginePath(variant, searchDir) !== null;
}

/**
 * Evaluate whether `variant` is available, throwing when `FB_REQUIRE_ENGINE=1`
 * demands that the engine be present.
 */
export function assertEngineRequirement(
  variant: WasmEngineVariant = 'st',
  env: NodeJS.ProcessEnv = process.env,
  searchDir: string = DIST_WASM_DIR,
): boolean {
  const available = hasWasmEngine(variant, searchDir);
  if (!available && isEngineRequired(env)) {
    const filename = wasmVariantFilename(variant);
    throw new Error(
      `FB_REQUIRE_ENGINE is set, but ${filename} was not found in ${searchDir} ` +
        `(nor via optional package ${wasmVariantPackageName(variant)}). ` +
        `Build or download the WASM engine before running engine-required tests.`,
    );
  }
  return available;
}

export const HAS_ST_WASM: boolean = assertEngineRequirement('st');
export const HAS_MT_WASM: boolean = hasWasmEngine('mt');

type TestFn = Parameters<typeof it>[1];
type SuiteFn = Parameters<typeof describe>[1];

function createVariantIt(variant: WasmEngineVariant) {
  return (name: string, fn: TestFn, timeout?: number): void => {
    const ok = assertEngineRequirement(variant);
    it.skipIf(!ok)(name, fn, timeout);
  };
}

function createVariantDescribe(variant: WasmEngineVariant) {
  return (name: string, factory: SuiteFn): void => {
    const ok = assertEngineRequirement(variant);
    describe.skipIf(!ok)(name, factory);
  };
}

export const itWithEngine = Object.assign(createVariantIt('st'), {
  st: createVariantIt('st'),
  mt: createVariantIt('mt'),
});

export const describeWithEngine = Object.assign(createVariantDescribe('st'), {
  st: createVariantDescribe('st'),
  mt: createVariantDescribe('mt'),
});
