/**
 * cli-m36-commands.ts – CLI Subcommand `export-delta` for Delta Lake (`_delta_log`)
 * Lakehouse Table Export (`M36 Item 2`).
 */

import type { CliM28Context } from './cli-m28-commands';
import type { ObjectStoreAdapter } from './replication/object-store-wal';
import { createDeltaLakeTable } from './delta-lake';
import type { Row } from './types';

export async function runCliExportDelta(
  ctx: CliM28Context & {
    err: (text: string) => void;
    createFsStore: (dir: string) => ObjectStoreAdapter;
  },
): Promise<number> {
  const { positional, flags, cwd, backend, out, err, openCliDatabase, createFsStore } = ctx;
  const uri = positional[1];
  const sql = positional[2];
  const outDir = typeof flags.get('dir') === 'string' ? String(flags.get('dir')) : '';
  if (!uri || !sql || !outDir) {
    err(
      'Usage: firebird-wasm export-delta <uri> <sql> --dir <warehouseDir> [--table <name>] [--partition-by <col>] [--checkpoint] [--gzip]\n',
    );
    return 1;
  }

  const tableName =
    typeof flags.get('table') === 'string' ? String(flags.get('table')) : 'exported_delta';
  const partitionBy =
    typeof flags.get('partition-by') === 'string'
      ? String(flags.get('partition-by'))
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
  const compression = flags.get('gzip') === true ? 'GZIP' : 'UNCOMPRESSED';

  const managed = await openCliDatabase(uri, { cwd, backend, allowMissing: false });
  try {
    const qRes = await managed.db.query<Row>(sql);
    const fsStore = createFsStore(outDir);
    const delta = await createDeltaLakeTable({
      name: tableName,
      location: tableName,
      store: fsStore,
      catalogDb: managed.db,
      partitionBy,
      compression,
    });
    const commit = await delta.appendRows(qRes.rows);
    if (flags.get('checkpoint') === true) {
      await delta.createCheckpoint();
    }
    out(
      `Exported ${qRes.rows.length} row(s) to Delta Lake version ${commit.version} at ${outDir}/${tableName}/_delta_log\n`,
    );
    return 0;
  } finally {
    await managed.flushAndClose(true);
  }
}
