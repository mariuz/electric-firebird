/**
 * electric-ingest.ts – Electric Through-the-DB Write-Path Ingest Server &
 * Idempotent Custom Mutators (`createElectricIngestServer`, `FB_MUTATION_LEDGER$`) (`M35 Item 1`).
 *
 * Completes the server-side write-path counterpart to `WriteQueue` (`src/electric/writes.ts`)
 * and `createWasmShapeServer` (`/v1/shape`):
 * - Accepts batched `LocalWrite` table mutations (`insert` / `update` / `delete`) and
 *   typed RPC custom mutators (`defineMutator`).
 * - Deduplicates retried offline mutations via `FB_MUTATION_LEDGER$`.
 * - Enforces optional optimistic `before`-image conflict checks (`409 Conflict` + `serverRow`).
 * - Executes atomically and returns the authoritative `txid` watermark for `/v1/shape` confirmation.
 */

import type { QueryParams, QueryResult, Row } from './types';
import { WASM_SHAPE_CHANGES_TABLE } from './electric-server/wasm-shape-helpers';
import { WriteConflict, WriteRejected, type LocalWrite, type SendResult } from './electric/writes-schema';

export { WriteConflict, WriteRejected };

export const DEFAULT_MUTATION_LEDGER_TABLE = 'FB_MUTATION_LEDGER$';

export interface IngestDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  transaction?<T>(fn: (tx: IngestTransactionExecutor) => Promise<T>): Promise<T>;
}

export interface IngestTransactionExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface MutatorContext {
  readonly clientId: string | null;
  readonly claims: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly idempotencyKey: string | null;
}

export interface CustomMutatorDefinition<TArgs = unknown, TResult = unknown> {
  readonly name: string;
  readonly validate?: (rawArgs: unknown) => TArgs;
  readonly authorize?: (ctx: MutatorContext, args: TArgs) => boolean | Promise<boolean>;
  readonly execute: (
    tx: IngestTransactionExecutor,
    args: TArgs,
    ctx: MutatorContext,
  ) => Promise<TResult>;
}

export function defineMutator<TArgs = unknown, TResult = unknown>(
  name: string,
  config: Omit<CustomMutatorDefinition<TArgs, TResult>, 'name'>,
): CustomMutatorDefinition<TArgs, TResult> {
  if (!name || !name.trim()) {
    throw new Error('Mutator name must be non-empty');
  }
  return { name: name.trim(), ...config };
}

export interface IngestTableMutation {
  readonly id?: number | string;
  readonly idempotencyKey?: string;
  readonly table: string;
  readonly operation: 'insert' | 'update' | 'delete';
  readonly key: Record<string, unknown>;
  readonly value?: Record<string, unknown>;
  readonly before?: Record<string, unknown> | null;
}

export interface IngestCustomMutation {
  readonly id?: number | string;
  readonly idempotencyKey?: string;
  readonly mutator: string;
  readonly args?: unknown;
}

export type IngestMutationItem = IngestTableMutation | IngestCustomMutation;

export interface IngestBatchPayload {
  readonly clientId?: string;
  readonly batchId?: string;
  readonly claims?: Record<string, unknown>;
  readonly mutations?: readonly IngestMutationItem[];
  readonly writes?: readonly IngestTableMutation[];
}

export interface IngestItemOutcome {
  readonly index: number;
  readonly idempotencyKey: string | null;
  readonly status: 'applied' | 'deduplicated' | 'conflict' | 'rejected';
  readonly txid: string;
  readonly result?: unknown;
  readonly error?: string;
  readonly serverRow?: Record<string, unknown> | null;
}

export interface IngestBatchResult {
  readonly ok: boolean;
  readonly status: number;
  readonly txid: string;
  readonly appliedCount: number;
  readonly deduplicatedCount: number;
  readonly results: readonly IngestItemOutcome[];
}

export interface PersistedMutationLedgerEntry {
  readonly idempotencyKey: string;
  readonly clientId: string | null;
  readonly mutationKind: 'write' | 'mutator';
  readonly targetName: string;
  readonly txid: string;
  readonly result: unknown;
  readonly appliedAt: string;
}

export interface CreateElectricIngestServerOptions {
  /** Allowed table names for direct table writes (`undefined` allows any non-system user table). */
  readonly tables?: readonly string[];
  /** Registered RPC custom mutators (`defineMutator(...)`). */
  readonly mutators?: readonly CustomMutatorDefinition<never, unknown>[] | readonly CustomMutatorDefinition<unknown, unknown>[];
  /** Durable idempotency ledger table. @default 'FB_MUTATION_LEDGER$' */
  readonly ledgerTable?: string;
  /** Conflict detection policy when `write.before` is supplied. @default 'none' */
  readonly conflictCheck?: 'none' | 'before-snapshot';
  /** Optional auth hook extracting claims or rejecting requests (`false` -> 403). */
  readonly authenticate?: (
    req: Request,
  ) =>
    | Record<string, unknown>
    | false
    | null
    | Promise<Record<string, unknown> | false | null>;
  /** Per-table write authorization hook. */
  readonly authorizeWrite?: (
    write: IngestTableMutation,
    ctx: MutatorContext,
  ) => boolean | Promise<boolean>;
  /** Per-table write payload validator (throw `WriteRejected` or `Error` to reject). */
  readonly validateWrite?: (
    write: IngestTableMutation,
    ctx: MutatorContext,
  ) => void | Promise<void>;
  /** Callback fired after a batch commits with at least one applied mutation. */
  readonly onCommitted?: (info: { txid: string; appliedCount: number }) => void;
}

export interface ElectricIngestServerHandle {
  readonly ledgerTable: string;
  ingest(
    payload: IngestBatchPayload | IngestMutationItem,
    meta?: { headers?: Record<string, string>; claims?: Record<string, unknown> },
  ): Promise<IngestBatchResult>;
  fetch(request: Request): Promise<Response>;
  getLedger(limit?: number): Promise<PersistedMutationLedgerEntry[]>;
  pruneLedger(options: { olderThanIso: string }): Promise<number>;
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
    throw new WriteRejected(`Invalid SQL identifier: ${name}`);
  }
  return cleaned;
}

async function runExec(
  ex: IngestTransactionExecutor,
  sql: string,
  params?: QueryParams,
): Promise<number> {
  if (typeof ex.execute === 'function') {
    const r = await ex.execute(sql, params);
    return r.affectedRows ?? 0;
  }
  if (typeof ex.exec === 'function') {
    await ex.exec(sql, params);
    return 1;
  }
  await ex.query(sql, params);
  return 1;
}

async function readCurrentTxid(ex: IngestTransactionExecutor): Promise<string> {
  try {
    const chgCheck = await ex.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [WASM_SHAPE_CHANGES_TABLE],
    );
    if (Number(readCol(chgCheck.rows[0] ?? {}, 'CNT') ?? 0) > 0) {
      const r = await ex.query<Record<string, unknown>>(
        `SELECT COALESCE((SELECT MAX("TX_ID") FROM "${WASM_SHAPE_CHANGES_TABLE}"), CURRENT_TRANSACTION) AS TX FROM RDB$DATABASE`,
      );
      return String(readCol(r.rows[0] ?? {}, 'TX') ?? '0');
    }
  } catch {
    // fallback to CURRENT_TRANSACTION
  }
  const r = await ex.query<Record<string, unknown>>(
    'SELECT CURRENT_TRANSACTION AS TX FROM RDB$DATABASE',
  );
  return String(readCol(r.rows[0] ?? {}, 'TX') ?? '0');
}

function isCustomMutation(item: IngestMutationItem): item is IngestCustomMutation {
  return 'mutator' in item && typeof item.mutator === 'string';
}

function deriveIdempotencyKey(
  item: IngestMutationItem,
  clientId: string | null,
  batchId: string | undefined,
  idx: number,
): string | null {
  if (item.idempotencyKey && item.idempotencyKey.trim()) {
    return item.idempotencyKey.trim();
  }
  if (clientId && item.id !== undefined && item.id !== null) {
    return `${clientId}:${String(item.id)}`;
  }
  if (batchId) {
    return `${clientId ?? 'anon'}:${batchId}:${idx}`;
  }
  return null;
}

function normalizeRowLower(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k.toLowerCase()] = v;
  }
  return out;
}

function rowsMatchSnapshot(
  currentRow: Record<string, unknown>,
  beforeSnapshot: Record<string, unknown>,
): boolean {
  const curLower = normalizeRowLower(currentRow);
  for (const [k, expected] of Object.entries(beforeSnapshot)) {
    const actual = k in currentRow ? currentRow[k] : curLower[k.toLowerCase()];
    if (expected === null || expected === undefined) {
      if (actual !== null && actual !== undefined) return false;
      continue;
    }
    if (String(actual) !== String(expected)) return false;
  }
  return true;
}

/**
 * Inspect persisted idempotency entries in `FB_MUTATION_LEDGER$` (`M35 Item 1`).
 */
export async function fetchPersistedMutationLedger(
  db: IngestDatabaseExecutor,
  ledgerTable = DEFAULT_MUTATION_LEDGER_TABLE,
  limit = 100,
): Promise<PersistedMutationLedgerEntry[]> {
  const tbl = safeIdent(ledgerTable);
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tbl],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT FIRST ${Math.max(1, Math.floor(limit))}
       "IDEMPOTENCY_KEY", "CLIENT_ID", "MUTATION_KIND", "TARGET_NAME", "TX_ID", "RESULT_JSON", "APPLIED_AT"
     FROM "${tbl}"
     ORDER BY "APPLIED_AT" DESC`,
  );
  return res.rows.map((r) => {
    const rawJson = readCol(r, 'RESULT_JSON');
    let parsed: unknown = null;
    if (typeof rawJson === 'string' && rawJson.length > 0) {
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        parsed = rawJson;
      }
    }
    const kindStr = String(readCol(r, 'MUTATION_KIND') ?? 'write');
    return {
      idempotencyKey: String(readCol(r, 'IDEMPOTENCY_KEY') ?? ''),
      clientId: readCol(r, 'CLIENT_ID') != null ? String(readCol(r, 'CLIENT_ID')) : null,
      mutationKind: kindStr === 'mutator' ? 'mutator' : 'write',
      targetName: String(readCol(r, 'TARGET_NAME') ?? ''),
      txid: String(readCol(r, 'TX_ID') ?? '0'),
      result: parsed,
      appliedAt: String(readCol(r, 'APPLIED_AT') ?? ''),
    };
  });
}

/**
 * Create a WinterCG/HTTP write-path ingest server & custom mutator coordinator (`M35 Item 1`).
 */
export async function createElectricIngestServer(
  db: IngestDatabaseExecutor,
  options: CreateElectricIngestServerOptions = {},
): Promise<ElectricIngestServerHandle> {
  const ledgerTable = safeIdent(options.ledgerTable ?? DEFAULT_MUTATION_LEDGER_TABLE);
  const allowedTables = options.tables
    ? new Set(options.tables.map((t) => safeIdent(t)))
    : null;
  const mutatorMap = new Map<string, CustomMutatorDefinition<unknown, unknown>>();
  for (const m of options.mutators ?? []) {
    mutatorMap.set(m.name, m as CustomMutatorDefinition<unknown, unknown>);
  }

  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [ledgerTable],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await runExec(
      db,
      `CREATE TABLE "${ledgerTable}" (
        "IDEMPOTENCY_KEY" VARCHAR(190) NOT NULL PRIMARY KEY,
        "CLIENT_ID" VARCHAR(128),
        "MUTATION_KIND" VARCHAR(32) NOT NULL,
        "TARGET_NAME" VARCHAR(128) NOT NULL,
        "TX_ID" VARCHAR(64) NOT NULL,
        "RESULT_JSON" BLOB SUB_TYPE TEXT,
        "APPLIED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  const applyTableWrite = async (
    tx: IngestTransactionExecutor,
    write: IngestTableMutation,
    ctx: MutatorContext,
  ): Promise<{ conflictRow?: Record<string, unknown> | null }> => {
    const table = safeIdent(write.table);
    if (table.endsWith('$')) {
      throw new WriteRejected(`System table ${table} cannot be mutated via ingest`);
    }
    if (allowedTables && !allowedTables.has(table)) {
      throw new WriteRejected(`Table ${table} is not allowed for ingest`);
    }
    if (options.authorizeWrite) {
      const allowed = await options.authorizeWrite(write, ctx);
      if (!allowed) throw new WriteRejected(`Write unauthorized for table ${table}`);
    }
    if (options.validateWrite) {
      await options.validateWrite(write, ctx);
    }

    const keyEntries = Object.entries(
      write.operation === 'insert' ? { ...(write.value ?? {}), ...write.key } : write.key,
    ).map(([k, v]) => [safeIdent(k), v] as const);

    if (keyEntries.length === 0) {
      throw new WriteRejected(`Write to ${table} requires at least one key column`);
    }

    const whereSql = keyEntries.map(([k]) => `"${k}" = ?`).join(' AND ');
    const whereParams = keyEntries.map(([, v]) => v);

    if (
      options.conflictCheck === 'before-snapshot' &&
      write.before &&
      (write.operation === 'update' || write.operation === 'delete')
    ) {
      const curRes = await tx.query<Record<string, unknown>>(
        `SELECT * FROM "${table}" WHERE ${whereSql}`,
        whereParams,
      );
      const curRow = curRes.rows[0] ?? null;
      if (!curRow || !rowsMatchSnapshot(curRow, write.before)) {
        return { conflictRow: curRow ? normalizeRowLower(curRow) : null };
      }
    }

    if (write.operation === 'delete') {
      await runExec(tx, `DELETE FROM "${table}" WHERE ${whereSql}`, whereParams);
      return {};
    }

    const valEntries = Object.entries(write.value ?? {}).map(
      ([k, v]) => [safeIdent(k), v ?? null] as const,
    );

    if (write.operation === 'insert') {
      const merged = new Map<string, unknown>(keyEntries);
      for (const [k, v] of valEntries) merged.set(k, v);
      const cols = [...merged.keys()];
      const vals = [...merged.values()];
      const pkCols = keyEntries.map(([k]) => `"${k}"`).join(', ');
      await runExec(
        tx,
        `UPDATE OR INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map(() => '?').join(', ')}) MATCHING (${pkCols})`,
        vals,
      );
      return {};
    }

    if (write.operation === 'update') {
      const pkSet = new Set(keyEntries.map(([k]) => k));
      const nonKey = valEntries.filter(([k]) => !pkSet.has(k));
      if (nonKey.length > 0) {
        await runExec(
          tx,
          `UPDATE "${table}" SET ${nonKey.map(([k]) => `"${k}" = ?`).join(', ')} WHERE ${whereSql}`,
          [...nonKey.map(([, v]) => v), ...whereParams],
        );
      }
      return {};
    }

    throw new WriteRejected(`Unsupported write operation: ${String(write.operation)}`);
  };

  const ingest: ElectricIngestServerHandle['ingest'] = async (payload, meta = {}) => {
    const isSingle =
      ('table' in payload && typeof payload.table === 'string') ||
      ('mutator' in payload && typeof payload.mutator === 'string');
    const batch: IngestBatchPayload = isSingle
      ? { mutations: [payload as IngestMutationItem] }
      : (payload as IngestBatchPayload);

    const clientId = batch.clientId ?? meta.headers?.['x-electric-client-id'] ?? null;
    const claims = { ...(batch.claims ?? {}), ...(meta.claims ?? {}) };
    const headers = meta.headers ?? {};
    const items: readonly IngestMutationItem[] = batch.mutations ?? batch.writes ?? [];

    if (items.length === 0) {
      const txid = await readCurrentTxid(db);
      return {
        ok: true,
        status: 200,
        txid,
        appliedCount: 0,
        deduplicatedCount: 0,
        results: [],
      };
    }

    const runInTx = async (tx: IngestTransactionExecutor): Promise<IngestBatchResult> => {
      const results: IngestItemOutcome[] = [];
      let appliedCount = 0;
      let deduplicatedCount = 0;
      let latestTxid = await readCurrentTxid(tx);

      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        const idemKey = deriveIdempotencyKey(item, clientId, batch.batchId, i);
        const ctx: MutatorContext = {
          clientId,
          claims,
          headers,
          idempotencyKey: idemKey,
        };

        if (idemKey) {
          const existing = await tx.query<Record<string, unknown>>(
            `SELECT "TX_ID", "RESULT_JSON" FROM "${ledgerTable}" WHERE "IDEMPOTENCY_KEY" = ?`,
            [idemKey],
          );
          if (existing.rows.length > 0) {
            const row = existing.rows[0]!;
            const prevTx = String(readCol(row, 'TX_ID') ?? latestTxid);
            const rawRes = readCol(row, 'RESULT_JSON');
            let parsedRes: unknown = undefined;
            if (typeof rawRes === 'string' && rawRes.length > 0) {
              try {
                parsedRes = JSON.parse(rawRes);
              } catch {
                parsedRes = rawRes;
              }
            }
            deduplicatedCount++;
            results.push({
              index: i,
              idempotencyKey: idemKey,
              status: 'deduplicated',
              txid: prevTx,
              result: parsedRes,
            });
            continue;
          }
        }

        try {
          let itemResult: unknown = undefined;
          let kind: 'write' | 'mutator' = 'write';
          let targetName = '';

          if (isCustomMutation(item)) {
            kind = 'mutator';
            targetName = item.mutator;
            const def = mutatorMap.get(item.mutator);
            if (!def) {
              throw new WriteRejected(`Unknown custom mutator: ${item.mutator}`);
            }
            const parsedArgs = def.validate ? def.validate(item.args) : item.args;
            if (def.authorize) {
              const ok = await def.authorize(ctx, parsedArgs);
              if (!ok) throw new WriteRejected(`Unauthorized mutator: ${item.mutator}`);
            }
            itemResult = await def.execute(tx, parsedArgs, ctx);
          } else {
            kind = 'write';
            targetName = safeIdent(item.table);
            const writeRes = await applyTableWrite(tx, item, ctx);
            if ('conflictRow' in writeRes) {
              return {
                ok: false,
                status: 409,
                txid: latestTxid,
                appliedCount: 0,
                deduplicatedCount,
                results: [
                  ...results,
                  {
                    index: i,
                    idempotencyKey: idemKey,
                    status: 'conflict',
                    txid: latestTxid,
                    error: `Optimistic concurrency conflict on ${targetName}`,
                    serverRow: writeRes.conflictRow ?? null,
                  },
                ],
              };
            }
          }

          latestTxid = await readCurrentTxid(tx);
          appliedCount++;

          if (idemKey) {
            await runExec(
              tx,
              `UPDATE OR INSERT INTO "${ledgerTable}"
                 ("IDEMPOTENCY_KEY", "CLIENT_ID", "MUTATION_KIND", "TARGET_NAME", "TX_ID", "RESULT_JSON", "APPLIED_AT")
               VALUES (?, ?, ?, ?, ?, ?, ?)
               MATCHING ("IDEMPOTENCY_KEY")`,
              [
                idemKey,
                clientId,
                kind,
                targetName,
                latestTxid,
                itemResult !== undefined ? JSON.stringify(itemResult) : null,
                new Date().toISOString(),
              ],
            );
          }

          results.push({
            index: i,
            idempotencyKey: idemKey,
            status: 'applied',
            txid: latestTxid,
            result: itemResult,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = err instanceof WriteConflict ? 409 : 422;
          throw Object.assign(new Error(msg), {
            ingestFailureResult: {
              ok: false,
              status,
              txid: latestTxid,
              appliedCount: 0,
              deduplicatedCount: 0,
              results: [
                {
                  index: i,
                  idempotencyKey: idemKey,
                  status: err instanceof WriteConflict ? ('conflict' as const) : ('rejected' as const),
                  txid: latestTxid,
                  error: msg,
                  serverRow: err instanceof WriteConflict ? err.server : undefined,
                },
              ],
            } satisfies IngestBatchResult,
          });
        }
      }

      return {
        ok: true,
        status: 200,
        txid: latestTxid,
        appliedCount,
        deduplicatedCount,
        results,
      };
    };

    try {
      let batchRes: IngestBatchResult;
      if (typeof db.transaction === 'function') {
        batchRes = await db.transaction(async (tx) => {
          const res = await runInTx(tx);
          if (!res.ok) {
            throw Object.assign(new Error('Batch aborted'), { ingestFailureResult: res });
          }
          return res;
        });
      } else {
        batchRes = await runInTx(db);
      }
      if (batchRes.ok && batchRes.appliedCount > 0) {
        options.onCommitted?.({ txid: batchRes.txid, appliedCount: batchRes.appliedCount });
      }
      return batchRes;
    } catch (err) {
      if (err && typeof err === 'object' && 'ingestFailureResult' in err) {
        return (err as { ingestFailureResult: IngestBatchResult }).ingestFailureResult;
      }
      throw err;
    }
  };

  return {
    ledgerTable,
    ingest,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url, 'http://localhost');
      const headersObj: Record<string, string> = {};
      request.headers.forEach((val, key) => {
        headersObj[key.toLowerCase()] = val;
      });

      let authClaims: Record<string, unknown> = {};
      if (options.authenticate) {
        const res = await options.authenticate(request);
        if (res === false) {
          return new Response(JSON.stringify({ ok: false, error: 'Forbidden' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (res) authClaims = res;
      }

      if (request.method === 'GET' && url.pathname.endsWith('/ledger')) {
        const limit = Number(url.searchParams.get('limit') ?? 100);
        const entries = await fetchPersistedMutationLedger(db, ledgerTable, limit);
        return new Response(JSON.stringify({ ok: true, entries }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (request.method !== 'POST') {
        return new Response(JSON.stringify({ ok: false, error: 'Method Not Allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      let body: IngestBatchPayload | IngestMutationItem;
      try {
        body = (await request.json()) as IngestBatchPayload | IngestMutationItem;
      } catch {
        return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON payload' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const result = await ingest(body, { headers: headersObj, claims: authClaims });
      return new Response(JSON.stringify(result), {
        status: result.status,
        headers: {
          'Content-Type': 'application/json',
          'electric-txid': result.txid,
        },
      });
    },

    async getLedger(limit = 100): Promise<PersistedMutationLedgerEntry[]> {
      return fetchPersistedMutationLedger(db, ledgerTable, limit);
    },

    async pruneLedger({ olderThanIso }): Promise<number> {
      return runExec(db, `DELETE FROM "${ledgerTable}" WHERE "APPLIED_AT" < ?`, [olderThanIso]);
    },
  };
}

export const createWasmIngestServer = createElectricIngestServer;

export interface CreateIngestWriteSenderOptions {
  readonly clientId: string;
  readonly endpoint?: string;
  readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  readonly headers?: Record<string, string>;
  readonly checkBeforeSnapshot?: boolean;
}

/**
 * Build a `WriteQueueOptions['send']` function that posts `LocalWrite` items to
 * `createElectricIngestServer` and translates `409`/`422` into `WriteConflict` / `WriteRejected` (`M35 Item 1`).
 */
export function createIngestWriteSender(
  serverOrUrl: string | { fetch(req: Request): Promise<Response> },
  options: CreateIngestWriteSenderOptions,
): (write: LocalWrite) => Promise<SendResult> {
  const endpoint =
    typeof serverOrUrl === 'string' ? serverOrUrl : (options.endpoint ?? 'http://local/v1/ingest');
  const fetchFn: (req: Request) => Promise<Response> =
    typeof serverOrUrl === 'string'
      ? (req) => (options.fetch ?? globalThis.fetch)(req)
      : (req) => serverOrUrl.fetch(req);

  return async (write: LocalWrite): Promise<SendResult> => {
    const mutation: IngestTableMutation = {
      id: write.id,
      idempotencyKey: `${options.clientId}:${write.id}`,
      table: write.table,
      operation: write.operation,
      key: write.key,
      value: write.value,
      before: options.checkBeforeSnapshot === false ? undefined : (write.before ?? null),
    };
    const req = new Request(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-electric-client-id': options.clientId,
        ...(options.headers ?? {}),
      },
      body: JSON.stringify({
        clientId: options.clientId,
        mutations: [mutation],
      }),
    });

    const res = await fetchFn(req);
    const data = (await res.json()) as IngestBatchResult;
    const item = data.results?.[0];

    if (res.status === 409 || item?.status === 'conflict') {
      throw new WriteConflict(item?.error ?? 'Optimistic write conflict', {
        server: item?.serverRow ?? null,
      });
    }
    if (!res.ok || !data.ok || item?.status === 'rejected') {
      throw new WriteRejected(item?.error ?? `Ingest rejected (${res.status})`);
    }
    return { txid: item?.txid ?? data.txid };
  };
}
