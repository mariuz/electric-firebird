/**
 * foreign-data-wrapper.ts – PostgreSQL SQL/MED Foreign Data Wrappers
 * (`CREATE SERVER`, `CREATE FOREIGN TABLE`, `createForeignDataWrapper`,
 * `FB_FDW_SERVERS$`, `FB_FDW_TABLES$`) with `WHERE` & Column Projection Pushdown (`M37 Item 5`).
 */

import { createDeltaLakeTable } from './delta-lake';
import { createIcebergTable } from './iceberg';
import { readParquet, type ParquetRowGroupFilter } from './parquet';
import type { ObjectStoreAdapter } from './replication/object-store-wal';
import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_FDW_SERVERS_TABLE = 'FB_FDW_SERVERS$';
export const DEFAULT_FDW_TABLES_TABLE = 'FB_FDW_TABLES$';

export type FdwWrapperKind = 'rest_fdw' | 'csv_fdw' | 'parquet_fdw' | 'iceberg_fdw' | 'delta_fdw';

export interface FdwDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface FdwColumnSpec {
  readonly name: string;
  readonly type: string;
}

export interface PersistedFdwServerInfo {
  readonly serverName: string;
  readonly wrapper: FdwWrapperKind;
  readonly options: Record<string, string>;
  readonly createdAt: string;
}

export interface PersistedForeignTableInfo {
  readonly tableName: string;
  readonly serverName: string;
  readonly wrapper: FdwWrapperKind;
  readonly columns: readonly FdwColumnSpec[];
  readonly options: Record<string, string>;
  readonly createdAt: string;
}

export interface FdwPushdownPlan {
  readonly foreignTable: string;
  readonly wrapper: FdwWrapperKind;
  readonly pushedColumns: readonly string[] | null;
  readonly pushedFilter: ParquetRowGroupFilter | null;
  readonly pushedLimit: number | null;
  readonly remoteRowsFetched: number;
}

export interface CreateForeignDataWrapperOptions {
  readonly serversTable?: string;
  readonly tablesTable?: string;
  readonly objectStore?: ObjectStoreAdapter;
  readonly fetch?: typeof globalThis.fetch;
  readonly inlineFiles?: Readonly<Record<string, string | Uint8Array>>;
}

export interface ForeignDataWrapperHandle {
  readonly serversTable: string;
  readonly tablesTable: string;
  readonly lastPushdownPlan: FdwPushdownPlan | null;
  createServer(input: {
    readonly name: string;
    readonly wrapper: FdwWrapperKind;
    readonly options?: Record<string, string>;
  }): Promise<PersistedFdwServerInfo>;
  createForeignTable(input: {
    readonly name: string;
    readonly serverName: string;
    readonly columns: readonly FdwColumnSpec[];
    readonly options?: Record<string, string>;
  }): Promise<PersistedForeignTableInfo>;
  executeDdl(sql: string): Promise<PersistedFdwServerInfo | PersistedForeignTableInfo>;
  query<T extends Row = Row>(
    sql: string,
    params?: QueryParams,
  ): Promise<QueryResult<T> & { pushdownPlans: readonly FdwPushdownPlan[] }>;
  listServers(): Promise<PersistedFdwServerInfo[]>;
  listForeignTables(): Promise<PersistedForeignTableInfo[]>;
}

const textDec = new TextDecoder();

function readCol(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const u = col.toUpperCase();
  if (u in row) return row[u];
  return row[col.toLowerCase()];
}

function safeIdent(name: string): string {
  const cleaned = name.trim().toUpperCase();
  if (!/^[A-Z_][A-Z0-9_$]*$/.test(cleaned)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return cleaned;
}

async function execFdwSql(
  db: FdwDatabaseExecutor,
  sql: string,
  params?: QueryParams,
): Promise<void> {
  if (typeof db.execute === 'function') {
    await db.execute(sql, params);
    return;
  }
  if (typeof db.exec === 'function') {
    await db.exec(sql, params);
    return;
  }
  await db.query(sql, params);
}

function parseOptionsBlock(raw?: string): Record<string, string> {
  if (!raw) return {};
  const opts: Record<string, string> = {};
  const pairRe = /([A-Za-z_][A-Za-z0-9_-]*)\s+'([^']*)'/g;
  for (let m = pairRe.exec(raw); m !== null; m = pairRe.exec(raw)) {
    opts[m[1]!] = m[2]!;
  }
  return opts;
}

function parseSimpleFilterForTable(
  sql: string,
  tableName: string,
  knownCols: readonly string[],
): ParquetRowGroupFilter | null {
  const whereMatch = /\bWHERE\s+([\s\S]+?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bROWS\b|\bLIMIT\b|$)/i.exec(
    sql,
  );
  if (!whereMatch) return null;
  const whereText = whereMatch[1]!;
  const colSet = new Set(knownCols.map((c) => c.toUpperCase()));

  const cmpRe =
    /(?:([A-Za-z_][A-Za-z0-9_$]*)\.)?"?([A-Za-z_][A-Za-z0-9_$]*)"?\s*(=|>=|>|<=|<)\s*('[^']*'|[-+]?\d+(?:\.\d+)?)/g;
  for (let m = cmpRe.exec(whereText); m !== null; m = cmpRe.exec(whereText)) {
    const qualifier = m[1]?.toUpperCase();
    const col = m[2]!.toUpperCase();
    if (qualifier && qualifier !== tableName && qualifier.length > 2) continue;
    if (!colSet.has(col)) continue;

    const op = m[3] as ParquetRowGroupFilter['op'];
    const rawLit = m[4]!;
    const value: string | number =
      rawLit.startsWith("'") && rawLit.endsWith("'")
        ? rawLit.slice(1, -1)
        : Number(rawLit);
    return { column: col, op, value };
  }
  return null;
}

function parseProjectedColumns(
  sql: string,
  knownCols: readonly string[],
): string[] | null {
  const selMatch = /^SELECT\s+(?:FIRST\s+\d+\s+)?([\s\S]+?)\s+FROM\s+/i.exec(sql.trim());
  if (!selMatch) return null;
  const selPart = selMatch[1]!.trim();
  if (selPart === '*' || selPart.includes('.*')) return null;

  const needed = new Set<string>();
  const upperText = sql.toUpperCase();
  for (const col of knownCols) {
    const uc = col.toUpperCase();
    if (new RegExp(`\\b${uc}\\b`).test(upperText)) {
      needed.add(uc);
    }
  }
  return needed.size > 0 && needed.size < knownCols.length ? [...needed] : null;
}

function parseCsvOrNdjson(text: string): Row[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{')) {
    return trimmed
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Row);
  }
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0]!.split(',').map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',').map((c) => c.trim());
    const obj: Record<string, unknown> = {};
    headers.forEach((h, i) => {
      const raw = cells[i] ?? '';
      const num = Number(raw);
      obj[h] = raw === '' ? null : !Number.isNaN(num) && /^-?\d+(\.\d+)?$/.test(raw) ? num : raw;
    });
    return obj;
  });
}

function evalRowFilter(row: Row, filter: ParquetRowGroupFilter | null): boolean {
  if (!filter) return true;
  const key = Object.keys(row).find((k) => k.toUpperCase() === filter.column.toUpperCase());
  if (!key) return true;
  const actual = row[key];
  const expected = filter.value;
  if (actual === null || actual === undefined || expected === null) return false;
  if (filter.op === '=') return String(actual) === String(expected);
  if (typeof actual === 'number' && typeof expected === 'number') {
    if (filter.op === '>') return actual > expected;
    if (filter.op === '>=') return actual >= expected;
    if (filter.op === '<') return actual < expected;
    if (filter.op === '<=') return actual <= expected;
  }
  return true;
}

/**
 * Inspect persisted SQL/MED foreign tables registered in `FB_FDW_TABLES$` (`M37 Item 5`).
 */
export async function fetchPersistedForeignTables(
  db: Pick<FdwDatabaseExecutor, 'query'>,
  tablesTable = DEFAULT_FDW_TABLES_TABLE,
): Promise<PersistedForeignTableInfo[]> {
  const tbl = safeIdent(tablesTable);
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tbl],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT * FROM "${tbl}" ORDER BY "TABLE_NAME"`,
  );
  return res.rows.map((r) => ({
    tableName: String(readCol(r, 'TABLE_NAME') ?? ''),
    serverName: String(readCol(r, 'SERVER_NAME') ?? ''),
    wrapper: String(readCol(r, 'WRAPPER_NAME') ?? 'rest_fdw') as FdwWrapperKind,
    columns: JSON.parse(String(readCol(r, 'COLUMNS_JSON') ?? '[]')) as FdwColumnSpec[],
    options: JSON.parse(String(readCol(r, 'OPTIONS_JSON') ?? '{}')) as Record<string, string>,
    createdAt: String(readCol(r, 'CREATED_AT') ?? ''),
  }));
}

/**
 * Create a PostgreSQL SQL/MED Foreign Data Wrapper (`FDW`) hub with pushdown (`M37 Item 5`).
 */
export async function createForeignDataWrapper(
  db: FdwDatabaseExecutor,
  options: CreateForeignDataWrapperOptions = {},
): Promise<ForeignDataWrapperHandle> {
  const serversTable = safeIdent(options.serversTable ?? DEFAULT_FDW_SERVERS_TABLE);
  const tablesTable = safeIdent(options.tablesTable ?? DEFAULT_FDW_TABLES_TABLE);
  const fetchFn = options.fetch ?? globalThis.fetch;
  let lastPushdownPlan: FdwPushdownPlan | null = null;

  const sChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [serversTable],
  );
  if (Number(readCol(sChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execFdwSql(
      db,
      `CREATE TABLE "${serversTable}" (
        "SERVER_NAME" VARCHAR(96) NOT NULL PRIMARY KEY,
        "WRAPPER_NAME" VARCHAR(48) NOT NULL,
        "OPTIONS_JSON" VARCHAR(2048) NOT NULL,
        "CREATED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  const tChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tablesTable],
  );
  if (Number(readCol(tChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execFdwSql(
      db,
      `CREATE TABLE "${tablesTable}" (
        "TABLE_NAME" VARCHAR(63) NOT NULL PRIMARY KEY,
        "SERVER_NAME" VARCHAR(96) NOT NULL,
        "WRAPPER_NAME" VARCHAR(48) NOT NULL,
        "COLUMNS_JSON" BLOB SUB_TYPE TEXT NOT NULL,
        "OPTIONS_JSON" VARCHAR(2048) NOT NULL,
        "CREATED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  const fetchRemoteRows = async (
    ft: PersistedForeignTableInfo,
    srv: PersistedFdwServerInfo,
    pushedCols: string[] | null,
    pushedFilter: ParquetRowGroupFilter | null,
    pushedLimit: number | null,
  ): Promise<Row[]> => {
    const mergedOpts = { ...srv.options, ...ft.options };
    const pathOrUrl = mergedOpts.url ?? mergedOpts.path ?? mergedOpts.location ?? ft.tableName;

    if (ft.wrapper === 'rest_fdw') {
      const base = srv.options.base_url
        ? `${srv.options.base_url.replace(/\/+$/, '')}/${(ft.options.endpoint ?? ft.options.path ?? '').replace(/^\/+/, '')}`
        : pathOrUrl;
      const u = new URL(base, 'http://localhost');
      if (pushedFilter && pushedFilter.op === '=') {
        u.searchParams.set(pushedFilter.column.toLowerCase(), String(pushedFilter.value ?? ''));
      }
      if (pushedCols) {
        u.searchParams.set('select', pushedCols.map((c) => c.toLowerCase()).join(','));
      }
      if (pushedLimit !== null) {
        u.searchParams.set('limit', String(pushedLimit));
      }
      const res = await fetchFn(u.toString());
      const payload = (await res.json()) as Row[] | { data?: Row[]; rows?: Row[] };
      const rows = Array.isArray(payload) ? payload : (payload.data ?? payload.rows ?? []);
      return rows.filter((r) => evalRowFilter(r, pushedFilter));
    }

    if (ft.wrapper === 'csv_fdw') {
      const inline = options.inlineFiles?.[pathOrUrl];
      let text = '';
      if (typeof inline === 'string') text = inline;
      else if (inline instanceof Uint8Array) text = textDec.decode(inline);
      else if (options.objectStore) {
        const b = await options.objectStore.getObject(pathOrUrl);
        if (b) text = textDec.decode(b);
      } else {
        const res = await fetchFn(pathOrUrl);
        text = await res.text();
      }
      return parseCsvOrNdjson(text).filter((r) => evalRowFilter(r, pushedFilter));
    }

    if (ft.wrapper === 'parquet_fdw') {
      const inline = options.inlineFiles?.[pathOrUrl];
      let bytes: Uint8Array | null =
        inline instanceof Uint8Array ? inline : null;
      if (!bytes && options.objectStore) {
        bytes = await options.objectStore.getObject(pathOrUrl);
      }
      if (!bytes) return [];
      const parsed = await readParquet(bytes, {
        ...(pushedCols ? { columns: pushedCols } : {}),
        ...(pushedFilter ? { rowGroupFilter: pushedFilter } : {}),
      });
      return parsed.rows;
    }

    if (ft.wrapper === 'iceberg_fdw') {
      const tbl = await createIcebergTable({
        name: ft.options.table ?? ft.tableName.toLowerCase(),
        location: pathOrUrl,
        store: options.objectStore,
      });
      const snap = await tbl.readSnapshot({
        ...(pushedCols ? { columns: pushedCols } : {}),
        ...(pushedFilter ? { rowGroupFilter: pushedFilter } : {}),
      });
      return snap.rows;
    }

    // `delta_fdw`
    const dl = await createDeltaLakeTable({
      name: ft.options.table ?? ft.tableName.toLowerCase(),
      location: pathOrUrl,
      store: options.objectStore,
    });
    const ver = await dl.readVersion({
      ...(pushedCols ? { columns: pushedCols } : {}),
      ...(pushedFilter ? { rowGroupFilter: pushedFilter } : {}),
    });
    return ver.rows;
  };

  const handle: ForeignDataWrapperHandle = {
    serversTable,
    tablesTable,
    get lastPushdownPlan() {
      return lastPushdownPlan;
    },

    async createServer(input) {
      const serverName = safeIdent(input.name);
      const now = new Date().toISOString();
      const opts = input.options ?? {};
      await execFdwSql(
        db,
        `UPDATE OR INSERT INTO "${serversTable}"
           ("SERVER_NAME", "WRAPPER_NAME", "OPTIONS_JSON", "CREATED_AT")
         VALUES (?, ?, ?, ?)
         MATCHING ("SERVER_NAME")`,
        [serverName, input.wrapper, JSON.stringify(opts), now],
      );
      return { serverName, wrapper: input.wrapper, options: opts, createdAt: now };
    },

    async createForeignTable(input) {
      const tableName = safeIdent(input.name);
      const serverName = safeIdent(input.serverName);
      const servers = await handle.listServers();
      const srv = servers.find((s) => s.serverName === serverName);
      if (!srv) {
        throw new Error(`Foreign server "${serverName}" does not exist`);
      }

      const normCols = input.columns.map((c) => ({
        name: safeIdent(c.name),
        type: c.type.trim().toUpperCase(),
      }));
      const opts = input.options ?? {};
      const now = new Date().toISOString();

      // Create backing staging table in Firebird so arbitrary JOINs, GROUP BY & subqueries execute natively!
      const relChk = await db.query<Record<string, unknown>>(
        'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
        [tableName],
      );
      if (Number(readCol(relChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
        const colDdl = normCols.map((c) => `"${c.name}" ${c.type}`).join(', ');
        await execFdwSql(db, `CREATE TABLE "${tableName}" (${colDdl})`);
      }

      await execFdwSql(
        db,
        `UPDATE OR INSERT INTO "${tablesTable}"
           ("TABLE_NAME", "SERVER_NAME", "WRAPPER_NAME", "COLUMNS_JSON", "OPTIONS_JSON", "CREATED_AT")
         VALUES (?, ?, ?, ?, ?, ?)
         MATCHING ("TABLE_NAME")`,
        [
          tableName,
          serverName,
          srv.wrapper,
          JSON.stringify(normCols),
          JSON.stringify(opts),
          now,
        ],
      );

      return {
        tableName,
        serverName,
        wrapper: srv.wrapper,
        columns: normCols,
        options: opts,
        createdAt: now,
      };
    },

    async executeDdl(sql) {
      const trimmed = sql.trim().replace(/;+\s*$/, '');
      const srvRe =
        /^CREATE\s+SERVER\s+("?[A-Za-z_][A-Za-z0-9_$]*"?)\s+FOREIGN\s+DATA\s+WRAPPER\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+OPTIONS\s*\(([\s\S]+)\))?$/i;
      const sm = srvRe.exec(trimmed);
      if (sm) {
        return handle.createServer({
          name: sm[1]!.replace(/^"|"$/g, ''),
          wrapper: sm[2]!.toLowerCase() as FdwWrapperKind,
          options: parseOptionsBlock(sm[3]),
        });
      }

      const ftRe =
        /^CREATE\s+FOREIGN\s+TABLE\s+("?[A-Za-z_][A-Za-z0-9_$]*"?)\s*\(([\s\S]+?)\)\s+SERVER\s+("?[A-Za-z_][A-Za-z0-9_$]*"?)(?:\s+OPTIONS\s*\(([\s\S]+)\))?$/i;
      const fm = ftRe.exec(trimmed);
      if (fm) {
        const rawColDefs: string[] = [];
        let cur = '';
        let depth = 0;
        for (const ch of fm[2]!) {
          if (ch === '(') depth += 1;
          else if (ch === ')') depth = Math.max(0, depth - 1);
          if (ch === ',' && depth === 0) {
            if (cur.trim()) rawColDefs.push(cur.trim());
            cur = '';
          } else {
            cur += ch;
          }
        }
        if (cur.trim()) rawColDefs.push(cur.trim());
        const cols: FdwColumnSpec[] = rawColDefs.map((part) => {
          const tokens = part.trim().split(/\s+/);
          const name = tokens[0]!.replace(/^"|"$/g, '');
          const type = tokens.slice(1).join(' ');
          return { name, type };
        });
        return handle.createForeignTable({
          name: fm[1]!.replace(/^"|"$/g, ''),
          serverName: fm[3]!.replace(/^"|"$/g, ''),
          columns: cols,
          options: parseOptionsBlock(fm[4]),
        });
      }

      throw new Error(`Unsupported SQL/MED FDW DDL statement: ${sql}`);
    },

    async query<T extends Row = Row>(sql: string, params?: QueryParams) {
      const [servers, fTables] = await Promise.all([
        handle.listServers(),
        handle.listForeignTables(),
      ]);
      const srvMap = new Map(servers.map((s) => [s.serverName, s]));
      const upperSql = sql.toUpperCase();
      const referenced = fTables.filter((ft) =>
        new RegExp(`\\b${ft.tableName}\\b`).test(upperSql),
      );

      const plans: FdwPushdownPlan[] = [];
      const firstMatch = /\bFIRST\s+(\d+)\b/i.exec(sql);
      const pushedLimit =
        referenced.length === 1 && !/\bJOIN\b/i.test(sql) && firstMatch
          ? Number(firstMatch[1])
          : null;

      for (const ft of referenced) {
        const srv = srvMap.get(ft.serverName);
        if (!srv) continue;
        const colNames = ft.columns.map((c) => c.name);
        const pushedCols = parseProjectedColumns(sql, colNames);
        const pushedFilter = parseSimpleFilterForTable(sql, ft.tableName, colNames);

        const rows = await fetchRemoteRows(ft, srv, pushedCols, pushedFilter, pushedLimit);
        const plan: FdwPushdownPlan = {
          foreignTable: ft.tableName,
          wrapper: ft.wrapper,
          pushedColumns: pushedCols,
          pushedFilter,
          pushedLimit,
          remoteRowsFetched: rows.length,
        };
        lastPushdownPlan = plan;
        plans.push(plan);

        // Populate pushed-down slice into the foreign staging table for native Firebird execution
        await execFdwSql(db, `DELETE FROM "${ft.tableName}"`);
        for (const r of rows) {
          const cols = ft.columns.map((c) => c.name);
          const vals = cols.map((c) => {
            const k = Object.keys(r).find((rk) => rk.toUpperCase() === c);
            return k ? (r[k] ?? null) : null;
          });
          await execFdwSql(
            db,
            `INSERT INTO "${ft.tableName}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
            vals as QueryParams,
          );
        }
      }

      const res = await db.query<T>(sql, params);
      return {
        ...res,
        pushdownPlans: plans,
      };
    },

    async listServers() {
      const res = await db.query<Record<string, unknown>>(
        `SELECT * FROM "${serversTable}" ORDER BY "SERVER_NAME"`,
      );
      return res.rows.map((r) => ({
        serverName: String(readCol(r, 'SERVER_NAME') ?? ''),
        wrapper: String(readCol(r, 'WRAPPER_NAME') ?? 'rest_fdw') as FdwWrapperKind,
        options: JSON.parse(String(readCol(r, 'OPTIONS_JSON') ?? '{}')) as Record<string, string>,
        createdAt: String(readCol(r, 'CREATED_AT') ?? ''),
      }));
    },

    listForeignTables() {
      return fetchPersistedForeignTables(db, tablesTable);
    },
  };

  return handle;
}
