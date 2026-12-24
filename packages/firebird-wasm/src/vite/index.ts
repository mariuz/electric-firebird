/**
 * firebird-wasm/vite – Zero-copy Vite bundler plugin (`M43`).
 *
 * @stability stable
 *
 * Eliminates custom `copy-engine.mjs` scripts, manual Rollup/Rolldown `external`
 * rules, and two-file Worker prelude boilerplate in Vite applications:
 *
 * 1. Serves `firebird-embedded-st.{js,wasm}` and `firebird-embedded.{js,wasm}`
 *    directly from `node_modules/firebird-wasm-engine-{st,mt}/wasm/` during
 *    `vite dev` and `vite preview` without copying `.wasm` files into `public/`.
 * 2. Emits the engine assets into Vite's output bundle during `vite build`.
 * 3. Provides the `virtual:firebird-wasm/worker` module so a 1-line Worker file
 *    (`import 'virtual:firebird-wasm/worker'`) configures `importScripts`,
 *    `locateFile`, pthread sub-worker safety, and `serveEngine()` automatically.
 * 4. Excludes `firebird-wasm*` from `optimizeDeps` pre-bundling and marks
 *    Node-only Emscripten glue paths external across both Rollup and Rolldown.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

/** Virtual module ID resolved inside Vite Web Worker entries (`import 'virtual:firebird-wasm/worker'`). */
export const VIRTUAL_WORKER_ID = 'virtual:firebird-wasm/worker';

/** Rollup/Vite internal `\0`-prefixed virtual module ID. */
export const RESOLVED_VIRTUAL_WORKER_ID = '\0virtual:firebird-wasm/worker';

/** Which WASM engine binary variants the plugin should serve and emit. */
export type FirebirdViteVariantMode = 'auto' | 'st' | 'mt' | 'both';

/** Options for {@link firebirdWasm} (`firebird-wasm/vite`). */
export interface FirebirdVitePluginOptions {
  /**
   * Which WASM engine variants to serve in dev and emit in production builds:
   * - `'auto'` (default): emit every installed variant (`firebird-wasm-engine-st`
   *   plus `firebird-wasm-engine-mt` when installed) and auto-select the threaded
   *   engine at runtime when `self.crossOriginIsolated === true`.
   * - `'st'`: single-threaded engine only (`firebird-embedded-st.{js,wasm}`, no COOP/COEP needed).
   * - `'mt'`: multi-threaded engine only (`firebird-embedded.{js,wasm}`, requires COOP/COEP).
   * - `'both'`: require and emit both single-threaded and multi-threaded engines.
   *
   * @default 'auto'
   */
  variants?: FirebirdViteVariantMode;
  /**
   * Subdirectory inside Vite's output / dev URL space where the `.wasm` and
   * Emscripten `.js` glue assets are served and emitted.
   * - `''` (default): root of Vite's `base` (e.g. `/firebird-embedded-st.wasm`).
   * - `'wasm'`: under `/wasm/` (e.g. `/wasm/firebird-embedded-st.wasm`).
   *
   * @default ''
   */
  assetDir?: string;
  /**
   * Automatically attach `Cross-Origin-Opener-Policy: same-origin` and
   * `Cross-Origin-Embedder-Policy` (`'require-corp'` when `true`, or
   * `'credentialless'` when `'credentialless'`) to Vite's `server` and `preview`
   * responses so `SharedArrayBuffer` / `-pthread` works out of the box.
   *
   * Leave `false` (the default) when targeting static hosts without COOP/COEP
   * or when embedding cross-origin iframes/images without CORP headers.
   *
   * @default false
   */
  crossOriginIsolation?: boolean | 'require-corp' | 'credentialless';
  /**
   * Optional explicit project root used to resolve `firebird-wasm-engine-{st,mt}`
   * packages (defaults to Vite's resolved `root` or `process.cwd()`).
   */
  projectRoot?: string;
}

/** Descriptor for a resolved Firebird WASM engine file on disk. */
export interface ResolvedEngineArtifact {
  variant: 'st' | 'mt';
  fileName: string;
  filePath: string;
  mimeType: string;
}

/** Structural subset of an HTTP request passed to Vite's Connect middleware. */
export interface ViteMiddlewareRequest {
  method?: string;
  url?: string;
}

/** Structural subset of an HTTP response passed to Vite's Connect middleware. */
export interface ViteMiddlewareResponse {
  statusCode: number;
  setHeader(name: string, value: string | number): void;
  end(chunk?: Uint8Array | string): void;
}

/** Structural subset of Vite's dev/preview server with Connect `middlewares`. */
export interface ViteServerLike {
  middlewares: {
    use(
      fn: (
        req: ViteMiddlewareRequest,
        res: ViteMiddlewareResponse,
        next: () => void,
      ) => void,
    ): void;
  };
}

/** Structural subset of Vite's `UserConfig` used by `firebirdWasm()`. */
export interface ViteUserConfigLike {
  root?: string;
  base?: string;
  server?: { headers?: Record<string, string> };
  preview?: { headers?: Record<string, string> };
  optimizeDeps?: { exclude?: string[] };
  worker?: { plugins?: () => VitePluginLike[] };
}

/** Structural subset of Vite's `ResolvedConfig`. */
export interface ViteResolvedConfigLike {
  root: string;
  base: string;
  command: 'build' | 'serve';
  build?: { assetsDir?: string };
}

/** Structural Rollup/Vite plugin interface (zero hard peer dependency on a specific Vite major). */
export interface VitePluginLike {
  name: string;
  enforce?: 'pre' | 'post';
  config?: (
    config: ViteUserConfigLike,
  ) => Partial<ViteUserConfigLike> | void;
  configResolved?: (config: ViteResolvedConfigLike) => void;
  resolveId?: (
    id: string,
  ) => string | { id: string; external?: boolean } | null | undefined;
  load?: (id: string) => string | null | undefined;
  configureServer?: (server: ViteServerLike) => void;
  configurePreviewServer?: (server: ViteServerLike) => void;
  generateBundle?: (this: {
    emitFile(emittedFile: {
      type: 'asset';
      fileName: string;
      source: Uint8Array;
    }): string;
  }) => void;
}

const ST_FILES = ['firebird-embedded-st.js', 'firebird-embedded-st.wasm'] as const;
const MT_FILES = ['firebird-embedded.js', 'firebird-embedded.wasm'] as const;
const GLUE_EXTERNAL_RE = /firebird-embedded(?:-st)?\.js$/;

export function normalizeAssetDir(assetDir = ''): string {
  return assetDir.trim().replace(/^\/+|\/+$/g, '');
}

function buildPublicUrlPrefix(viteBase: string, assetDir: string): string {
  const cleanDir = normalizeAssetDir(assetDir);
  const rawBase = (viteBase || '/').trim();
  const baseWithSlash = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  if (!cleanDir) return baseWithSlash;
  return `${baseWithSlash}${cleanDir}/`;
}

function createAnchorRequire(rootDir: string): NodeRequire {
  const pkgAnchor = path.resolve(rootDir, 'package.json');
  return createRequire(pkgAnchor);
}

function tryResolveSingleFile(
  req: NodeRequire,
  pkgName: string,
  fileName: string,
  fallbackWasmDir: string | null,
): string | null {
  try {
    const resolved = req.resolve(`${pkgName}/wasm/${fileName}`);
    if (fs.existsSync(resolved)) return resolved;
  } catch {
    // Fall back to monorepo dist/wasm
  }
  if (fallbackWasmDir) {
    const candidate = path.join(fallbackWasmDir, fileName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Locate the compiled Firebird WASM `.js` glue and `.wasm` binary files from
 * `firebird-wasm-engine-st` / `firebird-wasm-engine-mt` (with automatic
 * fallback to `packages/firebird-wasm/dist/wasm/` in monorepo development).
 */
export function resolveFirebirdEngineAssets(
  options: {
    projectRoot?: string;
    variants?: FirebirdViteVariantMode;
  } = {},
): ResolvedEngineArtifact[] {
  const rootDir = path.resolve(options.projectRoot ?? process.cwd());
  const mode = options.variants ?? 'auto';
  const req = createAnchorRequire(rootDir);

  let fallbackWasmDir: string | null = null;
  try {
    const corePkgPath = req.resolve('firebird-wasm/package.json');
    const candidate = path.join(path.dirname(corePkgPath), 'dist', 'wasm');
    if (fs.existsSync(candidate)) {
      fallbackWasmDir = candidate;
    }
  } catch {
    // Also check relative to process.cwd() when running inside the monorepo root
    const repoCandidate = path.resolve(rootDir, 'packages/firebird-wasm/dist/wasm');
    if (fs.existsSync(repoCandidate)) {
      fallbackWasmDir = repoCandidate;
    }
  }

  const artifacts: ResolvedEngineArtifact[] = [];
  const collectVariant = (
    variant: 'st' | 'mt',
    pkgName: string,
    files: readonly string[],
    required: boolean,
  ): void => {
    const found: ResolvedEngineArtifact[] = [];
    for (const fileName of files) {
      const filePath = tryResolveSingleFile(req, pkgName, fileName, fallbackWasmDir);
      if (!filePath) {
        if (required) {
          throw new Error(
            `[firebird-wasm/vite] Missing ${fileName} from ${pkgName}. Install ${pkgName} (npm install ${pkgName}) or build the WASM engine first.`,
          );
        }
        return;
      }
      found.push({
        variant,
        fileName,
        filePath,
        mimeType: fileName.endsWith('.wasm')
          ? 'application/wasm'
          : 'text/javascript; charset=utf-8',
      });
    }
    artifacts.push(...found);
  };

  if (mode === 'st') {
    collectVariant('st', 'firebird-wasm-engine-st', ST_FILES, true);
  } else if (mode === 'mt') {
    collectVariant('mt', 'firebird-wasm-engine-mt', MT_FILES, true);
  } else if (mode === 'both') {
    collectVariant('st', 'firebird-wasm-engine-st', ST_FILES, true);
    collectVariant('mt', 'firebird-wasm-engine-mt', MT_FILES, true);
  } else {
    // 'auto': collect whatever is installed, requiring at least one complete engine
    collectVariant('st', 'firebird-wasm-engine-st', ST_FILES, false);
    collectVariant('mt', 'firebird-wasm-engine-mt', MT_FILES, false);
    if (artifacts.length === 0) {
      throw new Error(
        '[firebird-wasm/vite] Neither firebird-wasm-engine-st nor firebird-wasm-engine-mt could be resolved. Install firebird-wasm-engine-st (or run npm run build:wasm).',
      );
    }
  }

  return artifacts;
}

/**
 * Generate the ESM source code for `virtual:firebird-wasm/worker`.
 */
export function buildVirtualWorkerSource(params: {
  viteBase: string;
  assetDir: string;
  command: 'build' | 'serve';
  buildAssetsDir?: string;
  hasSt: boolean;
  hasMt: boolean;
}): string {
  const { viteBase, assetDir, command, buildAssetsDir = 'assets', hasSt, hasMt } = params;
  const cleanAssetDir = normalizeAssetDir(assetDir);
  const trimmedBase = (viteBase || '/').trim();
  const isRelativeBase = trimmedBase === '' || trimmedBase.startsWith('.');

  let baseExpr: string;
  if (!isRelativeBase) {
    const publicPrefix = buildPublicUrlPrefix(trimmedBase, cleanAssetDir);
    baseExpr = `new URL(${JSON.stringify(publicPrefix)}, self.location.origin).href`;
  } else if (command === 'serve') {
    const devPrefix = buildPublicUrlPrefix('/', cleanAssetDir);
    baseExpr = `new URL(${JSON.stringify(devPrefix)}, self.location.origin).href`;
  } else {
    // Relative Vite build (`base: './'`): worker bundle sits inside `<outDir>/<buildAssetsDir>/`
    const depth = buildAssetsDir.split('/').filter(Boolean).length;
    const up = '../'.repeat(Math.max(1, depth)) || './';
    const relPrefix = cleanAssetDir ? `${up}${cleanAssetDir}/` : up;
    baseExpr = `new URL(${JSON.stringify(relPrefix)}, self.location.href).href`;
  }

  const glueExpr =
    hasSt && hasMt
      ? "self.crossOriginIsolated ? 'firebird-embedded.js' : 'firebird-embedded-st.js'"
      : hasMt
        ? "'firebird-embedded.js'"
        : "'firebird-embedded-st.js'";

  return [
    "import { DirectTransport, serveEngine } from 'firebird-wasm/browser';",
    '',
    `const __fbBase = ${baseExpr};`,
    `const __fbGlue = ${glueExpr};`,
    'importScripts(__fbBase + __fbGlue);',
    "if (self.name !== 'em-pthread') {",
    '  const __fbOptions = {',
    '    locateFile: (file) => __fbBase + file,',
    '  };',
    '  self.FIREBIRD_WORKER_OPTIONS = __fbOptions;',
    '  serveEngine(self, new DirectTransport(__fbOptions));',
    '}',
    '',
  ].join('\n');
}

function attachEngineAssetMiddleware(
  server: ViteServerLike,
  getArtifacts: () => ResolvedEngineArtifact[],
  getPublicPrefix: () => string,
): void {
  server.middlewares.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    const rawUrl = req.url ?? '/';
    const pathname = decodeURIComponent(rawUrl.split('?')[0] ?? '/');
    const prefix = getPublicPrefix();
    const normalizedPrefix = prefix.startsWith('/') ? prefix : `/${prefix}`;

    if (!pathname.startsWith(normalizedPrefix)) {
      next();
      return;
    }
    const requestedFile = pathname.slice(normalizedPrefix.length);
    if (!requestedFile || requestedFile.includes('/')) {
      next();
      return;
    }

    const match = getArtifacts().find((a) => a.fileName === requestedFile);
    if (!match || !fs.existsSync(match.filePath)) {
      next();
      return;
    }

    const bytes = fs.readFileSync(match.filePath);
    res.statusCode = 200;
    res.setHeader('Content-Type', match.mimeType);
    res.setHeader('Content-Length', bytes.byteLength);
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(req.method === 'HEAD' ? undefined : bytes);
  });
}

/**
 * Create the `firebird-wasm` zero-copy Vite plugin (`M43`).
 *
 * @example
 * ```ts
 * // vite.config.ts
 * import { defineConfig } from 'vite';
 * import { firebirdWasm } from 'firebird-wasm/vite';
 *
 * export default defineConfig({
 *   plugins: [firebirdWasm()],
 * });
 * ```
 *
 * ```ts
 * // src/engine-worker.ts
 * import 'virtual:firebird-wasm/worker';
 * ```
 */
export function firebirdWasm(
  options: FirebirdVitePluginOptions = {},
): VitePluginLike {
  const assetDir = normalizeAssetDir(options.assetDir ?? '');
  let resolvedRoot = options.projectRoot ?? process.cwd();
  let resolvedBase = '/';
  let resolvedCommand: 'build' | 'serve' = 'serve';
  let resolvedBuildAssetsDir = 'assets';
  let cachedArtifacts: ResolvedEngineArtifact[] | null = null;

  const getArtifacts = (): ResolvedEngineArtifact[] => {
    if (!cachedArtifacts) {
      cachedArtifacts = resolveFirebirdEngineAssets({
        projectRoot: options.projectRoot ?? resolvedRoot,
        variants: options.variants ?? 'auto',
      });
    }
    return cachedArtifacts;
  };

  const resolveVirtualAndExternal = (
    id: string,
  ): string | { id: string; external?: boolean } | null => {
    if (id === VIRTUAL_WORKER_ID) {
      return RESOLVED_VIRTUAL_WORKER_ID;
    }
    if (GLUE_EXTERNAL_RE.test(id)) {
      return { id, external: true };
    }
    return null;
  };

  const loadVirtualWorker = (id: string): string | null => {
    if (id !== RESOLVED_VIRTUAL_WORKER_ID) return null;
    const artifacts = getArtifacts();
    const hasSt = artifacts.some((a) => a.variant === 'st');
    const hasMt = artifacts.some((a) => a.variant === 'mt');
    return buildVirtualWorkerSource({
      viteBase: resolvedBase,
      assetDir,
      command: resolvedCommand,
      buildAssetsDir: resolvedBuildAssetsDir,
      hasSt,
      hasMt,
    });
  };

  const createWorkerSubPlugin = (): VitePluginLike => ({
    name: 'firebird-wasm:worker',
    enforce: 'pre',
    resolveId: resolveVirtualAndExternal,
    load: loadVirtualWorker,
  });

  return {
    name: 'firebird-wasm',
    enforce: 'pre',

    config(userConfig) {
      const prevWorkerPlugins = userConfig.worker?.plugins;
      const prevExclude = userConfig.optimizeDeps?.exclude ?? [];
      const excludeSet = new Set([
        ...prevExclude,
        'firebird-wasm',
        'firebird-wasm-engine-st',
        'firebird-wasm-engine-mt',
      ]);

      const patch: Partial<ViteUserConfigLike> = {
        optimizeDeps: {
          exclude: [...excludeSet],
        },
        worker: {
          plugins: () => [
            ...(typeof prevWorkerPlugins === 'function' ? prevWorkerPlugins() : []),
            createWorkerSubPlugin(),
          ],
        },
      };

      if (options.crossOriginIsolation) {
        const coep =
          options.crossOriginIsolation === 'credentialless'
            ? 'credentialless'
            : 'require-corp';
        const isolationHeaders = {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': coep,
        };
        patch.server = {
          headers: { ...isolationHeaders, ...(userConfig.server?.headers ?? {}) },
        };
        patch.preview = {
          headers: { ...isolationHeaders, ...(userConfig.preview?.headers ?? {}) },
        };
      }

      return patch;
    },

    configResolved(config) {
      resolvedRoot = config.root || resolvedRoot;
      resolvedBase = config.base || '/';
      resolvedCommand = config.command || 'serve';
      resolvedBuildAssetsDir = config.build?.assetsDir || 'assets';
      cachedArtifacts = null;
    },

    resolveId: resolveVirtualAndExternal,
    load: loadVirtualWorker,

    configureServer(server) {
      attachEngineAssetMiddleware(
        server,
        getArtifacts,
        () => buildPublicUrlPrefix(resolvedBase, assetDir),
      );
    },

    configurePreviewServer(server) {
      attachEngineAssetMiddleware(
        server,
        getArtifacts,
        () => buildPublicUrlPrefix(resolvedBase, assetDir),
      );
    },

    generateBundle() {
      const artifacts = getArtifacts();
      for (const artifact of artifacts) {
        const fileName = assetDir
          ? `${assetDir}/${artifact.fileName}`
          : artifact.fileName;
        this.emitFile({
          type: 'asset',
          fileName,
          source: fs.readFileSync(artifact.filePath),
        });
      }
    },
  };
}

export default firebirdWasm;
