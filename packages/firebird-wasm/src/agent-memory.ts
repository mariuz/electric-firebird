/**
 * agent-memory.ts – Bi-Temporal Agentic Memory Store, Relevance/Recency/Importance
 * Decay Reranker & LangGraph / Vercel AI Thread State Checkpointer
 * (`createAgentMemoryStore`, `FB_AGENT_MEMORY$`, `FB_AGENT_CHECKPOINTS$`) (`M36 Item 4`).
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_AGENT_MEMORY_TABLE = 'FB_AGENT_MEMORY$';
export const DEFAULT_AGENT_CHECKPOINTS_TABLE = 'FB_AGENT_CHECKPOINTS$';

export type AgentMemoryKind = 'episode' | 'fact' | 'summary';

export interface AgentMemoryDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface AgentMemoryRecord {
  readonly id: string;
  readonly namespace: string;
  readonly kind: AgentMemoryKind;
  readonly threadId: string | null;
  readonly role: string | null;
  readonly subject: string | null;
  readonly predicate: string | null;
  readonly object: string | null;
  readonly content: string;
  readonly importance: number;
  readonly validFromMs: number;
  readonly invalidatedAtMs: number | null;
  readonly metadata: Record<string, unknown>;
}

export interface AgentMemoryRecallHit extends AgentMemoryRecord {
  readonly relevanceScore: number;
  readonly recencyScore: number;
  readonly compositeScore: number;
}

export interface AddEpisodeInput {
  readonly namespace: string;
  readonly threadId?: string;
  readonly role?: 'user' | 'assistant' | 'system' | 'tool';
  readonly content: string;
  readonly importance?: number;
  readonly embedding?: readonly number[] | Float32Array;
  readonly timestampMs?: number;
  readonly metadata?: Record<string, unknown>;
}

export interface UpsertFactInput {
  readonly namespace: string;
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly importance?: number;
  readonly embedding?: readonly number[] | Float32Array;
  readonly validFromMs?: number;
  readonly metadata?: Record<string, unknown>;
}

export interface RecallMemoriesOptions {
  readonly namespace: string;
  readonly query: string;
  readonly queryEmbedding?: readonly number[] | Float32Array;
  readonly kinds?: readonly AgentMemoryKind[];
  /** Bi-temporal point-in-time query (`validFromMs <= asOfMs < invalidatedAtMs`). */
  readonly asOfMs?: number;
  readonly includeInvalidated?: boolean;
  readonly k?: number;
  /** Relevance weight. @default 0.55 */
  readonly alphaRelevance?: number;
  /** Exponential recency decay weight. @default 0.25 */
  readonly betaRecency?: number;
  /** Importance weight. @default 0.20 */
  readonly gammaImportance?: number;
  /** Recency decay half-life in ms. @default 86_400_000 (24h) */
  readonly halfLifeMs?: number;
  readonly nowMs?: number;
}

export interface AgentCheckpointRecord<TState = Record<string, unknown>> {
  readonly threadId: string;
  readonly checkpointId: string;
  readonly parentCheckpointId: string | null;
  readonly step: number;
  readonly channelValues: TState;
  readonly metadata: Record<string, unknown>;
  readonly createdAtMs: number;
}

export interface AgentToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>): Promise<unknown>;
}

export interface AgentMemoryStoreHandle {
  readonly memoryTable: string;
  readonly checkpointsTable: string;
  addEpisode(input: AddEpisodeInput): Promise<AgentMemoryRecord>;
  upsertFact(
    input: UpsertFactInput,
  ): Promise<{ record: AgentMemoryRecord; supersededId: string | null }>;
  recall(options: RecallMemoriesOptions): Promise<AgentMemoryRecallHit[]>;
  compactEpisodes(options: {
    readonly namespace: string;
    readonly threadId?: string;
    readonly keepRecentCount?: number;
    readonly nowMs?: number;
    readonly summarize?: (episodes: readonly AgentMemoryRecord[]) => string | Promise<string>;
  }): Promise<{ compactedCount: number; summaryRecord: AgentMemoryRecord | null }>;
  putCheckpoint<TState = Record<string, unknown>>(input: {
    readonly threadId: string;
    readonly checkpointId?: string;
    readonly parentCheckpointId?: string | null;
    readonly step: number;
    readonly channelValues: TState;
    readonly metadata?: Record<string, unknown>;
    readonly createdAtMs?: number;
  }): Promise<AgentCheckpointRecord<TState>>;
  getCheckpoint<TState = Record<string, unknown>>(options: {
    readonly threadId: string;
    readonly checkpointId?: string;
  }): Promise<AgentCheckpointRecord<TState> | null>;
  listCheckpoints<TState = Record<string, unknown>>(options: {
    readonly threadId: string;
    readonly limit?: number;
  }): Promise<Array<AgentCheckpointRecord<TState>>>;
  asAgentTools(namespace: string): readonly AgentToolDefinition[];
}

function readCol(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const u = col.toUpperCase();
  if (u in row) return row[u];
  return row[col.toLowerCase()];
}

async function execMemSql(
  db: AgentMemoryDatabaseExecutor,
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

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
}

function lexicalSimilarity(query: string, doc: string): number {
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return 0;
  const docSet = new Set(tokenize(doc));
  if (docSet.size === 0) return 0;
  let hits = 0;
  for (const qt of qTokens) {
    if (docSet.has(qt)) hits++;
  }
  return hits / qTokens.length;
}

function cosineSim(
  a: readonly number[] | Float32Array,
  b: readonly number[] | Float32Array,
): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : Math.max(0, (dot / denom + 1) / 2);
}

function parseRowToMemory(r: Record<string, unknown>): {
  record: AgentMemoryRecord;
  embedding: number[] | null;
} {
  const metaRaw = readCol(r, 'METADATA_JSON');
  let metadata: Record<string, unknown> = {};
  if (typeof metaRaw === 'string' && metaRaw) {
    try {
      metadata = JSON.parse(metaRaw) as Record<string, unknown>;
    } catch {
      metadata = {};
    }
  }
  const embRaw = readCol(r, 'EMBEDDING_JSON');
  let embedding: number[] | null = null;
  if (typeof embRaw === 'string' && embRaw) {
    try {
      embedding = JSON.parse(embRaw) as number[];
    } catch {
      embedding = null;
    }
  }
  const invRaw = readCol(r, 'INVALIDATED_AT_MS');
  return {
    embedding,
    record: {
      id: String(readCol(r, 'MEMORY_ID') ?? ''),
      namespace: String(readCol(r, 'NAMESPACE') ?? ''),
      kind: String(readCol(r, 'MEMORY_KIND') ?? 'episode') as AgentMemoryKind,
      threadId: readCol(r, 'THREAD_ID') != null ? String(readCol(r, 'THREAD_ID')) : null,
      role: readCol(r, 'ROLE_NAME') != null ? String(readCol(r, 'ROLE_NAME')) : null,
      subject: readCol(r, 'SUBJECT') != null ? String(readCol(r, 'SUBJECT')) : null,
      predicate: readCol(r, 'PREDICATE') != null ? String(readCol(r, 'PREDICATE')) : null,
      object: readCol(r, 'OBJECT_VAL') != null ? String(readCol(r, 'OBJECT_VAL')) : null,
      content: String(readCol(r, 'CONTENT_TEXT') ?? ''),
      importance: Number(readCol(r, 'IMPORTANCE') ?? 0.5),
      validFromMs: Number(readCol(r, 'VALID_FROM_MS') ?? 0),
      invalidatedAtMs: invRaw != null ? Number(invRaw) : null,
      metadata,
    },
  };
}

/**
 * Create a bi-temporal agentic memory store & LangGraph-compatible state checkpointer (`M36 Item 4`).
 */
export async function createAgentMemoryStore(
  db: AgentMemoryDatabaseExecutor,
  options?: {
    memoryTable?: string;
    checkpointsTable?: string;
  },
): Promise<AgentMemoryStoreHandle> {
  const memoryTable = options?.memoryTable ?? DEFAULT_AGENT_MEMORY_TABLE;
  const checkpointsTable = options?.checkpointsTable ?? DEFAULT_AGENT_CHECKPOINTS_TABLE;
  let idSeq = 1;
  const nextId = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${idSeq++}`;

  const mChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [memoryTable],
  );
  if (Number(readCol(mChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execMemSql(
      db,
      `CREATE TABLE "${memoryTable}" (
        "MEMORY_ID" VARCHAR(96) NOT NULL PRIMARY KEY,
        "NAMESPACE" VARCHAR(128) NOT NULL,
        "MEMORY_KIND" VARCHAR(24) NOT NULL,
        "THREAD_ID" VARCHAR(128),
        "ROLE_NAME" VARCHAR(32),
        "SUBJECT" VARCHAR(190),
        "PREDICATE" VARCHAR(190),
        "OBJECT_VAL" VARCHAR(512),
        "CONTENT_TEXT" BLOB SUB_TYPE TEXT NOT NULL,
        "IMPORTANCE" DOUBLE PRECISION DEFAULT 0.5 NOT NULL,
        "VALID_FROM_MS" BIGINT NOT NULL,
        "INVALIDATED_AT_MS" BIGINT,
        "EMBEDDING_JSON" BLOB SUB_TYPE TEXT,
        "METADATA_JSON" BLOB SUB_TYPE TEXT
      )`,
    );
  }

  const cChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [checkpointsTable],
  );
  if (Number(readCol(cChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execMemSql(
      db,
      `CREATE TABLE "${checkpointsTable}" (
        "THREAD_ID" VARCHAR(128) NOT NULL,
        "CHECKPOINT_ID" VARCHAR(96) NOT NULL,
        "PARENT_CHECKPOINT_ID" VARCHAR(96),
        "STEP_NO" INTEGER NOT NULL,
        "STATE_JSON" BLOB SUB_TYPE TEXT NOT NULL,
        "METADATA_JSON" BLOB SUB_TYPE TEXT,
        "CREATED_AT_MS" BIGINT NOT NULL,
        PRIMARY KEY ("THREAD_ID", "CHECKPOINT_ID")
      )`,
    );
  }

  const store: AgentMemoryStoreHandle = {
    memoryTable,
    checkpointsTable,

    async addEpisode(input) {
      const id = nextId('ep');
      const ts = input.timestampMs ?? Date.now();
      const importance = Math.min(1, Math.max(0, input.importance ?? 0.5));
      const meta = input.metadata ?? {};
      const embJson = input.embedding ? JSON.stringify(Array.from(input.embedding)) : null;

      await execMemSql(
        db,
        `INSERT INTO "${memoryTable}"
           ("MEMORY_ID", "NAMESPACE", "MEMORY_KIND", "THREAD_ID", "ROLE_NAME",
            "SUBJECT", "PREDICATE", "OBJECT_VAL", "CONTENT_TEXT", "IMPORTANCE",
            "VALID_FROM_MS", "INVALIDATED_AT_MS", "EMBEDDING_JSON", "METADATA_JSON")
         VALUES (?, ?, 'episode', ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL, ?, ?)`,
        [
          id,
          input.namespace,
          input.threadId ?? null,
          input.role ?? 'user',
          input.content,
          importance,
          ts,
          embJson,
          JSON.stringify(meta),
        ],
      );

      return {
        id,
        namespace: input.namespace,
        kind: 'episode',
        threadId: input.threadId ?? null,
        role: input.role ?? 'user',
        subject: null,
        predicate: null,
        object: null,
        content: input.content,
        importance,
        validFromMs: ts,
        invalidatedAtMs: null,
        metadata: meta,
      };
    },

    async upsertFact(input) {
      const ts = input.validFromMs ?? Date.now();
      const importance = Math.min(1, Math.max(0, input.importance ?? 0.8));
      const meta = input.metadata ?? {};
      const embJson = input.embedding ? JSON.stringify(Array.from(input.embedding)) : null;
      const content = `${input.subject} ${input.predicate} ${input.object}`;

      // Check for an active fact on the same `(namespace, subject, predicate)`
      const activeRes = await db.query<Record<string, unknown>>(
        `SELECT * FROM "${memoryTable}"
         WHERE "NAMESPACE" = ? AND "MEMORY_KIND" = 'fact'
           AND "SUBJECT" = ? AND "PREDICATE" = ?
           AND "INVALIDATED_AT_MS" IS NULL`,
        [input.namespace, input.subject, input.predicate],
      );

      let supersededId: string | null = null;
      if (activeRes.rows.length > 0) {
        const prev = parseRowToMemory(activeRes.rows[0]!).record;
        if (prev.object === input.object) {
          await execMemSql(
            db,
            `UPDATE "${memoryTable}" SET "IMPORTANCE" = ?, "METADATA_JSON" = ? WHERE "MEMORY_ID" = ?`,
            [importance, JSON.stringify(meta), prev.id],
          );
          return {
            record: { ...prev, importance, metadata: meta },
            supersededId: null,
          };
        }
        supersededId = prev.id;
        await execMemSql(
          db,
          `UPDATE "${memoryTable}" SET "INVALIDATED_AT_MS" = ? WHERE "MEMORY_ID" = ?`,
          [ts, prev.id],
        );
      }

      const id = nextId('fact');
      await execMemSql(
        db,
        `INSERT INTO "${memoryTable}"
           ("MEMORY_ID", "NAMESPACE", "MEMORY_KIND", "THREAD_ID", "ROLE_NAME",
            "SUBJECT", "PREDICATE", "OBJECT_VAL", "CONTENT_TEXT", "IMPORTANCE",
            "VALID_FROM_MS", "INVALIDATED_AT_MS", "EMBEDDING_JSON", "METADATA_JSON")
         VALUES (?, ?, 'fact', NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        [
          id,
          input.namespace,
          input.subject,
          input.predicate,
          input.object,
          content,
          importance,
          ts,
          embJson,
          JSON.stringify(meta),
        ],
      );

      return {
        supersededId,
        record: {
          id,
          namespace: input.namespace,
          kind: 'fact',
          threadId: null,
          role: null,
          subject: input.subject,
          predicate: input.predicate,
          object: input.object,
          content,
          importance,
          validFromMs: ts,
          invalidatedAtMs: null,
          metadata: meta,
        },
      };
    },

    async recall(recallOpts) {
      const k = Math.max(1, recallOpts.k ?? 10);
      const alpha = recallOpts.alphaRelevance ?? 0.55;
      const beta = recallOpts.betaRecency ?? 0.25;
      const gamma = recallOpts.gammaImportance ?? 0.2;
      const halfLifeMs = Math.max(1, recallOpts.halfLifeMs ?? 86_400_000);
      const refNow = recallOpts.asOfMs ?? recallOpts.nowMs ?? Date.now();
      const allowedKinds = recallOpts.kinds ? new Set(recallOpts.kinds) : null;

      const res = await db.query<Record<string, unknown>>(
        `SELECT * FROM "${memoryTable}" WHERE "NAMESPACE" = ?`,
        [recallOpts.namespace],
      );

      const hits: AgentMemoryRecallHit[] = [];
      for (const raw of res.rows) {
        const { record, embedding } = parseRowToMemory(raw);
        if (allowedKinds && !allowedKinds.has(record.kind)) continue;

        if (recallOpts.asOfMs !== undefined) {
          if (record.validFromMs > recallOpts.asOfMs) continue;
          if (record.invalidatedAtMs !== null && record.invalidatedAtMs <= recallOpts.asOfMs) {
            continue;
          }
        } else if (!recallOpts.includeInvalidated && record.invalidatedAtMs !== null) {
          continue;
        }

        const lex = lexicalSimilarity(recallOpts.query, record.content);
        const vecSim =
          recallOpts.queryEmbedding && embedding
            ? cosineSim(recallOpts.queryEmbedding, embedding)
            : null;
        const relevanceScore = vecSim !== null ? 0.7 * vecSim + 0.3 * lex : lex;

        const ageMs = Math.max(0, refNow - record.validFromMs);
        const recencyScore = Math.exp((-Math.LN2 * ageMs) / halfLifeMs);
        const compositeScore =
          alpha * relevanceScore + beta * recencyScore + gamma * record.importance;

        hits.push({
          ...record,
          relevanceScore,
          recencyScore,
          compositeScore,
        });
      }

      hits.sort((a, b) => b.compositeScore - a.compositeScore);
      return hits.slice(0, k);
    },

    async compactEpisodes(compactOpts) {
      const keepRecent = Math.max(0, compactOpts.keepRecentCount ?? 2);
      const nowMs = compactOpts.nowMs ?? Date.now();
      const params: unknown[] = [compactOpts.namespace];
      let whereThread = '';
      if (compactOpts.threadId) {
        whereThread = ' AND "THREAD_ID" = ?';
        params.push(compactOpts.threadId);
      }

      const res = await db.query<Record<string, unknown>>(
        `SELECT * FROM "${memoryTable}"
         WHERE "NAMESPACE" = ? AND "MEMORY_KIND" = 'episode'
           AND "INVALIDATED_AT_MS" IS NULL${whereThread}
         ORDER BY "VALID_FROM_MS" ASC`,
        params as QueryParams,
      );

      const episodes = res.rows.map((r) => parseRowToMemory(r).record);
      if (episodes.length <= keepRecent) {
        return { compactedCount: 0, summaryRecord: null };
      }

      const toCompact = episodes.slice(0, episodes.length - keepRecent);
      const summaryText = compactOpts.summarize
        ? await compactOpts.summarize(toCompact)
        : toCompact.map((e) => `[${e.role ?? 'turn'}] ${e.content}`).join(' | ');

      for (const ep of toCompact) {
        await execMemSql(
          db,
          `UPDATE "${memoryTable}" SET "INVALIDATED_AT_MS" = ? WHERE "MEMORY_ID" = ?`,
          [nowMs, ep.id],
        );
      }

      const sumId = nextId('sum');
      await execMemSql(
        db,
        `INSERT INTO "${memoryTable}"
           ("MEMORY_ID", "NAMESPACE", "MEMORY_KIND", "THREAD_ID", "ROLE_NAME",
            "SUBJECT", "PREDICATE", "OBJECT_VAL", "CONTENT_TEXT", "IMPORTANCE",
            "VALID_FROM_MS", "INVALIDATED_AT_MS", "EMBEDDING_JSON", "METADATA_JSON")
         VALUES (?, ?, 'summary', ?, 'system', NULL, NULL, NULL, ?, 0.85, ?, NULL, NULL, ?)`,
        [
          sumId,
          compactOpts.namespace,
          compactOpts.threadId ?? null,
          summaryText,
          nowMs,
          JSON.stringify({ compactedIds: toCompact.map((e) => e.id) }),
        ],
      );

      return {
        compactedCount: toCompact.length,
        summaryRecord: {
          id: sumId,
          namespace: compactOpts.namespace,
          kind: 'summary',
          threadId: compactOpts.threadId ?? null,
          role: 'system',
          subject: null,
          predicate: null,
          object: null,
          content: summaryText,
          importance: 0.85,
          validFromMs: nowMs,
          invalidatedAtMs: null,
          metadata: { compactedIds: toCompact.map((e) => e.id) },
        },
      };
    },

    async putCheckpoint<TState = Record<string, unknown>>(input: {
      readonly threadId: string;
      readonly checkpointId?: string;
      readonly parentCheckpointId?: string | null;
      readonly step: number;
      readonly channelValues: TState;
      readonly metadata?: Record<string, unknown>;
      readonly createdAtMs?: number;
    }): Promise<AgentCheckpointRecord<TState>> {
      const ckptId = input.checkpointId ?? nextId('ckpt');
      const createdAtMs = input.createdAtMs ?? Date.now();
      const meta = input.metadata ?? {};

      await execMemSql(
        db,
        `UPDATE OR INSERT INTO "${checkpointsTable}"
           ("THREAD_ID", "CHECKPOINT_ID", "PARENT_CHECKPOINT_ID", "STEP_NO",
            "STATE_JSON", "METADATA_JSON", "CREATED_AT_MS")
         VALUES (?, ?, ?, ?, ?, ?, ?)
         MATCHING ("THREAD_ID", "CHECKPOINT_ID")`,
        [
          input.threadId,
          ckptId,
          input.parentCheckpointId ?? null,
          input.step,
          JSON.stringify(input.channelValues),
          JSON.stringify(meta),
          createdAtMs,
        ],
      );

      return {
        threadId: input.threadId,
        checkpointId: ckptId,
        parentCheckpointId: input.parentCheckpointId ?? null,
        step: input.step,
        channelValues: input.channelValues,
        metadata: meta,
        createdAtMs,
      };
    },

    async getCheckpoint<TState = Record<string, unknown>>(getOpts: {
      readonly threadId: string;
      readonly checkpointId?: string;
    }): Promise<AgentCheckpointRecord<TState> | null> {
      const res = getOpts.checkpointId
        ? await db.query<Record<string, unknown>>(
            `SELECT * FROM "${checkpointsTable}" WHERE "THREAD_ID" = ? AND "CHECKPOINT_ID" = ?`,
            [getOpts.threadId, getOpts.checkpointId],
          )
        : await db.query<Record<string, unknown>>(
            `SELECT FIRST 1 * FROM "${checkpointsTable}"
             WHERE "THREAD_ID" = ?
             ORDER BY "STEP_NO" DESC, "CREATED_AT_MS" DESC`,
            [getOpts.threadId],
          );

      if (res.rows.length === 0) return null;
      const r = res.rows[0]!;
      return {
        threadId: String(readCol(r, 'THREAD_ID') ?? ''),
        checkpointId: String(readCol(r, 'CHECKPOINT_ID') ?? ''),
        parentCheckpointId:
          readCol(r, 'PARENT_CHECKPOINT_ID') != null
            ? String(readCol(r, 'PARENT_CHECKPOINT_ID'))
            : null,
        step: Number(readCol(r, 'STEP_NO') ?? 0),
        channelValues: JSON.parse(String(readCol(r, 'STATE_JSON') ?? '{}')) as TState,
        metadata: JSON.parse(String(readCol(r, 'METADATA_JSON') ?? '{}')) as Record<
          string,
          unknown
        >,
        createdAtMs: Number(readCol(r, 'CREATED_AT_MS') ?? 0),
      };
    },

    async listCheckpoints<TState = Record<string, unknown>>(listOpts: {
      readonly threadId: string;
      readonly limit?: number;
    }): Promise<Array<AgentCheckpointRecord<TState>>> {
      const limit = Math.max(1, Math.floor(listOpts.limit ?? 50));
      const res = await db.query<Record<string, unknown>>(
        `SELECT FIRST ${limit} * FROM "${checkpointsTable}"
         WHERE "THREAD_ID" = ?
         ORDER BY "STEP_NO" DESC, "CREATED_AT_MS" DESC`,
        [listOpts.threadId],
      );
      return res.rows.map((r) => ({
        threadId: String(readCol(r, 'THREAD_ID') ?? ''),
        checkpointId: String(readCol(r, 'CHECKPOINT_ID') ?? ''),
        parentCheckpointId:
          readCol(r, 'PARENT_CHECKPOINT_ID') != null
            ? String(readCol(r, 'PARENT_CHECKPOINT_ID'))
            : null,
        step: Number(readCol(r, 'STEP_NO') ?? 0),
        channelValues: JSON.parse(String(readCol(r, 'STATE_JSON') ?? '{}')) as TState,
        metadata: JSON.parse(String(readCol(r, 'METADATA_JSON') ?? '{}')) as Record<
          string,
          unknown
        >,
        createdAtMs: Number(readCol(r, 'CREATED_AT_MS') ?? 0),
      }));
    },

    asAgentTools(namespace: string): readonly AgentToolDefinition[] {
      return [
        {
          name: 'remember_fact',
          description: 'Store or update a temporal entity fact in long-term agent memory.',
          parameters: {
            type: 'object',
            properties: {
              subject: { type: 'string' },
              predicate: { type: 'string' },
              object: { type: 'string' },
              importance: { type: 'number' },
            },
            required: ['subject', 'predicate', 'object'],
          },
          async execute(args) {
            return store.upsertFact({
              namespace,
              subject: String(args.subject ?? ''),
              predicate: String(args.predicate ?? ''),
              object: String(args.object ?? ''),
              importance: typeof args.importance === 'number' ? args.importance : 0.8,
            });
          },
        },
        {
          name: 'recall_memories',
          description: 'Search episodic turns and active temporal facts by relevance & recency.',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              k: { type: 'number' },
            },
            required: ['query'],
          },
          async execute(args) {
            return store.recall({
              namespace,
              query: String(args.query ?? ''),
              k: typeof args.k === 'number' ? args.k : 5,
            });
          },
        },
      ];
    },
  };

  return store;
}
