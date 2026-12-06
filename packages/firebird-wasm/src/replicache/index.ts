/**
 * firebird-wasm/replicache – Rocicorp `Replicache` Pull/Push v1 Sync Adapter
 * (`M38 Item 5`).
 *
 * Implements Replicache's authoritative server-reconciliation protocol over
 * Firebird SQL:
 * - `FB_REPLICACHE_CLIENTS$`: tracks `(CLIENT_GROUP_ID, CLIENT_ID, LAST_MUTATION_ID, VERSION)`
 *   for strict per-client mutation ordering & idempotent replay.
 * - `FB_REPLICACHE_ENTRIES$`: versioned key-value / row-projection store supporting
 *   `cookie: null` full `{ op: 'clear' } + { op: 'put' }` bootstrap and incremental
 *   `cookie: N` delta `{ op: 'put' } / { op: 'del' }` patches.
 * - WinterCG `fetch(request)` handler for `/replicache-push` and `/replicache-pull`.
 */

import type { QueryParams, QueryResult, Row, TransactionOptions } from '../types';

export const DEFAULT_REPLICACHE_CLIENTS_TABLE = 'FB_REPLICACHE_CLIENTS$';
export const DEFAULT_REPLICACHE_ENTRIES_TABLE = 'FB_REPLICACHE_ENTRIES$';

export type ReplicacheJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly ReplicacheJsonValue[]
  | { readonly [key: string]: ReplicacheJsonValue };

export interface ReplicacheMutationV1 {
  readonly id: number;
  readonly clientID: string;
  readonly name: string;
  readonly args: ReplicacheJsonValue;
  readonly timestamp?: number;
}

export interface ReplicachePushRequestV1 {
  readonly pushVersion: 1;
  readonly clientGroupID: string;
  readonly mutations: readonly ReplicacheMutationV1[];
  readonly schemaVersion?: string;
}

export interface ReplicachePullRequestV1 {
  readonly pullVersion: 1;
  readonly clientGroupID: string;
  readonly cookie: number | null;
  readonly schemaVersion?: string;
}

export type ReplicachePatchOperation =
  | { readonly op: 'clear' }
  | { readonly op: 'put'; readonly key: string; readonly value: ReplicacheJsonValue }
  | { readonly op: 'del'; readonly key: string };

export interface ReplicachePullResponseV1 {
  readonly cookie: number;
  readonly lastMutationIDChanges: Readonly<Record<string, number>>;
  readonly patch: readonly ReplicachePatchOperation[];
}

export interface ReplicacheDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  transaction?<T>(
    fn: (tx: {
      query<R extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<R>>;
      execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
      exec?(sql: string, params?: QueryParams): Promise<unknown>;
    }) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
}

async function runExec(
  db: {
    query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
    execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
    exec?(sql: string, params?: QueryParams): Promise<unknown>;
  },
  sql: string,
  params?: QueryParams,
): Promise<void> {
  if (db.execute) {
    await db.execute(sql, params);
  } else if (db.exec) {
    await db.exec(sql, params);
  } else {
    await db.query(sql, params);
  }
}

function assertIdent(name: string, label = 'identifier'): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) {
    throw new Error(`Invalid SQL ${label}: "${name}"`);
  }
  return name.toUpperCase();
}

export interface ReplicacheMutatorTx {
  readonly db: {
    query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
    execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
    exec?(sql: string, params?: QueryParams): Promise<unknown>;
  };
  get(key: string): Promise<ReplicacheJsonValue | undefined>;
  set(key: string, value: ReplicacheJsonValue): Promise<void>;
  del(key: string): Promise<boolean>;
}

export type ReplicacheServerMutator<TArgs = ReplicacheJsonValue> = (
  tx: ReplicacheMutatorTx,
  args: TArgs,
) => Promise<void> | void;

export interface ReplicachePushResult {
  readonly appliedMutations: number;
  readonly skippedMutations: number;
  readonly version: number;
}

export interface FirebirdReplicacheAdapter {
  init(): Promise<void>;
  handlePush(push: ReplicachePushRequestV1): Promise<ReplicachePushResult>;
  handlePull(pull: ReplicachePullRequestV1): Promise<ReplicachePullResponseV1>;
  putEntry(spaceId: string, key: string, value: ReplicacheJsonValue): Promise<number>;
  deleteEntry(spaceId: string, key: string): Promise<number>;
  fetch(request: Request): Promise<Response>;
}

export async function createFirebirdReplicacheAdapter(
  db: ReplicacheDatabaseExecutor,
  options: {
    readonly spaceId?: string;
    readonly mutators?: Readonly<
      Record<string, (tx: ReplicacheMutatorTx, args: never) => Promise<void> | void>
    >;
    readonly clientsTable?: string;
    readonly entriesTable?: string;
  } = {},
): Promise<FirebirdReplicacheAdapter> {
  const spaceId = options.spaceId ?? 'default';
  const mutators = options.mutators ?? {};
  const clientsTable = assertIdent(
    options.clientsTable ?? DEFAULT_REPLICACHE_CLIENTS_TABLE,
    'clients table',
  );
  const entriesTable = assertIdent(
    options.entriesTable ?? DEFAULT_REPLICACHE_ENTRIES_TABLE,
    'entries table',
  );

  let initialized = false;

  async function ensureInit(): Promise<void> {
    if (initialized) return;
    const cCheck = await db.query<{ CNT: number }>(
      `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [clientsTable],
    );
    if (Number(cCheck.rows[0]?.CNT ?? 0) === 0) {
      await runExec(
        db,
        `CREATE TABLE ${clientsTable} (
          SPACE_ID VARCHAR(64) NOT NULL,
          CLIENT_GROUP_ID VARCHAR(128) NOT NULL,
          CLIENT_ID VARCHAR(128) NOT NULL,
          LAST_MUTATION_ID BIGINT NOT NULL,
          MODIFIED_VERSION BIGINT NOT NULL,
          PRIMARY KEY (SPACE_ID, CLIENT_ID)
        )`,
      );
    }

    const eCheck = await db.query<{ CNT: number }>(
      `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [entriesTable],
    );
    if (Number(eCheck.rows[0]?.CNT ?? 0) === 0) {
      await runExec(
        db,
        `CREATE TABLE ${entriesTable} (
          SPACE_ID VARCHAR(64) NOT NULL,
          ENTRY_KEY VARCHAR(256) NOT NULL,
          VALUE_JSON BLOB SUB_TYPE TEXT,
          DELETED SMALLINT NOT NULL,
          MODIFIED_VERSION BIGINT NOT NULL,
          PRIMARY KEY (SPACE_ID, ENTRY_KEY)
        )`,
      );
    }
    initialized = true;
  }

  async function getCurrentVersion(
    execDb: Pick<ReplicacheDatabaseExecutor, 'query'>,
    targetSpace = spaceId,
  ): Promise<number> {
    const [eRes, cRes] = await Promise.all([
      execDb.query<{ MAX_V: number | null }>(
        `SELECT MAX(MODIFIED_VERSION) AS MAX_V FROM ${entriesTable} WHERE SPACE_ID = ?`,
        [targetSpace],
      ),
      execDb.query<{ MAX_V: number | null }>(
        `SELECT MAX(MODIFIED_VERSION) AS MAX_V FROM ${clientsTable} WHERE SPACE_ID = ?`,
        [targetSpace],
      ),
    ]);
    return Math.max(
      0,
      Number(eRes.rows[0]?.MAX_V ?? 0),
      Number(cRes.rows[0]?.MAX_V ?? 0),
    );
  }

  function makeMutatorTx(
    execDb: {
      query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
      execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
      exec?(sql: string, params?: QueryParams): Promise<unknown>;
    },
    nextVersion: number,
  ): ReplicacheMutatorTx {
    return {
      db: execDb,
      async get(key: string): Promise<ReplicacheJsonValue | undefined> {
        const res = await execDb.query<{ VALUE_JSON: string | null; DELETED: number }>(
          `SELECT VALUE_JSON, DELETED FROM ${entriesTable} WHERE SPACE_ID = ? AND ENTRY_KEY = ?`,
          [spaceId, key],
        );
        const r = res.rows[0];
        if (!r || Number(r.DELETED) !== 0 || r.VALUE_JSON === null) return undefined;
        return JSON.parse(String(r.VALUE_JSON)) as ReplicacheJsonValue;
      },
      async set(key: string, value: ReplicacheJsonValue): Promise<void> {
        await runExec(
          execDb,
          `UPDATE OR INSERT INTO ${entriesTable}
            (SPACE_ID, ENTRY_KEY, VALUE_JSON, DELETED, MODIFIED_VERSION)
           VALUES (?, ?, ?, 0, ?)
           MATCHING (SPACE_ID, ENTRY_KEY)`,
          [spaceId, key, JSON.stringify(value), nextVersion],
        );
      },
      async del(key: string): Promise<boolean> {
        const cur = await execDb.query<{ DELETED: number }>(
          `SELECT DELETED FROM ${entriesTable} WHERE SPACE_ID = ? AND ENTRY_KEY = ?`,
          [spaceId, key],
        );
        if (!cur.rows[0] || Number(cur.rows[0].DELETED) !== 0) return false;
        await runExec(
          execDb,
          `UPDATE ${entriesTable} SET VALUE_JSON = NULL, DELETED = 1, MODIFIED_VERSION = ? WHERE SPACE_ID = ? AND ENTRY_KEY = ?`,
          [nextVersion, spaceId, key],
        );
        return true;
      },
    };
  }

  const adapter: FirebirdReplicacheAdapter = {
    init: ensureInit,

    async handlePush(push: ReplicachePushRequestV1): Promise<ReplicachePushResult> {
      await ensureInit();
      let appliedMutations = 0;
      let skippedMutations = 0;
      let latestVersion = await getCurrentVersion(db);

      for (const mutation of push.mutations) {
        const applyOne = async (execDb: {
          query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
          execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
          exec?(sql: string, params?: QueryParams): Promise<unknown>;
        }): Promise<void> => {
          const clientRes = await execDb.query<{ LAST_MUTATION_ID: number }>(
            `SELECT LAST_MUTATION_ID FROM ${clientsTable} WHERE SPACE_ID = ? AND CLIENT_ID = ?`,
            [spaceId, mutation.clientID],
          );
          const lastMutationId = Number(clientRes.rows[0]?.LAST_MUTATION_ID ?? 0);
          const expectedMutationId = lastMutationId + 1;

          if (mutation.id < expectedMutationId) {
            // Already processed — idempotent skip per Replicache spec
            skippedMutations += 1;
            return;
          }
          if (mutation.id > expectedMutationId) {
            throw new Error(
              `Out-of-order Replicache mutation for client "${mutation.clientID}": expected ${expectedMutationId}, received ${mutation.id}`,
            );
          }

          const mutatorFn = mutators[mutation.name];
          if (!mutatorFn) {
            throw new Error(`Unknown Replicache server mutator: "${mutation.name}"`);
          }

          const nextVer = (await getCurrentVersion(execDb)) + 1;
          const mtx = makeMutatorTx(execDb, nextVer);
          await mutatorFn(mtx, mutation.args as never);

          await runExec(
            execDb,
            `UPDATE OR INSERT INTO ${clientsTable}
              (SPACE_ID, CLIENT_GROUP_ID, CLIENT_ID, LAST_MUTATION_ID, MODIFIED_VERSION)
             VALUES (?, ?, ?, ?, ?)
             MATCHING (SPACE_ID, CLIENT_ID)`,
            [spaceId, push.clientGroupID, mutation.clientID, expectedMutationId, nextVer],
          );

          latestVersion = nextVer;
          appliedMutations += 1;
        };

        if (db.transaction) {
          await db.transaction(applyOne);
        } else {
          await applyOne(db);
        }
      }

      return {
        appliedMutations,
        skippedMutations,
        version: latestVersion,
      };
    },

    async handlePull(pull: ReplicachePullRequestV1): Promise<ReplicachePullResponseV1> {
      await ensureInit();
      const currentVersion = await getCurrentVersion(db);
      const fromVersion = pull.cookie;

      // Client mutation ID changes since `fromVersion`
      const cParams: unknown[] = [spaceId, pull.clientGroupID];
      let cWhere = 'WHERE SPACE_ID = ? AND CLIENT_GROUP_ID = ?';
      if (fromVersion !== null) {
        cWhere += ' AND MODIFIED_VERSION > ?';
        cParams.push(fromVersion);
      }
      const cRes = await db.query<{ CLIENT_ID: string; LAST_MUTATION_ID: number }>(
        `SELECT CLIENT_ID, LAST_MUTATION_ID FROM ${clientsTable} ${cWhere}`,
        cParams,
      );
      const lastMutationIDChanges: Record<string, number> = {};
      for (const r of cRes.rows) {
        lastMutationIDChanges[String(r.CLIENT_ID)] = Number(r.LAST_MUTATION_ID);
      }

      const patch: ReplicachePatchOperation[] = [];
      if (fromVersion === null) {
        patch.push({ op: 'clear' });
        const eRes = await db.query<{ ENTRY_KEY: string; VALUE_JSON: string }>(
          `SELECT ENTRY_KEY, VALUE_JSON FROM ${entriesTable}
           WHERE SPACE_ID = ? AND DELETED = 0
           ORDER BY ENTRY_KEY ASC`,
          [spaceId],
        );
        for (const r of eRes.rows) {
          patch.push({
            op: 'put',
            key: String(r.ENTRY_KEY),
            value: JSON.parse(String(r.VALUE_JSON)) as ReplicacheJsonValue,
          });
        }
      } else {
        const eRes = await db.query<{
          ENTRY_KEY: string;
          VALUE_JSON: string | null;
          DELETED: number;
        }>(
          `SELECT ENTRY_KEY, VALUE_JSON, DELETED FROM ${entriesTable}
           WHERE SPACE_ID = ? AND MODIFIED_VERSION > ?
           ORDER BY ENTRY_KEY ASC`,
          [spaceId, fromVersion],
        );
        for (const r of eRes.rows) {
          if (Number(r.DELETED) !== 0) {
            patch.push({ op: 'del', key: String(r.ENTRY_KEY) });
          } else {
            patch.push({
              op: 'put',
              key: String(r.ENTRY_KEY),
              value: JSON.parse(String(r.VALUE_JSON ?? 'null')) as ReplicacheJsonValue,
            });
          }
        }
      }

      return {
        cookie: currentVersion,
        lastMutationIDChanges,
        patch,
      };
    },

    async putEntry(targetSpace: string, key: string, value: ReplicacheJsonValue): Promise<number> {
      await ensureInit();
      const nextVer = (await getCurrentVersion(db, targetSpace)) + 1;
      await runExec(
        db,
        `UPDATE OR INSERT INTO ${entriesTable}
          (SPACE_ID, ENTRY_KEY, VALUE_JSON, DELETED, MODIFIED_VERSION)
         VALUES (?, ?, ?, 0, ?)
         MATCHING (SPACE_ID, ENTRY_KEY)`,
        [targetSpace, key, JSON.stringify(value), nextVer],
      );
      return nextVer;
    },

    async deleteEntry(targetSpace: string, key: string): Promise<number> {
      await ensureInit();
      const nextVer = (await getCurrentVersion(db, targetSpace)) + 1;
      await runExec(
        db,
        `UPDATE ${entriesTable} SET VALUE_JSON = NULL, DELETED = 1, MODIFIED_VERSION = ? WHERE SPACE_ID = ? AND ENTRY_KEY = ?`,
        [nextVer, targetSpace, key],
      );
      return nextVer;
    },

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/replicache-push') && request.method === 'POST') {
        const body = (await request.json()) as ReplicachePushRequestV1;
        const res = await adapter.handlePush(body);
        return new Response(JSON.stringify(res), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      if (url.pathname.endsWith('/replicache-pull') && request.method === 'POST') {
        const body = (await request.json()) as ReplicachePullRequestV1;
        const res = await adapter.handlePull(body);
        return new Response(JSON.stringify(res), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    },
  };

  await ensureInit();
  return adapter;
}
