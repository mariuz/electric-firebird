/**
 * cli-m33-commands.ts – CLI Subcommands for Apache Parquet (`export-parquet`,
 * `import-parquet`) & Changelog Inspection (`M33 Item 2`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CliChangelogInspection } from './cli';
import type { CliM28Context } from './cli-m28-commands';
import { exportParquet, loadParquet } from './parquet';

export function runCliInspectChangelog(
  ctx: Pick<CliM28Context, 'positional' | 'flags' | 'cwd' | 'out'> & {
    err: (text: string) => void;
    inspectChangelogBuffer: (bytes: Uint8Array) => CliChangelogInspection;
  },
): number {
  const fileArg = ctx.positional[1];
  if (!fileArg) {
    ctx.err('Usage: firebird-wasm inspect-changelog <file> [--json]\n');
    return 1;
  }
  const absFile = path.resolve(ctx.cwd, fileArg);
  if (!fs.existsSync(absFile)) {
    ctx.err(`Changelog file not found: ${absFile}\n`);
    return 1;
  }
  const raw = fs.readFileSync(absFile);
  const report = ctx.inspectChangelogBuffer(
    new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
  );
  if (ctx.flags.get('json') === true) {
    ctx.out(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    ctx.out(
      [
        `Firebird Changelog Segment: ${path.basename(absFile)}`,
        `  Version      : ${report.version}`,
        `  Sequence     : ${report.sequence}`,
        `  State        : ${report.stateName} (${report.state})`,
        `  Database GUID: ${report.guid}`,
        `  Blocks       : ${report.blockCount}`,
        `  Transactions : ${report.transactions.length > 0 ? report.transactions.join(', ') : '(none)'}`,
        `  Operations   : ${report.totalOperations}`,
        ...Object.entries(report.opcodeCounts).map(([opName, count]) => `    - ${opName}: ${count}`),
        '',
      ].join('\n'),
    );
  }
  return 0;
}

export async function runCliExportParquet(
  ctx: CliM28Context & { err: (text: string) => void },
): Promise<number> {
  const { positional, flags, cwd, backend, out, err, openCliDatabase } = ctx;
  const uri = positional[1];
  const sql = positional[2];
  const outFile = typeof flags.get('out') === 'string' ? String(flags.get('out')) : '';
  if (!uri || !sql || !outFile) {
    err('Usage: firebird-wasm export-parquet <uri> <sql> --out <file.parquet> [--gzip]\n');
    return 1;
  }

  const managed = await openCliDatabase(uri, { cwd, backend, allowMissing: false });
  try {
    const compression = flags.get('gzip') === true ? 'GZIP' : 'UNCOMPRESSED';
    const bytes = await exportParquet(managed.db, sql, [], { compression });
    const absOut = path.resolve(cwd, outFile);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, bytes);
    out(`Exported Parquet (${bytes.byteLength} bytes) -> ${absOut}\n`);
    return 0;
  } finally {
    await managed.flushAndClose(false);
  }
}

export async function runCliImportParquet(
  ctx: CliM28Context & { err: (text: string) => void },
): Promise<number> {
  const { positional, flags, cwd, backend, out, err, openCliDatabase } = ctx;
  const uri = positional[1];
  const tableName = positional[2];
  const inFile = typeof flags.get('in') === 'string' ? String(flags.get('in')) : '';
  if (!uri || !tableName || !inFile) {
    err(
      'Usage: firebird-wasm import-parquet <uri> <table> --in <file.parquet> [--create-table] [--pk <col>]\n',
    );
    return 1;
  }

  const absIn = path.resolve(cwd, inFile);
  if (!fs.existsSync(absIn)) {
    err(`Parquet file not found: ${absIn}\n`);
    return 1;
  }
  const raw = fs.readFileSync(absIn);
  const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const createTable = flags.get('create-table') === true;
  const primaryKey = typeof flags.get('pk') === 'string' ? String(flags.get('pk')) : undefined;

  const managed = await openCliDatabase(uri, { cwd, backend, allowMissing: true });
  try {
    const res = await loadParquet(managed.db, tableName, bytes, {
      createTable,
      primaryKey,
    });
    out(`Imported ${res.insertedRows} Parquet row(s) into "${tableName.toUpperCase()}"\n`);
    return 0;
  } finally {
    await managed.flushAndClose(true);
  }
}
