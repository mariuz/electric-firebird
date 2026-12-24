/**
 * check-api-surface.mjs – API Stability Tiers & TypeScript `.d.ts` Breaking-Change Gate (M39 Item 4).
 *
 * Modes:
 *   - `node scripts/check-api-surface.mjs`           -> verify all `package.json` export subpaths are
 *                                                       classified and compare `stable` `.d.ts` signatures
 *                                                       against `api-surface.snapshot.json`.
 *   - `node scripts/check-api-surface.mjs --write`   -> update `api-surface.snapshot.json` and regenerate
 *                                                       `docs/api-stability.md`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.resolve(pkgDir, '..', '..');
const distDir = path.join(pkgDir, 'dist');
const snapshotPath = path.join(pkgDir, 'api-surface.snapshot.json');
const stabilityDocPath = path.join(repoDir, 'docs', 'api-stability.md');

/**
 * Canonical stability classification for every export subpath of `firebird-wasm`.
 * Adding a new subpath to `package.json` without registering its tier here fails CI.
 */
export const SUBPATH_STABILITY = {
  '.': {
    tier: 'stable',
    importPath: 'firebird-wasm',
    summary: 'Unified Node.js & WASM entry point (`openDatabase`, `FirebirdLite`, `FirebirdBrowser`, `FirebirdError`).',
  },
  './browser': {
    tier: 'stable',
    importPath: 'firebird-wasm/browser',
    summary: 'Browser/Worker WASM entry point (`FirebirdBrowser`, `DirectTransport`, `WorkerTransport`, `IndexedDBVFS`, `OPFSVFS`).',
  },
  './browser/worker-entry': {
    tier: 'stable',
    importPath: 'firebird-wasm/browser/worker-entry',
    summary: 'Dedicated Web Worker engine runtime entry point (`serveEngine`).',
  },
  './react': {
    tier: 'stable',
    importPath: 'firebird-wasm/react',
    summary: 'React provider & reactive hooks (`FirebirdProvider`, `useLiveQuery`, `useTable`, `useOptimisticMutation`).',
  },
  './vue': {
    tier: 'stable',
    importPath: 'firebird-wasm/vue',
    summary: 'Vue 3 plugin & reactive composables (`provideFirebird`, `useLiveQuery`, `useTable`).',
  },
  './svelte': {
    tier: 'stable',
    importPath: 'firebird-wasm/svelte',
    summary: 'Svelte 4/5 stores & rune-ready reactive queries (`setFirebirdContext`, `createLiveQuery`).',
  },
  './solid': {
    tier: 'stable',
    importPath: 'firebird-wasm/solid',
    summary: 'SolidJS context & signal-backed reactive queries (`setFirebirdContext`, `createLiveQuery`).',
  },
  './kysely': {
    tier: 'stable',
    importPath: 'firebird-wasm/kysely',
    summary: 'Kysely SQL query-builder dialect & TypeScript schema codegen (`FirebirdDialect`, `generateKyselyTypes`).',
  },
  './drizzle': {
    tier: 'stable',
    importPath: 'firebird-wasm/drizzle',
    summary: 'Drizzle ORM query builder & Firebird schema codegen (`drizzle`, `firebirdTable`, `generateDrizzleSchema`).',
  },
  './electric': {
    tier: 'stable',
    importPath: 'firebird-wasm/electric',
    summary: 'ElectricSQL `/v1/shape` sync client, write queue, and atomic multi-shape barriers (`syncShapeToTable`, `createWriteQueue`).',
  },
  './replication': {
    tier: 'stable',
    importPath: 'firebird-wasm/replication',
    summary: 'Logical (`FB_REPL_JOURNAL$`) & native `"FBCHANGELOG\\0"` replication, `syncDatabases`, S3/R2 WAL PITR, and JWT RLS.',
  },
  './columnar': {
    tier: 'stable',
    importPath: 'firebird-wasm/columnar',
    summary: 'Zero-copy `FBR\\x01` columnar decode, Apache Arrow IPC V5 codecs, and CSV/NDJSON stream converters.',
  },
  './schema': {
    tier: 'stable',
    importPath: 'firebird-wasm/schema',
    summary: 'Standard Schema v1 (`Zod` / `Valibot` / `ArkType`) runtime SQL result validation & typed query helpers.',
  },
  './cli': {
    tier: 'stable',
    importPath: 'firebird-wasm/cli',
    summary: 'Programmatic `npx firebird-wasm` CLI runner & replication server (`runCli`, `startCliReplicationServer`).',
  },
  './vite': {
    tier: 'stable',
    importPath: 'firebird-wasm/vite',
    summary: 'Zero-copy Vite bundler plugin (`firebirdWasm`, `virtual:firebird-wasm/worker`) for automatic WASM & Worker asset serving.',
  },
  './electric-server': {
    tier: 'beta',
    importPath: 'firebird-wasm/electric-server',
    summary: 'Firebird-backed ElectricSQL `/v1/shape` & `/v1/ingest` server (`createFirebirdShapeServer`, `createWasmShapeServer`).',
  },
  './tanstack': {
    tier: 'beta',
    importPath: 'firebird-wasm/tanstack',
    summary: 'TanStack Query v5 reactive query options & event invalidation helpers.',
  },
  './tanstack-db': {
    tier: 'beta',
    importPath: 'firebird-wasm/tanstack-db',
    summary: 'TanStack DB sync collections, differential live joins, and optimistic mutations.',
  },
  './vector': {
    tier: 'beta',
    importPath: 'firebird-wasm/vector',
    summary: 'Dense, `HALFVEC`, `SPARSEVEC`, `ColBERT`, `PQ`, `BITVEC`, `RaBitQ`, `HNSW`, `DiskANN`, and `GraphRAG` search.',
  },
  './fts': {
    tier: 'beta',
    importPath: 'firebird-wasm/fts',
    summary: 'Okapi BM25 full-text search, Porter stemmer UDRs, and Reciprocal Rank Fusion (`hybridSearch`).',
  },
  './parquet': {
    tier: 'beta',
    importPath: 'firebird-wasm/parquet',
    summary: 'Zero-dependency Apache Parquet (`PAR1`) columnar writer & predicate-pushdown reader (`writeParquet`, `readParquet`).',
  },
  './pgwire': {
    tier: 'beta',
    importPath: 'firebird-wasm/pgwire',
    summary: 'PostgreSQL v3 wire-protocol server (`SCRAM-SHA-256`, TLS, `COPY`, `LISTEN`/`NOTIFY`, `pgoutput`, `createPgWirePooler`).',
  },
  './repl': {
    tier: 'beta',
    importPath: 'firebird-wasm/repl',
    summary: '`<firebird-repl>` Web Component SQL console with 7 interactive inspector tabs.',
  },
  './prisma': {
    tier: 'beta',
    importPath: 'firebird-wasm/prisma',
    summary: 'Prisma Driver Adapter (`PrismaFirebirdAdapter`) & Prisma schema introspection.',
  },
  './knex': {
    tier: 'beta',
    importPath: 'firebird-wasm/knex',
    summary: 'Knex.js Firebird query-builder & schema-builder dialect (`createFirebirdKnexClient`).',
  },
  './rxdb': {
    tier: 'beta',
    importPath: 'firebird-wasm/rxdb',
    summary: 'RxDB `RxStorage` plugin backed by embedded Firebird (`getRxStorageFirebird`).',
  },
  './typeorm': {
    tier: 'experimental',
    importPath: 'firebird-wasm/typeorm',
    summary: 'TypeORM-compatible DataSource, Repository & decorator query runner over Firebird.',
  },
  './sequelize': {
    tier: 'experimental',
    importPath: 'firebird-wasm/sequelize',
    summary: 'Sequelize-compatible Model & QueryInterface adapter over Firebird.',
  },
  './mikro-orm': {
    tier: 'experimental',
    importPath: 'firebird-wasm/mikro-orm',
    summary: 'MikroORM Identity-Map `EntityManager` & `UnitOfWork` driver over Firebird.',
  },
  './replicache': {
    tier: 'experimental',
    importPath: 'firebird-wasm/replicache',
    summary: 'Replicache Push/Pull v1 sync adapter (`createFirebirdReplicacheAdapter`).',
  },
};

function classifySymbolFlags(flags) {
  if (flags & ts.SymbolFlags.Function) return 'function';
  if (flags & ts.SymbolFlags.Class) return 'class';
  if (flags & ts.SymbolFlags.Enum) return 'enum';
  if (flags & ts.SymbolFlags.Variable) return 'variable';
  if (flags & ts.SymbolFlags.Interface) return 'interface';
  if (flags & ts.SymbolFlags.TypeAlias) return 'type';
  if (flags & ts.SymbolFlags.Module) return 'namespace';
  return 'symbol';
}

function normalizeTypeText(raw) {
  const distNorm = distDir.replace(/\\/g, '/');
  const pkgNorm = pkgDir.replace(/\\/g, '/');
  const repoNorm = repoDir.replace(/\\/g, '/');
  return raw
    .replace(/\\/g, '/')
    .replaceAll(distNorm + '/', './')
    .replaceAll(pkgNorm + '/', './')
    .replaceAll(repoNorm + '/', './')
    .replace(/import\("[^"]*\/node_modules\/([^"]+)"\)/g, 'import("$1")')
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeExportedSymbol(checker, sym, sourceFile) {
  const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
  const effective = target && target.name !== 'unknown' ? target : sym;
  const kind = classifySymbolFlags(effective.flags);
  const decl = effective.valueDeclaration ?? effective.declarations?.[0];

  if (
    kind === 'function' ||
    kind === 'variable' ||
    kind === 'enum'
  ) {
    const t = decl
      ? checker.getTypeOfSymbolAtLocation(effective, decl)
      : checker.getDeclaredTypeOfSymbol(effective);
    const sig = normalizeTypeText(
      checker.typeToString(
        t,
        sourceFile,
        ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
      ),
    );
    return { kind, signature: sig };
  }

  if (kind === 'class' || kind === 'interface') {
    const declaredType = checker.getDeclaredTypeOfSymbol(effective);
    const props = checker
      .getPropertiesOfType(declaredType)
      .map((p) => p.getName())
      .filter((n) => !n.startsWith('__@'))
      .sort();
    return { kind, members: props };
  }

  const declaredType = checker.getDeclaredTypeOfSymbol(effective);
  const sig = normalizeTypeText(
    checker.typeToString(
      declaredType,
      sourceFile,
      ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
    ),
  );
  return { kind, signature: sig };
}

export function extractCurrentApiSurface() {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const exportMap = pkgJson.exports ?? {};
  const problems = [];

  const exportKeys = Object.keys(exportMap).filter((k) => k !== './package.json');
  for (const key of exportKeys) {
    if (!SUBPATH_STABILITY[key]) {
      problems.push(
        `package.json export "${key}" has no stability tier in scripts/check-api-surface.mjs`,
      );
    }
  }
  for (const key of Object.keys(SUBPATH_STABILITY)) {
    if (!exportMap[key]) {
      problems.push(
        `SUBPATH_STABILITY entry "${key}" is missing from package.json "exports"`,
      );
    }
  }

  const dtsEntries = [];
  const keyByDtsPath = new Map();
  for (const key of exportKeys) {
    const target = exportMap[key];
    const typesRel = typeof target === 'object' && target !== null ? target.types : null;
    if (!typesRel) {
      problems.push(`package.json export "${key}" is missing a "types" declaration path`);
      continue;
    }
    const abs = path.resolve(pkgDir, typesRel);
    if (!fs.existsSync(abs)) {
      problems.push(`missing declaration file ${typesRel} for "${key}" — run \`npm run build\``);
      continue;
    }
    dtsEntries.push(abs);
    keyByDtsPath.set(path.normalize(abs), key);
  }

  if (problems.length > 0) {
    return { ok: false, problems, surface: null };
  }

  const program = ts.createProgram(dtsEntries, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    strict: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();

  const subpaths = {};
  for (const abs of dtsEntries) {
    const key = keyByDtsPath.get(path.normalize(abs));
    const meta = SUBPATH_STABILITY[key];
    const sf = program.getSourceFile(abs);
    const modSym = sf ? checker.getSymbolAtLocation(sf) : undefined;
    const exportsList = modSym ? checker.getExportsOfModule(modSym) : [];
    const sorted = [...exportsList].sort((a, b) => a.getName().localeCompare(b.getName()));

    const symbols = {};
    for (const sym of sorted) {
      const name = sym.getName();
      if (meta.tier === 'stable') {
        symbols[name] = summarizeExportedSymbol(checker, sym, sf);
      } else {
        const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
        const effective = target && target.name !== 'unknown' ? target : sym;
        symbols[name] = { kind: classifySymbolFlags(effective.flags) };
      }
    }

    subpaths[key] = {
      importPath: meta.importPath,
      tier: meta.tier,
      exportCount: sorted.length,
      exports: symbols,
    };
  }

  return {
    ok: true,
    problems: [],
    surface: {
      schemaVersion: 1,
      subpaths,
    },
  };
}

function renderStabilityMarkdown(surface) {
  const rows = Object.entries(SUBPATH_STABILITY).map(([key, meta]) => {
    const count = surface.subpaths[key]?.exportCount ?? 0;
    const badge =
      meta.tier === 'stable'
        ? '**Stable**'
        : meta.tier === 'beta'
          ? 'Beta'
          : '*Experimental*';
    return `| \`${meta.importPath}\` | ${badge} | ${count} | ${meta.summary} |`;
  });

  const stableCount = Object.values(SUBPATH_STABILITY).filter((m) => m.tier === 'stable').length;
  const betaCount = Object.values(SUBPATH_STABILITY).filter((m) => m.tier === 'beta').length;
  const expCount = Object.values(SUBPATH_STABILITY).filter((m) => m.tier === 'experimental').length;

  return `# API Stability Tiers & Deprecation Policy

\`firebird-wasm\` exposes **${Object.keys(SUBPATH_STABILITY).length} tree-shakeable export subpaths** classified into three explicit stability tiers as the project prepares for \`1.0\`:

| Tier | Subpaths | SemVer & Compatibility Contract |
|------|----------|---------------------------------|
| **Stable** | ${stableCount} | Locked public signatures enforced in CI via \`api-surface.snapshot.json\`. No exported symbol may be removed or narrowed without a major version increment. |
| **Beta** | ${betaCount} | Production-tested subsystems whose options or edge signatures may still gain minor refinements; breaking changes follow the deprecation policy below. |
| **Experimental** | ${expCount} | Adapters tracking fast-moving third-party ORM or sync protocols; signatures may evolve between minor \`0.x\` / \`1.x\` releases with release-note callouts. |

---

## Deprecation Policy

1. **Advance Notice**: Before any **Stable** or **Beta** symbol is removed or incompatibly changed, it is marked with a \`@deprecated\` TSDoc annotation naming its replacement and emits a one-time runtime deprecation warning for **at least one minor release**.
2. **Changelog Accounting**: Every release records newly deprecated APIs under a dedicated \`### Deprecated\` heading in [CHANGELOG.md](../CHANGELOG.md).
3. **Automated CI Gate**: \`npm run check:api -w packages/firebird-wasm\` (executed in \`CI\` and \`prepublishOnly\`) parses all generated TypeScript \`.d.ts\` entry points with the TypeScript Compiler API and fails the build if:
   - Any \`package.json\` export subpath lacks a registered stability tier;
   - Any **Stable** export is removed, changes symbol kind, or changes its type signature/member set relative to [\`api-surface.snapshot.json\`](../packages/firebird-wasm/api-surface.snapshot.json); or
   - Intentional additive exports on a **Stable** subpath have not yet been recorded via \`npm run update:api -w packages/firebird-wasm\`.

---

## Subpath Stability Matrix

| Subpath Import | Stability Tier | Exported Symbols | Purpose |
|----------------|----------------|------------------|---------|
${rows.join('\n')}
`;
}

export async function checkApiSurface({ write = false, quiet = false } = {}) {
  const extracted = extractCurrentApiSurface();
  if (!extracted.ok || !extracted.surface) {
    return { ok: false, problems: extracted.problems };
  }

  if (write) {
    fs.writeFileSync(
      snapshotPath,
      JSON.stringify(extracted.surface, null, 2) + '\n',
      'utf8',
    );
    fs.writeFileSync(stabilityDocPath, renderStabilityMarkdown(extracted.surface), 'utf8');
    if (!quiet) {
      console.log(
        `api-surface: wrote ${path.relative(repoDir, snapshotPath)} and ${path.relative(repoDir, stabilityDocPath)}`,
      );
    }
    return { ok: true, problems: [] };
  }

  if (!fs.existsSync(snapshotPath)) {
    return {
      ok: false,
      problems: [
        `missing ${path.relative(pkgDir, snapshotPath)} — run \`npm run update:api -w packages/firebird-wasm\``,
      ],
    };
  }

  const baseline = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const problems = [];

  for (const [key, currentSub] of Object.entries(extracted.surface.subpaths)) {
    const baseSub = baseline.subpaths?.[key];
    if (!baseSub) {
      problems.push(
        `subpath "${key}" (${currentSub.importPath}) is not recorded in api-surface.snapshot.json — run \`npm run update:api -w packages/firebird-wasm\``,
      );
      continue;
    }

    if (currentSub.tier !== baseSub.tier) {
      problems.push(
        `subpath "${key}" changed tier from "${baseSub.tier}" to "${currentSub.tier}" without updating snapshot`,
      );
    }

    if (currentSub.tier !== 'stable') continue;

    const baseExports = baseSub.exports ?? {};
    const currExports = currentSub.exports ?? {};

    for (const [symName, baseMeta] of Object.entries(baseExports)) {
      const currMeta = currExports[symName];
      if (!currMeta) {
        problems.push(
          `BREAKING (${currentSub.importPath}): stable export "${symName}" (${baseMeta.kind}) was removed`,
        );
        continue;
      }
      if (currMeta.kind !== baseMeta.kind) {
        problems.push(
          `BREAKING (${currentSub.importPath}): stable export "${symName}" changed kind from ${baseMeta.kind} to ${currMeta.kind}`,
        );
        continue;
      }
      if (baseMeta.members || currMeta.members) {
        const missingMembers = (baseMeta.members ?? []).filter(
          (m) => !(currMeta.members ?? []).includes(m),
        );
        if (missingMembers.length > 0) {
          problems.push(
            `BREAKING (${currentSub.importPath}): stable ${baseMeta.kind} "${symName}" lost member(s): ${missingMembers.join(', ')}`,
          );
        }
        const addedMembers = (currMeta.members ?? []).filter(
          (m) => !(baseMeta.members ?? []).includes(m),
        );
        if (addedMembers.length > 0) {
          problems.push(
            `ADDITIVE (${currentSub.importPath}): stable ${baseMeta.kind} "${symName}" gained member(s) [${addedMembers.join(', ')}] — run \`npm run update:api -w packages/firebird-wasm\` to record`,
          );
        }
      } else if (currMeta.signature !== baseMeta.signature) {
        problems.push(
          `BREAKING (${currentSub.importPath}): stable ${baseMeta.kind} "${symName}" changed signature\n    expected: ${baseMeta.signature}\n    actual:   ${currMeta.signature}`,
        );
      }
    }

    for (const symName of Object.keys(currExports)) {
      if (!baseExports[symName]) {
        problems.push(
          `ADDITIVE (${currentSub.importPath}): new stable export "${symName}" (${currExports[symName].kind}) — run \`npm run update:api -w packages/firebird-wasm\` to record`,
        );
      }
    }
  }

  if (!quiet && problems.length === 0) {
    const stableSubpaths = Object.values(extracted.surface.subpaths).filter(
      (s) => s.tier === 'stable',
    );
    const totalStableSymbols = stableSubpaths.reduce((n, s) => n + s.exportCount, 0);
    console.log(
      `api-surface: verified ${Object.keys(extracted.surface.subpaths).length} subpaths (${stableSubpaths.length} stable, ${totalStableSymbols} locked symbols) — 0 breaking changes`,
    );
  }

  return { ok: problems.length === 0, problems };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const write = process.argv.includes('--write');
  const res = await checkApiSurface({ write });
  if (!res.ok) {
    console.error('\nAPI surface check failed:\n');
    for (const p of res.problems) console.error(`  • ${p}`);
    process.exit(1);
  }
}
