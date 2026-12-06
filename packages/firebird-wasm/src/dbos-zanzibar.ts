/**
 * dbos-zanzibar.ts – `DBOS`-Style Transactional Durable Workflows (`@step`
 * Checkpointed Sagas) & Google `Zanzibar` / `OpenFGA` Relationship-Based
 * Access Control (`ReBAC`) Engine (`M38 Item 3`).
 */

import type { QueryParams, QueryResult, Row, TransactionOptions } from './types';

export const DEFAULT_DBOS_WORKFLOWS_TABLE = 'FB_DBOS_WORKFLOWS$';
export const DEFAULT_DBOS_STEPS_TABLE = 'FB_DBOS_STEPS$';
export const DEFAULT_ZANZIBAR_TUPLES_TABLE = 'FB_ZANZIBAR_TUPLES$';
export const DEFAULT_ZANZIBAR_MODEL_TABLE = 'FB_ZANZIBAR_MODEL$';

export interface DbosZanzibarDatabaseExecutor {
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

// ============================================================================
// 1. DBOS-Style Transactional Durable Workflows & Compensating Sagas
// ============================================================================

export type DurableWorkflowStatus = 'PENDING' | 'COMPLETED' | 'FAILED' | 'COMPENSATED';
export type DurableStepStatus = 'COMPLETED' | 'COMPENSATED';

export interface PersistedWorkflowInfo {
  readonly workflowId: string;
  readonly workflowName: string;
  readonly status: DurableWorkflowStatus;
  readonly completedSteps: number;
  readonly compensatedSteps: number;
  readonly errorMessage: string | null;
  readonly updatedAt: number;
}

export interface DurableStepOptions<R> {
  readonly compensate?: (result: R) => Promise<void> | void;
}

export interface DurableWorkflowContext {
  readonly workflowId: string;
  step<R>(
    stepName: string,
    fn: () => Promise<R> | R,
    options?: DurableStepOptions<R>,
  ): Promise<R>;
  txStep<R>(
    stepName: string,
    fn: (tx: {
      query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
      execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
      exec?(sql: string, params?: QueryParams): Promise<unknown>;
    }) => Promise<R>,
    options?: DurableStepOptions<R>,
  ): Promise<R>;
  sleepCheckpoint(stepName: string, durationMs: number): Promise<number>;
}

export interface WorkflowExecutionResult<T> {
  readonly workflowId: string;
  readonly status: DurableWorkflowStatus;
  readonly output?: T;
  readonly replayedSteps: number;
  readonly executedSteps: number;
  readonly compensatedSteps: number;
  readonly error?: string;
}

export interface DurableWorkflowEngine {
  init(): Promise<void>;
  runWorkflow<T>(
    options: {
      readonly workflowId: string;
      readonly workflowName: string;
      readonly input?: unknown;
      readonly compensateOnFailure?: boolean;
    },
    fn: (ctx: DurableWorkflowContext) => Promise<T>,
  ): Promise<WorkflowExecutionResult<T>>;
  getWorkflow(workflowId: string): Promise<PersistedWorkflowInfo | null>;
  listWorkflows(): Promise<PersistedWorkflowInfo[]>;
}

export async function fetchPersistedWorkflows(
  db: Pick<DbosZanzibarDatabaseExecutor, 'query'>,
  workflowsTable = DEFAULT_DBOS_WORKFLOWS_TABLE,
  stepsTable = DEFAULT_DBOS_STEPS_TABLE,
): Promise<PersistedWorkflowInfo[]> {
  const wfTbl = assertIdent(workflowsTable, 'workflows table');
  const stTbl = assertIdent(stepsTable, 'steps table');
  const check = await db.query<{ CNT: number }>(
    `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
    [wfTbl],
  );
  if (Number(check.rows[0]?.CNT ?? 0) === 0) return [];

  const wfRes = await db.query<{
    WORKFLOW_ID: string;
    WORKFLOW_NAME: string;
    STATUS: string;
    ERROR_MSG: string | null;
    UPDATED_AT: number;
  }>(`SELECT WORKFLOW_ID, WORKFLOW_NAME, STATUS, ERROR_MSG, UPDATED_AT FROM ${wfTbl} ORDER BY UPDATED_AT DESC, WORKFLOW_ID ASC`);

  const stRes = await db.query<{
    WORKFLOW_ID: string;
    STATUS: string;
  }>(`SELECT WORKFLOW_ID, STATUS FROM ${stTbl}`);

  const counts = new Map<string, { completed: number; compensated: number }>();
  for (const s of stRes.rows) {
    const id = String(s.WORKFLOW_ID);
    const entry = counts.get(id) ?? { completed: 0, compensated: 0 };
    if (String(s.STATUS) === 'COMPENSATED') entry.compensated += 1;
    else entry.completed += 1;
    counts.set(id, entry);
  }

  return wfRes.rows.map((r) => {
    const wfId = String(r.WORKFLOW_ID);
    const c = counts.get(wfId) ?? { completed: 0, compensated: 0 };
    return {
      workflowId: wfId,
      workflowName: String(r.WORKFLOW_NAME),
      status: String(r.STATUS) as DurableWorkflowStatus,
      completedSteps: c.completed,
      compensatedSteps: c.compensated,
      errorMessage: r.ERROR_MSG ?? null,
      updatedAt: Number(r.UPDATED_AT),
    };
  });
}

export async function createDurableWorkflowEngine(
  db: DbosZanzibarDatabaseExecutor,
  options: {
    readonly workflowsTable?: string;
    readonly stepsTable?: string;
    readonly now?: () => number;
  } = {},
): Promise<DurableWorkflowEngine> {
  const wfTable = assertIdent(options.workflowsTable ?? DEFAULT_DBOS_WORKFLOWS_TABLE, 'workflows table');
  const stTable = assertIdent(options.stepsTable ?? DEFAULT_DBOS_STEPS_TABLE, 'steps table');
  const nowFn = options.now ?? (() => Date.now());
  let initialized = false;

  async function ensureInit(): Promise<void> {
    if (initialized) return;
    const wfCheck = await db.query<{ CNT: number }>(
      `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [wfTable],
    );
    if (Number(wfCheck.rows[0]?.CNT ?? 0) === 0) {
      await runExec(
        db,
        `CREATE TABLE ${wfTable} (
          WORKFLOW_ID VARCHAR(128) NOT NULL PRIMARY KEY,
          WORKFLOW_NAME VARCHAR(128) NOT NULL,
          STATUS VARCHAR(24) NOT NULL,
          INPUT_JSON BLOB SUB_TYPE TEXT,
          OUTPUT_JSON BLOB SUB_TYPE TEXT,
          ERROR_MSG VARCHAR(1024),
          CREATED_AT BIGINT NOT NULL,
          UPDATED_AT BIGINT NOT NULL
        )`,
      );
    }

    const stCheck = await db.query<{ CNT: number }>(
      `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [stTable],
    );
    if (Number(stCheck.rows[0]?.CNT ?? 0) === 0) {
      await runExec(
        db,
        `CREATE TABLE ${stTable} (
          WORKFLOW_ID VARCHAR(128) NOT NULL,
          STEP_NAME VARCHAR(128) NOT NULL,
          STEP_SEQ INTEGER NOT NULL,
          STATUS VARCHAR(24) NOT NULL,
          OUTPUT_JSON BLOB SUB_TYPE TEXT NOT NULL,
          COMPLETED_AT BIGINT NOT NULL,
          PRIMARY KEY (WORKFLOW_ID, STEP_NAME)
        )`,
      );
    }
    initialized = true;
  }

  const engine: DurableWorkflowEngine = {
    init: ensureInit,

    async runWorkflow<T>(
      wfOpts: {
        readonly workflowId: string;
        readonly workflowName: string;
        readonly input?: unknown;
        readonly compensateOnFailure?: boolean;
      },
      fn: (ctx: DurableWorkflowContext) => Promise<T>,
    ): Promise<WorkflowExecutionResult<T>> {
      await ensureInit();
      const wfId = wfOpts.workflowId.trim();
      if (!wfId) throw new Error('workflowId is required');
      const now = nowFn();

      // Check idempotent completion first
      const existingWf = await db.query<{
        STATUS: string;
        OUTPUT_JSON: string | null;
      }>(`SELECT STATUS, OUTPUT_JSON FROM ${wfTable} WHERE WORKFLOW_ID = ?`, [wfId]);

      if (existingWf.rows[0] && String(existingWf.rows[0].STATUS) === 'COMPLETED') {
        const prevSteps = await db.query<{ CNT: number }>(
          `SELECT COUNT(*) AS CNT FROM ${stTable} WHERE WORKFLOW_ID = ? AND STATUS = 'COMPLETED'`,
          [wfId],
        );
        return {
          workflowId: wfId,
          status: 'COMPLETED',
          output: JSON.parse(String(existingWf.rows[0].OUTPUT_JSON ?? 'null')) as T,
          replayedSteps: Number(prevSteps.rows[0]?.CNT ?? 0),
          executedSteps: 0,
          compensatedSteps: 0,
        };
      }

      await runExec(
        db,
        `UPDATE OR INSERT INTO ${wfTable}
          (WORKFLOW_ID, WORKFLOW_NAME, STATUS, INPUT_JSON, OUTPUT_JSON, ERROR_MSG, CREATED_AT, UPDATED_AT)
         VALUES (?, ?, 'PENDING', ?, NULL, NULL, ?, ?)
         MATCHING (WORKFLOW_ID)`,
        [wfId, wfOpts.workflowName, JSON.stringify(wfOpts.input ?? null), now, now],
      );

      let seqCounter = 0;
      let replayedSteps = 0;
      let executedSteps = 0;
      const compensators: Array<{
        stepName: string;
        runCompensate: () => Promise<void>;
      }> = [];

      const ctx: DurableWorkflowContext = {
        workflowId: wfId,

        async step<R>(
          stepName: string,
          stepFn: () => Promise<R> | R,
          stepOpts?: DurableStepOptions<R>,
        ): Promise<R> {
          seqCounter += 1;
          const seq = seqCounter;
          const cached = await db.query<{ STATUS: string; OUTPUT_JSON: string }>(
            `SELECT STATUS, OUTPUT_JSON FROM ${stTable} WHERE WORKFLOW_ID = ? AND STEP_NAME = ?`,
            [wfId, stepName],
          );
          if (cached.rows[0] && String(cached.rows[0].STATUS) === 'COMPLETED') {
            const parsed = JSON.parse(String(cached.rows[0].OUTPUT_JSON)) as R;
            replayedSteps += 1;
            if (stepOpts?.compensate) {
              compensators.push({
                stepName,
                runCompensate: async () => {
                  await stepOpts.compensate!(parsed);
                },
              });
            }
            return parsed;
          }

          const out = await stepFn();
          executedSteps += 1;
          await runExec(
            db,
            `UPDATE OR INSERT INTO ${stTable}
              (WORKFLOW_ID, STEP_NAME, STEP_SEQ, STATUS, OUTPUT_JSON, COMPLETED_AT)
             VALUES (?, ?, ?, 'COMPLETED', ?, ?)
             MATCHING (WORKFLOW_ID, STEP_NAME)`,
            [wfId, stepName, seq, JSON.stringify(out ?? null), nowFn()],
          );
          if (stepOpts?.compensate) {
            compensators.push({
              stepName,
              runCompensate: async () => {
                await stepOpts.compensate!(out);
              },
            });
          }
          return out;
        },

        async txStep<R>(
          stepName: string,
          txFn: (tx: {
            query<RowT extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<RowT>>;
            execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
            exec?(sql: string, params?: QueryParams): Promise<unknown>;
          }) => Promise<R>,
          stepOpts?: DurableStepOptions<R>,
        ): Promise<R> {
          seqCounter += 1;
          const seq = seqCounter;
          const cached = await db.query<{ STATUS: string; OUTPUT_JSON: string }>(
            `SELECT STATUS, OUTPUT_JSON FROM ${stTable} WHERE WORKFLOW_ID = ? AND STEP_NAME = ?`,
            [wfId, stepName],
          );
          if (cached.rows[0] && String(cached.rows[0].STATUS) === 'COMPLETED') {
            const parsed = JSON.parse(String(cached.rows[0].OUTPUT_JSON)) as R;
            replayedSteps += 1;
            if (stepOpts?.compensate) {
              compensators.push({
                stepName,
                runCompensate: async () => {
                  await stepOpts.compensate!(parsed);
                },
              });
            }
            return parsed;
          }

          let out: R;
          if (db.transaction) {
            out = await db.transaction(async (tx) => {
              const res = await txFn(tx);
              await runExec(
                tx,
                `UPDATE OR INSERT INTO ${stTable}
                  (WORKFLOW_ID, STEP_NAME, STEP_SEQ, STATUS, OUTPUT_JSON, COMPLETED_AT)
                 VALUES (?, ?, ?, 'COMPLETED', ?, ?)
                 MATCHING (WORKFLOW_ID, STEP_NAME)`,
                [wfId, stepName, seq, JSON.stringify(res ?? null), nowFn()],
              );
              return res;
            });
          } else {
            out = await txFn(db);
            await runExec(
              db,
              `UPDATE OR INSERT INTO ${stTable}
                (WORKFLOW_ID, STEP_NAME, STEP_SEQ, STATUS, OUTPUT_JSON, COMPLETED_AT)
               VALUES (?, ?, ?, 'COMPLETED', ?, ?)
               MATCHING (WORKFLOW_ID, STEP_NAME)`,
              [wfId, stepName, seq, JSON.stringify(out ?? null), nowFn()],
            );
          }

          executedSteps += 1;
          if (stepOpts?.compensate) {
            compensators.push({
              stepName,
              runCompensate: async () => {
                await stepOpts.compensate!(out);
              },
            });
          }
          return out;
        },

        async sleepCheckpoint(stepName: string, durationMs: number): Promise<number> {
          return ctx.step(stepName, () => nowFn() + Math.max(0, durationMs));
        },
      };

      try {
        const output = await fn(ctx);
        await runExec(
          db,
          `UPDATE ${wfTable} SET STATUS = 'COMPLETED', OUTPUT_JSON = ?, ERROR_MSG = NULL, UPDATED_AT = ? WHERE WORKFLOW_ID = ?`,
          [JSON.stringify(output ?? null), nowFn(), wfId],
        );
        return {
          workflowId: wfId,
          status: 'COMPLETED',
          output,
          replayedSteps,
          executedSteps,
          compensatedSteps: 0,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        let compensatedSteps = 0;
        const shouldCompensate = wfOpts.compensateOnFailure ?? false;

        if (shouldCompensate && compensators.length > 0) {
          for (let i = compensators.length - 1; i >= 0; i--) {
            const c = compensators[i]!;
            await c.runCompensate();
            await runExec(
              db,
              `UPDATE ${stTable} SET STATUS = 'COMPENSATED' WHERE WORKFLOW_ID = ? AND STEP_NAME = ?`,
              [wfId, c.stepName],
            );
            compensatedSteps += 1;
          }
        }

        const finalStatus: DurableWorkflowStatus =
          compensatedSteps > 0 ? 'COMPENSATED' : 'FAILED';
        await runExec(
          db,
          `UPDATE ${wfTable} SET STATUS = ?, ERROR_MSG = ?, UPDATED_AT = ? WHERE WORKFLOW_ID = ?`,
          [finalStatus, errMsg.slice(0, 1000), nowFn(), wfId],
        );
        return {
          workflowId: wfId,
          status: finalStatus,
          replayedSteps,
          executedSteps,
          compensatedSteps,
          error: errMsg,
        };
      }
    },

    async getWorkflow(workflowId: string): Promise<PersistedWorkflowInfo | null> {
      const all = await engine.listWorkflows();
      return all.find((w) => w.workflowId === workflowId) ?? null;
    },

    async listWorkflows(): Promise<PersistedWorkflowInfo[]> {
      await ensureInit();
      return fetchPersistedWorkflows(db, wfTable, stTable);
    },
  };

  await ensureInit();
  return engine;
}

// ============================================================================
// 2. Google Zanzibar / OpenFGA Relationship-Based Access Control (ReBAC)
// ============================================================================

export interface ZanzibarTuple {
  /** Target object in `type:id` form, e.g. `'doc:roadmap'`. */
  readonly object: string;
  /** Relation name, e.g. `'viewer'`, `'editor'`, `'owner'`, `'parent'`. */
  readonly relation: string;
  /** Subject in `type:id` or userset `type:id#relation` form, e.g. `'user:alice'` or `'team:core#member'`. */
  readonly user: string;
}

export interface ZanzibarRelationRule {
  /** Concentric relations on the same object that imply this relation (e.g. `['owner', 'editor']`). */
  readonly inheritsFrom?: readonly string[];
  /**
   * Tuple-to-userset traversal rules: e.g. `{ tupleset: 'parent', computedUserset: 'viewer' }`
   * means if `(doc:1, parent, folder:eng)` exists and user has `viewer` on `folder:eng`,
   * then user has `viewer` on `doc:1`.
   */
  readonly tupleToUserset?: ReadonlyArray<{
    readonly tupleset: string;
    readonly computedUserset: string;
  }>;
}

export interface ZanzibarNamespaceConfig {
  readonly typeName: string;
  readonly relations: Readonly<Record<string, ZanzibarRelationRule>>;
}

export interface ZanzibarCheckResult {
  readonly allowed: boolean;
  readonly resolutionPath: string[];
}

export interface ZanzibarEngine {
  init(): Promise<void>;
  defineNamespace(config: ZanzibarNamespaceConfig): Promise<void>;
  writeTuples(tuples: readonly ZanzibarTuple[]): Promise<number>;
  deleteTuples(tuples: readonly ZanzibarTuple[]): Promise<number>;
  check(query: ZanzibarTuple): Promise<ZanzibarCheckResult>;
  expand(target: { readonly object: string; readonly relation: string }): Promise<string[]>;
  listAllowedObjects(query: {
    readonly user: string;
    readonly relation: string;
    readonly objectType: string;
  }): Promise<string[]>;
  listTuples(): Promise<ZanzibarTuple[]>;
}

function splitObjectRef(ref: string): { type: string; id: string } {
  const idx = ref.indexOf(':');
  if (idx <= 0 || idx === ref.length - 1) {
    throw new Error(`Invalid Zanzibar object reference "${ref}" (expected "type:id")`);
  }
  return { type: ref.slice(0, idx), id: ref.slice(idx + 1) };
}

function splitSubjectRef(user: string): {
  type: string;
  id: string;
  subjectRelation: string | null;
} {
  const hashIdx = user.indexOf('#');
  if (hashIdx > 0) {
    const objPart = user.slice(0, hashIdx);
    const relPart = user.slice(hashIdx + 1);
    const { type, id } = splitObjectRef(objPart);
    return { type, id, subjectRelation: relPart };
  }
  const { type, id } = splitObjectRef(user);
  return { type, id, subjectRelation: null };
}

export async function fetchPersistedZanzibarTuples(
  db: Pick<DbosZanzibarDatabaseExecutor, 'query'>,
  tuplesTable = DEFAULT_ZANZIBAR_TUPLES_TABLE,
): Promise<ZanzibarTuple[]> {
  const tbl = assertIdent(tuplesTable, 'zanzibar tuples table');
  const check = await db.query<{ CNT: number }>(
    `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
    [tbl],
  );
  if (Number(check.rows[0]?.CNT ?? 0) === 0) return [];

  const res = await db.query<{
    OBJECT_REF: string;
    RELATION_NAME: string;
    USER_REF: string;
  }>(`SELECT OBJECT_REF, RELATION_NAME, USER_REF FROM ${tbl} ORDER BY OBJECT_REF, RELATION_NAME, USER_REF`);

  return res.rows.map((r) => ({
    object: String(r.OBJECT_REF),
    relation: String(r.RELATION_NAME),
    user: String(r.USER_REF),
  }));
}

export async function createZanzibarEngine(
  db: DbosZanzibarDatabaseExecutor,
  options: {
    readonly tuplesTable?: string;
    readonly modelTable?: string;
    readonly maxDepth?: number;
  } = {},
): Promise<ZanzibarEngine> {
  const tuplesTable = assertIdent(options.tuplesTable ?? DEFAULT_ZANZIBAR_TUPLES_TABLE, 'tuples table');
  const modelTable = assertIdent(options.modelTable ?? DEFAULT_ZANZIBAR_MODEL_TABLE, 'model table');
  const maxDepth = options.maxDepth ?? 16;
  let initialized = false;

  async function ensureInit(): Promise<void> {
    if (initialized) return;
    const tCheck = await db.query<{ CNT: number }>(
      `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [tuplesTable],
    );
    if (Number(tCheck.rows[0]?.CNT ?? 0) === 0) {
      await runExec(
        db,
        `CREATE TABLE ${tuplesTable} (
          OBJECT_REF VARCHAR(128) NOT NULL,
          OBJECT_TYPE VARCHAR(64) NOT NULL,
          RELATION_NAME VARCHAR(64) NOT NULL,
          USER_REF VARCHAR(128) NOT NULL,
          PRIMARY KEY (OBJECT_REF, RELATION_NAME, USER_REF)
        )`,
      );
    }

    const mCheck = await db.query<{ CNT: number }>(
      `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [modelTable],
    );
    if (Number(mCheck.rows[0]?.CNT ?? 0) === 0) {
      await runExec(
        db,
        `CREATE TABLE ${modelTable} (
          TYPE_NAME VARCHAR(64) NOT NULL PRIMARY KEY,
          RELATIONS_JSON BLOB SUB_TYPE TEXT NOT NULL
        )`,
      );
    }
    initialized = true;
  }

  async function loadGraphState(): Promise<{
    tuples: ZanzibarTuple[];
    models: Map<string, Record<string, ZanzibarRelationRule>>;
  }> {
    const [tuples, modelRes] = await Promise.all([
      fetchPersistedZanzibarTuples(db, tuplesTable),
      db.query<{ TYPE_NAME: string; RELATIONS_JSON: string }>(
        `SELECT TYPE_NAME, RELATIONS_JSON FROM ${modelTable}`,
      ),
    ]);
    const models = new Map<string, Record<string, ZanzibarRelationRule>>();
    for (const m of modelRes.rows) {
      models.set(
        String(m.TYPE_NAME),
        JSON.parse(String(m.RELATIONS_JSON)) as Record<string, ZanzibarRelationRule>,
      );
    }
    return { tuples, models };
  }

  function evalCheckInMemory(
    targetObject: string,
    targetRelation: string,
    targetUser: string,
    tuples: readonly ZanzibarTuple[],
    models: Map<string, Record<string, ZanzibarRelationRule>>,
    visited: Set<string>,
    depth: number,
  ): string[] | null {
    if (depth > maxDepth) return null;
    const visitKey = `${targetObject}#${targetRelation}@${targetUser}`;
    if (visited.has(visitKey)) return null;
    visited.add(visitKey);

    const stepLabel = `${targetObject}#${targetRelation}`;

    // 1. Direct tuple or wildcard or userset tuple `(object, relation, group:x#member)`
    for (const t of tuples) {
      if (t.object !== targetObject || t.relation !== targetRelation) continue;
      if (t.user === targetUser || t.user === `${splitSubjectRef(targetUser).type}:*`) {
        return [`${stepLabel}@${t.user}`];
      }
      const subj = splitSubjectRef(t.user);
      if (subj.subjectRelation) {
        const subObj = `${subj.type}:${subj.id}`;
        const subPath = evalCheckInMemory(
          subObj,
          subj.subjectRelation,
          targetUser,
          tuples,
          models,
          visited,
          depth + 1,
        );
        if (subPath) {
          return [stepLabel, ...subPath];
        }
      }
    }

    // 2. Namespace rewrite rules (concentric `inheritsFrom` & `tupleToUserset`)
    const { type: objType } = splitObjectRef(targetObject);
    const nsRules = models.get(objType)?.[targetRelation];
    if (!nsRules) return null;

    for (const impliedRel of nsRules.inheritsFrom ?? []) {
      const subPath = evalCheckInMemory(
        targetObject,
        impliedRel,
        targetUser,
        tuples,
        models,
        visited,
        depth + 1,
      );
      if (subPath) {
        return [stepLabel, ...subPath];
      }
    }

    for (const ttu of nsRules.tupleToUserset ?? []) {
      for (const linkTuple of tuples) {
        if (linkTuple.object !== targetObject || linkTuple.relation !== ttu.tupleset) {
          continue;
        }
        const parentObj = linkTuple.user.includes('#')
          ? linkTuple.user.slice(0, linkTuple.user.indexOf('#'))
          : linkTuple.user;
        const subPath = evalCheckInMemory(
          parentObj,
          ttu.computedUserset,
          targetUser,
          tuples,
          models,
          visited,
          depth + 1,
        );
        if (subPath) {
          return [`${stepLabel}->${ttu.tupleset}(${parentObj})`, ...subPath];
        }
      }
    }

    return null;
  }

  const engine: ZanzibarEngine = {
    init: ensureInit,

    async defineNamespace(config: ZanzibarNamespaceConfig): Promise<void> {
      await ensureInit();
      await runExec(
        db,
        `UPDATE OR INSERT INTO ${modelTable} (TYPE_NAME, RELATIONS_JSON) VALUES (?, ?) MATCHING (TYPE_NAME)`,
        [config.typeName.trim(), JSON.stringify(config.relations)],
      );
    },

    async writeTuples(tuples: readonly ZanzibarTuple[]): Promise<number> {
      await ensureInit();
      let written = 0;
      for (const t of tuples) {
        const { type: objType } = splitObjectRef(t.object);
        splitSubjectRef(t.user); // validates subject syntax
        await runExec(
          db,
          `UPDATE OR INSERT INTO ${tuplesTable} (OBJECT_REF, OBJECT_TYPE, RELATION_NAME, USER_REF)
           VALUES (?, ?, ?, ?)
           MATCHING (OBJECT_REF, RELATION_NAME, USER_REF)`,
          [t.object, objType, t.relation, t.user],
        );
        written += 1;
      }
      return written;
    },

    async deleteTuples(tuples: readonly ZanzibarTuple[]): Promise<number> {
      await ensureInit();
      let removed = 0;
      for (const t of tuples) {
        await runExec(
          db,
          `DELETE FROM ${tuplesTable} WHERE OBJECT_REF = ? AND RELATION_NAME = ? AND USER_REF = ?`,
          [t.object, t.relation, t.user],
        );
        removed += 1;
      }
      return removed;
    },

    async check(query: ZanzibarTuple): Promise<ZanzibarCheckResult> {
      await ensureInit();
      const { tuples, models } = await loadGraphState();
      const path = evalCheckInMemory(
        query.object,
        query.relation,
        query.user,
        tuples,
        models,
        new Set<string>(),
        0,
      );
      return {
        allowed: path !== null,
        resolutionPath: path ?? [],
      };
    },

    async expand(target: { readonly object: string; readonly relation: string }): Promise<string[]> {
      await ensureInit();
      const { tuples, models } = await loadGraphState();
      const candidateUsers = new Set<string>();
      for (const t of tuples) {
        if (!t.user.includes('#')) {
          candidateUsers.add(t.user);
        }
      }
      const allowedUsers: string[] = [];
      for (const u of candidateUsers) {
        const path = evalCheckInMemory(
          target.object,
          target.relation,
          u,
          tuples,
          models,
          new Set<string>(),
          0,
        );
        if (path !== null) allowedUsers.push(u);
      }
      return allowedUsers.sort();
    },

    async listAllowedObjects(query: {
      readonly user: string;
      readonly relation: string;
      readonly objectType: string;
    }): Promise<string[]> {
      await ensureInit();
      const { tuples, models } = await loadGraphState();
      const candidateObjs = new Set<string>();
      for (const t of tuples) {
        if (t.object.startsWith(`${query.objectType}:`)) {
          candidateObjs.add(t.object);
        }
      }
      const allowed: string[] = [];
      for (const obj of candidateObjs) {
        const path = evalCheckInMemory(
          obj,
          query.relation,
          query.user,
          tuples,
          models,
          new Set<string>(),
          0,
        );
        if (path !== null) allowed.push(obj);
      }
      return allowed.sort();
    },

    async listTuples(): Promise<ZanzibarTuple[]> {
      await ensureInit();
      return fetchPersistedZanzibarTuples(db, tuplesTable);
    },
  };

  await ensureInit();
  return engine;
}
