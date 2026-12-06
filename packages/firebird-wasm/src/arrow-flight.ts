/**
 * arrow-flight.ts – Apache Arrow Flight SQL over WinterCG HTTP & WebSocket
 * (`createArrowFlightServer`, `createArrowFlightClient`) (`M36 Item 5`).
 *
 * Exposes `GetFlightInfo`, `DoGet` (streaming spec-compliant Apache Arrow IPC V5
 * `application/vnd.apache.arrow.stream` batches), `DoPut` (bulk Arrow IPC ingestion),
 * `GetTables`, and `GetSqlInfo` for zero-copy BI / notebook / Polars / DuckDB clients.
 */

import {
  decodeArrowIpc,
  encodeArrowIpc,
  rowsToColumnarResult,
  type ColumnarQueryResult,
} from './columnar';
import type { FieldInfo, QueryParams, QueryResult, Row } from './types';

export const ARROW_STREAM_MIME = 'application/vnd.apache.arrow.stream';

export interface ArrowFlightDatabase {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  queryArrow?(sql: string, params?: QueryParams): Promise<Uint8Array>;
  loadArrowIpc?(
    tableName: string,
    source: Uint8Array,
    options?: { createTable?: boolean; primaryKey?: string; upsertMatching?: boolean | string },
  ): Promise<{ rowsIngested?: number; insertedRows?: number }>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export type FlightDescriptor =
  | {
      readonly type: 'cmd';
      readonly cmd: string;
      readonly params?: readonly unknown[];
    }
  | {
      readonly type: 'path';
      readonly path: readonly string[];
    };

export interface FlightEndpoint {
  readonly ticket: string;
  readonly locations: readonly string[];
}

export interface FlightInfo {
  readonly schemaFields: ReadonlyArray<{ readonly name: string; readonly typeName: string }>;
  readonly descriptor: FlightDescriptor;
  readonly endpoints: readonly FlightEndpoint[];
  readonly totalRecords: number;
  readonly totalBytes: number;
}

export interface FlightTableSummary {
  readonly catalogName: string;
  readonly schemaName: string;
  readonly tableName: string;
  readonly tableType: 'TABLE' | 'VIEW';
  readonly columns: ReadonlyArray<{ readonly name: string; readonly typeCode: number }>;
}

export interface FlightPutResult {
  readonly ok: boolean;
  readonly tableName: string;
  readonly putRecords: number;
}

export interface FlightSqlInfo {
  readonly serverName: string;
  readonly serverVersion: string;
  readonly arrowFormatVersion: string;
  readonly supportsSql: boolean;
  readonly supportsTransactions: boolean;
  readonly readOnly: boolean;
}

export interface CreateArrowFlightServerOptions {
  readonly apiKey?: string;
  readonly readOnly?: boolean;
  readonly allowedTables?: readonly string[];
  readonly baseLocation?: string;
}

export interface ArrowFlightWebSocketLike {
  send(data: string | Uint8Array): void;
  addEventListener?(type: 'message', listener: (ev: { data?: unknown }) => void): void;
  on?(event: 'message', listener: (data?: unknown) => void): void;
}

export interface ArrowFlightServerHandle {
  getSqlInfo(): FlightSqlInfo;
  getTables(): Promise<FlightTableSummary[]>;
  getFlightInfo(descriptor: FlightDescriptor): Promise<FlightInfo>;
  doGet(ticket: string): Promise<Uint8Array>;
  doPut(
    tableName: string,
    arrowIpcBytes: Uint8Array,
    options?: { createTable?: boolean; primaryKey?: string; upsert?: boolean },
  ): Promise<FlightPutResult>;
  fetch(request: Request): Promise<Response>;
  attachWebSocket(ws: ArrowFlightWebSocketLike): void;
}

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

async function execSql(
  db: ArrowFlightDatabase,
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

function columnarToRowObjects(col: ColumnarQueryResult): Row[] {
  const rows: Row[] = [];
  for (let r = 0; r < col.rowCount; r++) {
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < col.fields.length; c++) {
      const name = col.fields[c]!.name;
      const vec = col.vectors[c]!;
      obj[name] = vec.get(r);
    }
    rows.push(obj);
  }
  return rows;
}

function inferSqlTypeForVectorKind(kind: string): string {
  switch (kind) {
    case 'int32':
      return 'INTEGER';
    case 'bigint64':
      return 'BIGINT';
    case 'float64':
      return 'DOUBLE PRECISION';
    case 'bool':
      return 'BOOLEAN';
    case 'bytes':
      return 'BLOB';
    default:
      return 'VARCHAR(1024)';
  }
}

/**
 * Create an Apache Arrow Flight SQL columnar RPC server over `FirebirdDatabase` (`M36 Item 5`).
 */
export function createArrowFlightServer(
  db: ArrowFlightDatabase,
  options: CreateArrowFlightServerOptions = {},
): ArrowFlightServerHandle {
  const readOnly = Boolean(options.readOnly);
  const allowedSet = options.allowedTables
    ? new Set(options.allowedTables.map(safeIdent))
    : null;
  const baseLocation = options.baseLocation ?? 'http://localhost/flight';
  const tickets = new Map<string, { sql: string; params: QueryParams; cachedIpc?: Uint8Array }>();
  let ticketSeq = 1;

  const assertTableAllowed = (tableName: string): string => {
    const tbl = safeIdent(tableName);
    if (allowedSet && !allowedSet.has(tbl)) {
      throw new Error(`Table "${tbl}" is not exposed by Arrow Flight server`);
    }
    return tbl;
  };

  const resolveDescriptorQuery = (
    desc: FlightDescriptor,
  ): { sql: string; params: QueryParams } => {
    if (desc.type === 'path') {
      const tblName = desc.path[desc.path.length - 1];
      if (!tblName) throw new Error('FlightDescriptor path must contain a table name');
      const tbl = assertTableAllowed(tblName);
      return { sql: `SELECT * FROM "${tbl}"`, params: [] };
    }
    const trimmed = desc.cmd.trim();
    if (!/^\s*(SELECT|WITH)\b/i.test(trimmed)) {
      throw new Error('Arrow Flight DoGet only permits read-only SELECT / WITH queries');
    }
    if (allowedSet) {
      const fromMatch = /\bFROM\s+("?[A-Za-z_][A-Za-z0-9_$]*"?)/i.exec(trimmed);
      if (fromMatch) {
        assertTableAllowed(fromMatch[1]!.replace(/^"|"$/g, ''));
      }
    }
    return { sql: trimmed, params: (desc.params ?? []) as QueryParams };
  };

  const runArrowQuery = async (
    sql: string,
    params: QueryParams,
  ): Promise<{ ipc: Uint8Array; fields: readonly FieldInfo[]; rowCount: number }> => {
    if (typeof db.queryArrow === 'function') {
      const ipc = await db.queryArrow(sql, params);
      const decoded = decodeArrowIpc(ipc);
      return { ipc, fields: decoded.fields, rowCount: decoded.rowCount };
    }
    const qRes = await db.query<Row>(sql, params);
    const fields: FieldInfo[] =
      qRes.fields && qRes.fields.length > 0
        ? qRes.fields
        : qRes.rows.length > 0
          ? Object.keys(qRes.rows[0]!).map((name) => ({ name }))
          : [];
    const colRes = rowsToColumnarResult({ rows: qRes.rows, fields });
    const ipc = encodeArrowIpc(colRes);
    return { ipc, fields, rowCount: qRes.rows.length };
  };

  const server: ArrowFlightServerHandle = {
    getSqlInfo(): FlightSqlInfo {
      return {
        serverName: 'Firebird WASM Arrow Flight SQL',
        serverVersion: '5.0-wasm',
        arrowFormatVersion: 'IPC-V5',
        supportsSql: true,
        supportsTransactions: true,
        readOnly,
      };
    },

    async getTables(): Promise<FlightTableSummary[]> {
      const rels = await db.query<Record<string, unknown>>(
        `SELECT TRIM(RDB$RELATION_NAME) AS REL,
                CASE WHEN RDB$VIEW_BLR IS NULL THEN 'TABLE' ELSE 'VIEW' END AS RTYPE
         FROM RDB$RELATIONS
         WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0
         ORDER BY RDB$RELATION_NAME`,
      );
      const out: FlightTableSummary[] = [];
      for (const r of rels.rows) {
        const tbl = String(readCol(r, 'REL') ?? '');
        if (!tbl || tbl.endsWith('$')) continue;
        if (allowedSet && !allowedSet.has(tbl)) continue;

        const cols = await db.query<Record<string, unknown>>(
          `SELECT TRIM(rf.RDB$FIELD_NAME) AS FNAME, COALESCE(f.RDB$FIELD_TYPE, 0) AS FTYPE
           FROM RDB$RELATION_FIELDS rf
           JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE
           WHERE TRIM(rf.RDB$RELATION_NAME) = ?
           ORDER BY rf.RDB$FIELD_POSITION`,
          [tbl],
        );

        out.push({
          catalogName: 'main',
          schemaName: 'public',
          tableName: tbl,
          tableType: String(readCol(r, 'RTYPE') ?? 'TABLE') === 'VIEW' ? 'VIEW' : 'TABLE',
          columns: cols.rows.map((c) => ({
            name: String(readCol(c, 'FNAME') ?? ''),
            typeCode: Number(readCol(c, 'FTYPE') ?? 0),
          })),
        });
      }
      return out;
    },

    async getFlightInfo(descriptor: FlightDescriptor): Promise<FlightInfo> {
      const { sql, params } = resolveDescriptorQuery(descriptor);
      const { ipc, fields, rowCount } = await runArrowQuery(sql, params);
      const ticket = `flt_${Date.now().toString(36)}_${ticketSeq++}`;
      tickets.set(ticket, { sql, params, cachedIpc: ipc });

      return {
        schemaFields: fields.map((f) => ({
          name: f.name,
          typeName: f.typeName ?? 'UTF8',
        })),
        descriptor,
        endpoints: [
          {
            ticket,
            locations: [`${baseLocation}/get?ticket=${encodeURIComponent(ticket)}`],
          },
        ],
        totalRecords: rowCount,
        totalBytes: ipc.byteLength,
      };
    },

    async doGet(ticket: string): Promise<Uint8Array> {
      const entry = tickets.get(ticket);
      if (!entry) {
        throw new Error(`Unknown or expired Arrow Flight ticket: ${ticket}`);
      }
      if (entry.cachedIpc) {
        const bytes = entry.cachedIpc;
        delete entry.cachedIpc;
        return bytes;
      }
      const { ipc } = await runArrowQuery(entry.sql, entry.params);
      return ipc;
    },

    async doPut(tableName, arrowIpcBytes, putOpts = {}): Promise<FlightPutResult> {
      if (readOnly) {
        throw new Error('Arrow Flight server is configured as readOnly');
      }
      const tbl = assertTableAllowed(tableName);

      if (typeof db.loadArrowIpc === 'function') {
        const res = await db.loadArrowIpc(tbl, arrowIpcBytes, {
          createTable: putOpts.createTable,
          primaryKey: putOpts.primaryKey,
          upsertMatching: putOpts.upsert ? (putOpts.primaryKey ?? true) : undefined,
        });
        return {
          ok: true,
          tableName: tbl,
          putRecords: res.rowsIngested ?? res.insertedRows ?? 0,
        };
      }

      const decoded = decodeArrowIpc(arrowIpcBytes);
      if (putOpts.createTable) {
        const chk = await db.query<Record<string, unknown>>(
          'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
          [tbl],
        );
        if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
          const pkCol = putOpts.primaryKey ? safeIdent(putOpts.primaryKey) : null;
          const colDefs = decoded.fields.map((f, idx) => {
            const cn = safeIdent(f.name);
            const fbType = inferSqlTypeForVectorKind(decoded.vectors[idx]!.kind);
            const pk = pkCol === cn ? ' NOT NULL PRIMARY KEY' : '';
            return `"${cn}" ${fbType}${pk}`;
          });
          await execSql(db, `CREATE TABLE "${tbl}" (${colDefs.join(', ')})`);
        }
      }

      const rows = columnarToRowObjects(decoded);
      for (const row of rows) {
        const cols = Object.keys(row).map(safeIdent);
        const vals = Object.values(row).map((v) => v ?? null);
        if (putOpts.upsert && putOpts.primaryKey) {
          await execSql(
            db,
            `UPDATE OR INSERT INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
              `VALUES (${cols.map(() => '?').join(', ')}) MATCHING ("${safeIdent(putOpts.primaryKey)}")`,
            vals as QueryParams,
          );
        } else {
          await execSql(
            db,
            `INSERT INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
            vals as QueryParams,
          );
        }
      }
      return { ok: true, tableName: tbl, putRecords: rows.length };
    },

    async fetch(request: Request): Promise<Response> {
      if (options.apiKey) {
        const auth = request.headers.get('authorization') ?? '';
        const xKey = request.headers.get('x-api-key') ?? '';
        if (auth !== `Bearer ${options.apiKey}` && xKey !== options.apiKey) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }

      const url = new URL(request.url, 'http://localhost');
      try {
        if (request.method === 'GET' && url.pathname.endsWith('/sql-info')) {
          return new Response(JSON.stringify(server.getSqlInfo()), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (request.method === 'GET' && url.pathname.endsWith('/tables')) {
          const tables = await server.getTables();
          return new Response(JSON.stringify({ tables }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (request.method === 'POST' && url.pathname.endsWith('/info')) {
          const descriptor = (await request.json()) as FlightDescriptor;
          const info = await server.getFlightInfo(descriptor);
          return new Response(JSON.stringify(info), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url.pathname.endsWith('/get')) {
          const ticket =
            url.searchParams.get('ticket') ??
            ((await request.json().catch(() => ({}))) as { ticket?: string }).ticket ??
            '';
          const ipc = await server.doGet(ticket);
          return new Response(new Uint8Array(ipc).buffer, {
            status: 200,
            headers: {
              'Content-Type': ARROW_STREAM_MIME,
              'Content-Length': String(ipc.byteLength),
            },
          });
        }

        if (request.method === 'POST' && url.pathname.endsWith('/put')) {
          const tbl = url.searchParams.get('table') ?? '';
          if (!tbl) {
            return new Response(JSON.stringify({ error: 'Missing ?table= parameter' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          const createTable = url.searchParams.get('createTable') === 'true';
          const primaryKey = url.searchParams.get('primaryKey') ?? undefined;
          const upsert = url.searchParams.get('upsert') === 'true';
          const bytes = new Uint8Array(await request.arrayBuffer());
          const putRes = await server.doPut(tbl, bytes, { createTable, primaryKey, upsert });
          return new Response(JSON.stringify(putRes), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        return new Response(JSON.stringify({ error: 'Not Found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = /readOnly|not exposed/i.test(msg) ? 403 : 400;
        return new Response(JSON.stringify({ error: msg }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    },

    attachWebSocket(ws: ArrowFlightWebSocketLike): void {
      const onMsg = (raw: unknown) => {
        const data =
          raw && typeof raw === 'object' && 'data' in raw ? (raw as { data: unknown }).data : raw;
        if (typeof data !== 'string') return;
        void (async () => {
          const msg = JSON.parse(data) as {
            id?: string;
            action: 'getFlightInfo' | 'doGet' | 'getTables' | 'getSqlInfo';
            descriptor?: FlightDescriptor;
            ticket?: string;
          };
          if (msg.action === 'doGet' && msg.ticket) {
            const bytes = await server.doGet(msg.ticket);
            ws.send(bytes);
            return;
          }
          const result =
            msg.action === 'getSqlInfo'
              ? server.getSqlInfo()
              : msg.action === 'getTables'
                ? await server.getTables()
                : msg.action === 'getFlightInfo' && msg.descriptor
                  ? await server.getFlightInfo(msg.descriptor)
                  : null;
          ws.send(JSON.stringify({ id: msg.id, result }));
        })();
      };
      if (typeof ws.on === 'function') ws.on('message', onMsg);
      else if (typeof ws.addEventListener === 'function') ws.addEventListener('message', onMsg);
    },
  };

  return server;
}

export interface ArrowFlightClientHandle {
  getSqlInfo(): Promise<FlightSqlInfo>;
  getTables(): Promise<FlightTableSummary[]>;
  getFlightInfo(descriptor: FlightDescriptor): Promise<FlightInfo>;
  doGet(ticket: string): Promise<{ columnar: ColumnarQueryResult; ipcBytes: Uint8Array }>;
  queryColumnar(sql: string, params?: readonly unknown[]): Promise<ColumnarQueryResult>;
  doPut(
    tableName: string,
    source: Uint8Array | ColumnarQueryResult,
    options?: { createTable?: boolean; primaryKey?: string; upsert?: boolean },
  ): Promise<FlightPutResult>;
}

/**
 * Typed client for `createArrowFlightServer` over Fetch or direct in-process `fetch()` (`M36 Item 5`).
 */
export function createArrowFlightClient(
  serverOrBaseUrl: string | { fetch(req: Request): Promise<Response> },
  options?: { apiKey?: string; fetch?: typeof globalThis.fetch },
): ArrowFlightClientHandle {
  const base =
    typeof serverOrBaseUrl === 'string'
      ? serverOrBaseUrl.replace(/\/+$/, '')
      : 'http://local/flight';
  const sendReq = (req: Request): Promise<Response> =>
    typeof serverOrBaseUrl === 'string'
      ? (options?.fetch ?? globalThis.fetch)(req)
      : serverOrBaseUrl.fetch(req);

  const authHeaders = (): Record<string, string> =>
    options?.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {};

  return {
    async getSqlInfo() {
      const res = await sendReq(
        new Request(`${base}/sql-info`, { method: 'GET', headers: authHeaders() }),
      );
      if (!res.ok) throw new Error(`Flight getSqlInfo failed (${res.status})`);
      return (await res.json()) as FlightSqlInfo;
    },

    async getTables() {
      const res = await sendReq(
        new Request(`${base}/tables`, { method: 'GET', headers: authHeaders() }),
      );
      if (!res.ok) throw new Error(`Flight getTables failed (${res.status})`);
      const data = (await res.json()) as { tables: FlightTableSummary[] };
      return data.tables;
    },

    async getFlightInfo(descriptor) {
      const res = await sendReq(
        new Request(`${base}/info`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify(descriptor),
        }),
      );
      if (!res.ok) throw new Error(`Flight getFlightInfo failed (${res.status})`);
      return (await res.json()) as FlightInfo;
    },

    async doGet(ticket) {
      const res = await sendReq(
        new Request(`${base}/get?ticket=${encodeURIComponent(ticket)}`, {
          method: 'GET',
          headers: authHeaders(),
        }),
      );
      if (!res.ok) throw new Error(`Flight doGet failed (${res.status})`);
      const ipcBytes = new Uint8Array(await res.arrayBuffer());
      return {
        columnar: decodeArrowIpc(ipcBytes),
        ipcBytes,
      };
    },

    async queryColumnar(sql, params) {
      const info = await this.getFlightInfo({ type: 'cmd', cmd: sql, params });
      const ticket = info.endpoints[0]?.ticket;
      if (!ticket) throw new Error('Flight server returned no endpoint ticket');
      const { columnar } = await this.doGet(ticket);
      return columnar;
    },

    async doPut(tableName, source, putOpts = {}) {
      const ipcBytes = source instanceof Uint8Array ? source : encodeArrowIpc(source);
      const u = new URL(`${base}/put`);
      u.searchParams.set('table', tableName);
      if (putOpts.createTable) u.searchParams.set('createTable', 'true');
      if (putOpts.primaryKey) u.searchParams.set('primaryKey', putOpts.primaryKey);
      if (putOpts.upsert) u.searchParams.set('upsert', 'true');

      const res = await sendReq(
        new Request(u.toString(), {
          method: 'POST',
          headers: { 'Content-Type': ARROW_STREAM_MIME, ...authHeaders() },
          body: new Uint8Array(ipcBytes).buffer,
        }),
      );
      if (!res.ok) throw new Error(`Flight doPut failed (${res.status})`);
      return (await res.json()) as FlightPutResult;
    },
  };
}
