/**
 * m43-features.test.ts – Verification Suite for M43:
 *   Zero-Copy Vite Bundler Plugin (`firebird-wasm/vite`) & Virtual Worker Entry (`virtual:firebird-wasm/worker`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { itWithEngine } from './helpers/engine';
import {
  RESOLVED_VIRTUAL_WORKER_ID,
  VIRTUAL_WORKER_ID,
  buildVirtualWorkerSource,
  firebirdWasm,
  normalizeAssetDir,
  resolveFirebirdEngineAssets,
  type ViteMiddlewareRequest,
  type ViteMiddlewareResponse,
} from '../vite';

const pkgDir = path.resolve(__dirname, '../..');
const repoDir = path.resolve(pkgDir, '../..');

function collectNonTestTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectNonTestTsFiles(full, acc);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

describe('M43: Zero-Copy Vite Bundler Plugin (firebird-wasm/vite)', () => {
  it('M43 Item 1a: configures Vite optimizeDeps, COOP/COEP headers, external glue resolution, and virtual worker codegen', () => {
    expect(normalizeAssetDir('/wasm/')).toBe('wasm');
    expect(normalizeAssetDir('')).toBe('');

    const plugin = firebirdWasm({
      crossOriginIsolation: true,
      assetDir: 'wasm',
      projectRoot: repoDir,
    });
    expect(plugin.name).toBe('firebird-wasm');
    expect(plugin.enforce).toBe('pre');

    const cfgPatch = plugin.config?.({
      optimizeDeps: { exclude: ['existing-pkg'] },
    });
    expect(cfgPatch?.optimizeDeps?.exclude).toEqual(
      expect.arrayContaining([
        'existing-pkg',
        'firebird-wasm',
        'firebird-wasm-engine-st',
        'firebird-wasm-engine-mt',
      ]),
    );
    expect(cfgPatch?.server?.headers).toMatchObject({
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    });
    expect(cfgPatch?.preview?.headers).toMatchObject({
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    });

    // Virtual worker & Node glue externalization
    expect(plugin.resolveId?.(VIRTUAL_WORKER_ID)).toBe(RESOLVED_VIRTUAL_WORKER_ID);
    expect(
      plugin.resolveId?.('firebird-wasm-engine-st/wasm/firebird-embedded-st.js'),
    ).toEqual({
      id: 'firebird-wasm-engine-st/wasm/firebird-embedded-st.js',
      external: true,
    });

    // Worker sub-plugin registered via `worker.plugins()`
    const workerPlugins = cfgPatch?.worker?.plugins?.() ?? [];
    expect(workerPlugins.some((p) => p.name === 'firebird-wasm:worker')).toBe(true);

    // Virtual worker codegen across absolute, subpath, and relative Vite `base`
    const absSrc = buildVirtualWorkerSource({
      viteBase: '/subpath/',
      assetDir: 'wasm',
      command: 'build',
      hasSt: true,
      hasMt: true,
    });
    expect(absSrc).toContain('"/subpath/wasm/"');
    expect(absSrc).toContain('self.crossOriginIsolated');
    expect(absSrc).toContain("self.name !== 'em-pthread'");
    expect(absSrc).toContain('serveEngine(self, new DirectTransport(__fbOptions))');

    const relBuildSrc = buildVirtualWorkerSource({
      viteBase: './',
      assetDir: 'wasm',
      command: 'build',
      buildAssetsDir: 'assets',
      hasSt: true,
      hasMt: false,
    });
    expect(relBuildSrc).toContain('"../wasm/"');
    expect(relBuildSrc).toContain("'firebird-embedded-st.js'");
  });

  itWithEngine(
    'M43 Item 1b: resolves real engine binaries, serves them over dev/preview middleware with CORP headers, and emits Rollup assets',
    () => {
      const assets = resolveFirebirdEngineAssets({
        projectRoot: repoDir,
        variants: 'st',
      });
      expect(assets.map((a) => a.fileName)).toEqual([
        'firebird-embedded-st.js',
        'firebird-embedded-st.wasm',
      ]);

      const plugin = firebirdWasm({
        projectRoot: repoDir,
        variants: 'st',
        assetDir: 'wasm',
      });
      plugin.configResolved?.({
        root: repoDir,
        base: '/',
        command: 'serve',
      });

      // Verify virtual worker loader against resolved artifacts
      const loadedCode = plugin.load?.(RESOLVED_VIRTUAL_WORKER_ID);
      expect(loadedCode).toContain("importScripts(__fbBase + __fbGlue)");

      // Verify Connect dev middleware serves `/wasm/firebird-embedded-st.wasm`
      let handler:
        | ((
            req: ViteMiddlewareRequest,
            res: ViteMiddlewareResponse,
            next: () => void,
          ) => void)
        | null = null;
      plugin.configureServer?.({
        middlewares: {
          use(fn) {
            handler = fn;
          },
        },
      });
      expect(handler).not.toBeNull();

      const headers = new Map<string, string | number>();
      let body: Uint8Array | string | undefined;
      let nextCalled = false;
      const res: ViteMiddlewareResponse = {
        statusCode: 0,
        setHeader(k, v) {
          headers.set(k.toLowerCase(), v);
        },
        end(chunk) {
          body = chunk;
        },
      };

      handler!(
        { method: 'GET', url: '/wasm/firebird-embedded-st.wasm?v=1' },
        res,
        () => {
          nextCalled = true;
        },
      );
      expect(nextCalled).toBe(false);
      expect(res.statusCode).toBe(200);
      expect(headers.get('content-type')).toBe('application/wasm');
      expect(headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(body).toBeInstanceOf(Uint8Array);
      expect((body as Uint8Array).byteLength).toBeGreaterThan(1_000_000);

      // Verify Rollup `generateBundle` emits assets under `wasm/`
      const emitted: Array<{ fileName: string; byteLength: number }> = [];
      plugin.generateBundle?.call({
        emitFile(file) {
          emitted.push({ fileName: file.fileName, byteLength: file.source.byteLength });
          return 'ref';
        },
      });
      expect(emitted.map((e) => e.fileName)).toEqual([
        'wasm/firebird-embedded-st.js',
        'wasm/firebird-embedded-st.wasm',
      ]);
    },
  );

  it('M43 Item 2: migrates examples/vite off copy-engine.mjs onto firebird-wasm/vite and keeps all src .ts files < 1,000 lines', () => {
    const viteExDir = path.join(repoDir, 'examples', 'vite');
    expect(fs.existsSync(path.join(viteExDir, 'copy-engine.mjs'))).toBe(false);
    expect(fs.existsSync(path.join(viteExDir, 'src', 'engine-prelude.js'))).toBe(false);

    const viteCfg = fs.readFileSync(path.join(viteExDir, 'vite.config.js'), 'utf8');
    expect(viteCfg).toContain("from 'firebird-wasm/vite'");
    expect(viteCfg).toContain('firebirdWasm(');

    const workerJs = fs.readFileSync(
      path.join(viteExDir, 'src', 'engine-worker.js'),
      'utf8',
    );
    expect(workerJs).toContain("import 'virtual:firebird-wasm/worker'");

    const srcDir = path.join(pkgDir, 'src');
    const offenders: string[] = [];
    for (const file of collectNonTestTsFiles(srcDir)) {
      const lineCount = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
      if (lineCount >= 1000) {
        offenders.push(`${path.relative(pkgDir, file)} (${lineCount} lines)`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
