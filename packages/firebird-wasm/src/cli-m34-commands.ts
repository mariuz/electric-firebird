/**
 * cli-m34-commands.ts – CLI Subcommand `export-iceberg` for Apache Iceberg v2
 * Lakehouse Table Export (`M34 Item 1`).
 */

import type { CliM28Context } from './cli-m28-commands';
import type { ObjectStoreAdapter } from './replication/object-store-wal';
import { createIcebergTable } from './iceberg';
import type { Row } from './types';

export async function runCliExportIceberg(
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
      'Usage: firebird-wasm export-iceberg <uri> <sql> --dir <warehouseDir> [--table <name>] [--partition-by <col>] [--gzip]\n',
    );
    return 1;
  }

  const tableName = typeof flags.get('table') === 'string' ? String(flags.get('table')) : 'exported_table';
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
    const table = await createIcebergTable({
      name: tableName,
      location: tableName,
      store: fsStore,
      catalogDb: managed.db,
      partitionBy,
      compression,
    });
    const snap = await table.appendRows(qRes.rows);
    out(
      `Exported ${qRes.rows.length} row(s) to Apache Iceberg v2 snapshot #${snap['snapshot-id']} at ${outDir}/${tableName}\n`,
    );
    return 0;
  } finally {
    await managed.flushAndClose(true);
  }
}
