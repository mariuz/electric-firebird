/**
 * distributed-tx.ts – Distributed Two-Phase Commit (`2PC` Coordinator, `FB_2PC_TX$`)
 * & Multi-Step Compensating Saga Orchestrator (`executeSaga`) (`M33 Item 5`).
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_2PC_TX_TABLE = 'FB_2PC_TX$';

export type TwoPhaseTxState =
  | 'PREPARING'
  | 'COMMITTING'
  | 'COMMITTED'
  | 'ABORTING'
  | 'ABORTED';

export interface DistributedTxDatabase {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  transaction?<T>(
    fn: (tx: {
      query<R extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<R>>;
      execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
      exec?(sql: string, params?: QueryParams): Promise<unknown>;
    }) => Promise<T>,
  ): Promise<T>;
}

export interface TwoPhaseParticipant {
  readonly id: string;
  /** Phase 1: validate preconditions & stage durable/prepared intent. Return `false` or throw to vote ABORT. */
  prepare(txId: string): Promise<boolean | void>;
  /** Phase 2a: apply prepared changes atomically (must be idempotent for crash recovery). */
  commit(txId: string): Promise<void>;
  /** Phase 2b: discard prepared intent (must be idempotent). */
  abort(txId: string): Promise<void>;
}

export interface TwoPhaseTransactionRecord {
  readonly txId: string;
  readonly state: TwoPhaseTxState;
  readonly participantIds: readonly string[];
  readonly errorMessage: string | null;
  readonly updatedAtMs: number;
}

export interface TwoPhaseCommitResult {
  readonly txId: string;
  readonly committed: boolean;
  readonly state: 'COMMITTED' | 'ABORTED';
  readonly participantIds: readonly string[];
  readonly error?: string;
}

export interface TwoPhaseCommitCoordinator {
  executeDistributed(
    participants: readonly TwoPhaseParticipant[],
    txId?: string,
  ): Promise<TwoPhaseCommitResult>;
  listTransactions(): Promise<TwoPhaseTransactionRecord[]>;
  /** Crash recovery: drives any in-doubt `COMMITTING` tx to `COMMITTED` and `PREPARING`/`ABORTING` to `ABORTED`. */
  recoverPending(
    participantRegistry: ReadonlyMap<string, TwoPhaseParticipant> | readonly TwoPhaseParticipant[],
  ): Promise<{ recoveredCommitted: string[]; recoveredAborted: string[] }>;
}

function txCol(row: Record<string, unknown>, col: string): unknown {
  const u = col.toUpperCase();
  if (u in row) return row[u];
  const l = col.toLowerCase();
  if (l in row) return row[l];
  return undefined;
}

async function execDistSql(
  db: DistributedTxDatabase,
  sql: string,
  params: QueryParams = [],
): Promise<void> {
  if (typeof db.execute === 'function') await db.execute(sql, params);
  else if (typeof db.exec === 'function') await db.exec(sql, params);
  else await db.query(sql, params);
}

/**
 * Helper building a `TwoPhaseParticipant` over a `FirebirdDatabase` shard (`M33 Item 5`).
 *
 * Stages prepared intents in `"FB_2PC_PARTICIPANT$"` during `prepare(txId)`, validates an
 * optional SQL/JS invariant check, and applies them atomically on `commit(txId)` with
 * idempotent replay protection.
 */
export function createDatabaseParticipant(
  id: string,
  db: DistributedTxDatabase,
  plan: {
    readonly statements: ReadonlyArray<{ readonly sql: string; readonly params?: QueryParams }>;
    readonly validate?: (db: DistributedTxDatabase) => Promise<boolean | void>;
  },
): TwoPhaseParticipant {
  const partTbl = 'FB_2PC_PARTICIPANT$';

  const ensurePartTable = async (): Promise<void> => {
    const chk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [partTbl],
    );
    if (Number(txCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execDistSql(
        db,
        `CREATE TABLE "${partTbl}" (
          "TX_ID" VARCHAR(128) NOT NULL PRIMARY KEY,
          "STATUS" VARCHAR(16) NOT NULL,
          "STMTS_JSON" BLOB SUB_TYPE TEXT NOT NULL,
          "UPDATED_AT_MS" BIGINT NOT NULL
        )`,
      );
    }
  };

  return {
    id,
    async prepare(txId: string): Promise<boolean> {
      if (plan.validate) {
        const valid = await plan.validate(db);
        if (valid === false) return false;
      }
      await ensurePartTable();
      await execDistSql(
        db,
        `UPDATE OR INSERT INTO "${partTbl}" ("TX_ID", "STATUS", "STMTS_JSON", "UPDATED_AT_MS")
         VALUES (?, 'PREPARED', ?, ?) MATCHING ("TX_ID")`,
        [txId, JSON.stringify(plan.statements), Date.now()],
      );
      return true;
    },

    async commit(txId: string): Promise<void> {
      await ensurePartTable();
      const existing = await db.query<Record<string, unknown>>(
        `SELECT "STATUS", "STMTS_JSON" FROM "${partTbl}" WHERE "TX_ID" = ?`,
        [txId],
      );
      if (existing.rows.length === 0) return;
      const status = String(txCol(existing.rows[0]!, 'STATUS') ?? '').trim();
      if (status === 'COMMITTED') return; // Idempotent replay!

      const stmts = JSON.parse(String(txCol(existing.rows[0]!, 'STMTS_JSON') ?? '[]')) as Array<{
        sql: string;
        params?: QueryParams;
      }>;

      if (typeof db.transaction === 'function') {
        await db.transaction(async (tx) => {
          for (const st of stmts) {
            if (typeof tx.execute === 'function') await tx.execute(st.sql, st.params ?? []);
            else if (typeof tx.exec === 'function') await tx.exec(st.sql, st.params ?? []);
            else await tx.query(st.sql, st.params ?? []);
          }
          if (typeof tx.execute === 'function') {
            await tx.execute(
              `UPDATE "${partTbl}" SET "STATUS" = 'COMMITTED', "UPDATED_AT_MS" = ? WHERE "TX_ID" = ?`,
              [Date.now(), txId],
            );
          } else if (typeof tx.exec === 'function') {
            await tx.exec(
              `UPDATE "${partTbl}" SET "STATUS" = 'COMMITTED', "UPDATED_AT_MS" = ? WHERE "TX_ID" = ?`,
              [Date.now(), txId],
            );
          }
        });
      } else {
        for (const st of stmts) {
          await execDistSql(db, st.sql, st.params ?? []);
        }
        await execDistSql(
          db,
          `UPDATE "${partTbl}" SET "STATUS" = 'COMMITTED', "UPDATED_AT_MS" = ? WHERE "TX_ID" = ?`,
          [Date.now(), txId],
        );
      }
    },

    async abort(txId: string): Promise<void> {
      await ensurePartTable();
      await execDistSql(
        db,
        `UPDATE OR INSERT INTO "${partTbl}" ("TX_ID", "STATUS", "STMTS_JSON", "UPDATED_AT_MS")
         VALUES (?, 'ABORTED', '[]', ?) MATCHING ("TX_ID")`,
        [txId, Date.now()],
      );
    },
  };
}

let dtxSeq = 0;

/**
 * Create a durable Two-Phase Commit (`2PC`) coordinator persisted in `FB_2PC_TX$` (`M33 Item 5`).
 */
export async function createTwoPhaseCommitCoordinator(
  coordinatorDb: DistributedTxDatabase,
  options: { txTable?: string } = {},
): Promise<TwoPhaseCommitCoordinator> {
  const txTbl = (options.txTable ?? DEFAULT_2PC_TX_TABLE).trim().toUpperCase();

  const ensureTxTable = async (): Promise<void> => {
    const chk = await coordinatorDb.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [txTbl],
    );
    if (Number(txCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execDistSql(
        coordinatorDb,
        `CREATE TABLE "${txTbl}" (
          "TX_ID" VARCHAR(128) NOT NULL PRIMARY KEY,
          "TX_STATE" VARCHAR(16) NOT NULL,
          "PARTICIPANTS_JSON" VARCHAR(2048) NOT NULL,
          "ERROR_MSG" VARCHAR(512),
          "UPDATED_AT_MS" BIGINT NOT NULL
        )`,
      );
    }
  };

  const writeState = async (
    txId: string,
    state: TwoPhaseTxState,
    participantIds: readonly string[],
    errorMsg: string | null = null,
  ): Promise<void> => {
    await ensureTxTable();
    await execDistSql(
      coordinatorDb,
      `UPDATE OR INSERT INTO "${txTbl}" (
        "TX_ID", "TX_STATE", "PARTICIPANTS_JSON", "ERROR_MSG", "UPDATED_AT_MS"
      ) VALUES (?, ?, ?, ?, ?) MATCHING ("TX_ID")`,
      [txId, state, JSON.stringify(participantIds), errorMsg, Date.now()],
    );
  };

  await ensureTxTable();

  const listTransactions = async (): Promise<TwoPhaseTransactionRecord[]> => {
    const res = await coordinatorDb.query<Record<string, unknown>>(
      `SELECT "TX_ID", "TX_STATE", "PARTICIPANTS_JSON", "ERROR_MSG", "UPDATED_AT_MS"
         FROM "${txTbl}" ORDER BY "UPDATED_AT_MS" ASC`,
    );
    return res.rows.map((r) => ({
      txId: String(txCol(r, 'TX_ID') ?? '').trim(),
      state: String(txCol(r, 'TX_STATE') ?? 'PREPARING').trim() as TwoPhaseTxState,
      participantIds: JSON.parse(String(txCol(r, 'PARTICIPANTS_JSON') ?? '[]')) as string[],
      errorMessage: txCol(r, 'ERROR_MSG') ? String(txCol(r, 'ERROR_MSG')) : null,
      updatedAtMs: Number(txCol(r, 'UPDATED_AT_MS') ?? 0),
    }));
  };

  return {
    async executeDistributed(
      participants: readonly TwoPhaseParticipant[],
      customTxId?: string,
    ): Promise<TwoPhaseCommitResult> {
      const txId = customTxId ?? `2pc_${Date.now().toString(36)}_${++dtxSeq}`;
      const pIds = participants.map((p) => p.id);
      await writeState(txId, 'PREPARING', pIds);

      const prepared: TwoPhaseParticipant[] = [];
      let abortReason: string | undefined;

      // Phase 1: Voting / Prepare
      for (const p of participants) {
        try {
          const vote = await p.prepare(txId);
          if (vote === false) {
            abortReason = `Participant "${p.id}" voted ABORT`;
            break;
          }
          prepared.push(p);
        } catch (err) {
          abortReason = err instanceof Error ? err.message : String(err);
          break;
        }
      }

      if (abortReason !== undefined) {
        await writeState(txId, 'ABORTING', pIds, abortReason);
        for (const p of prepared) {
          await p.abort(txId).catch(() => undefined);
        }
        await writeState(txId, 'ABORTED', pIds, abortReason);
        return {
          txId,
          committed: false,
          state: 'ABORTED',
          participantIds: pIds,
          error: abortReason,
        };
      }

      // Phase 2: Durable Commit Decision Point -> Commit Participants
      await writeState(txId, 'COMMITTING', pIds);
      for (const p of participants) {
        await p.commit(txId);
      }
      await writeState(txId, 'COMMITTED', pIds);

      return {
        txId,
        committed: true,
        state: 'COMMITTED',
        participantIds: pIds,
      };
    },

    listTransactions,

    async recoverPending(registryInput) {
      const regMap = Array.isArray(registryInput)
        ? new Map(registryInput.map((p) => [p.id, p]))
        : (registryInput as ReadonlyMap<string, TwoPhaseParticipant>);

      const all = await listTransactions();
      const recoveredCommitted: string[] = [];
      const recoveredAborted: string[] = [];

      for (const rec of all) {
        if (rec.state === 'COMMITTING') {
          for (const pid of rec.participantIds) {
            const p = regMap.get(pid);
            if (p) await p.commit(rec.txId);
          }
          await writeState(rec.txId, 'COMMITTED', rec.participantIds, rec.errorMessage);
          recoveredCommitted.push(rec.txId);
        } else if (rec.state === 'PREPARING' || rec.state === 'ABORTING') {
          for (const pid of rec.participantIds) {
            const p = regMap.get(pid);
            if (p) await p.abort(rec.txId).catch(() => undefined);
          }
          await writeState(
            rec.txId,
            'ABORTED',
            rec.participantIds,
            rec.errorMessage ?? 'Aborted during crash recovery',
          );
          recoveredAborted.push(rec.txId);
        }
      }

      return { recoveredCommitted, recoveredAborted };
    },
  };
}

// ---------------------------------------------------------------------------
// Multi-Step Compensating Saga Orchestrator (`executeSaga`) (`M33 Item 5`)
// ---------------------------------------------------------------------------

export interface SagaStep<TCtx, TStepResult = unknown> {
  readonly name: string;
  run(context: TCtx): Promise<TStepResult>;
  compensate(context: TCtx, stepResult: TStepResult): Promise<void>;
}

export interface SagaExecutionResult<TCtx> {
  readonly status: 'completed' | 'compensated';
  readonly context: TCtx;
  readonly completedSteps: readonly string[];
  readonly compensatedSteps: readonly string[];
  readonly error?: Error;
}

export interface ExecutableSagaStep<TCtx> {
  readonly name: string;
  run(context: TCtx): Promise<unknown>;
  compensate(context: TCtx, stepResult: never): Promise<void>;
}

/**
 * Execute an ordered sequence of Saga steps and automatically run compensating
 * actions in reverse order if any step fails (`M33 Item 5`).
 */
export async function executeSaga<TCtx>(
  steps: ReadonlyArray<ExecutableSagaStep<TCtx>>,
  context: TCtx,
): Promise<SagaExecutionResult<TCtx>> {
  const completed: Array<{ step: ExecutableSagaStep<TCtx>; output: unknown }> = [];
  const compensatedSteps: string[] = [];

  for (const step of steps) {
    try {
      const output = await step.run(context);
      completed.push({ step, output });
    } catch (rawErr) {
      const error = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
      for (let i = completed.length - 1; i >= 0; i--) {
        const entry = completed[i]!;
        await (entry.step.compensate as (ctx: TCtx, out: unknown) => Promise<void>)(
          context,
          entry.output,
        );
        compensatedSteps.push(entry.step.name);
      }
      return {
        status: 'compensated',
        context,
        completedSteps: completed.map((c) => c.step.name),
        compensatedSteps,
        error,
      };
    }
  }

  return {
    status: 'completed',
    context,
    completedSteps: completed.map((c) => c.step.name),
    compensatedSteps: [],
  };
}
