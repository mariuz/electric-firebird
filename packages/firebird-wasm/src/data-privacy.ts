/**
 * data-privacy.ts – `postgresql_anonymizer` Role-Aware Dynamic Data Masking,
 * Bijective Feistel Format-Preserving Tokenization (`fpeTokenize` / `fpeDetokenize`)
 * & `(epsilon, delta)`-Differential Privacy SQL Aggregates (`createDataPrivacyEngine`,
 * `FB_MASKING_POLICIES$`, `FB_PRIVACY_BUDGET$`) (`M37 Item 3`).
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_MASKING_POLICIES_TABLE = 'FB_MASKING_POLICIES$';
export const DEFAULT_PRIVACY_BUDGET_TABLE = 'FB_PRIVACY_BUDGET$';

export class PrivacyBudgetExhaustedError extends Error {
  readonly analystId: string;
  readonly requestedEpsilon: number;
  readonly remainingEpsilon: number;
  constructor(analystId: string, requestedEpsilon: number, remainingEpsilon: number) {
    super(
      `Differential privacy budget exhausted for "${analystId}": requested ε=${requestedEpsilon}, remaining ε=${remainingEpsilon.toFixed(4)}`,
    );
    this.name = 'PrivacyBudgetExhaustedError';
    this.analystId = analystId;
    this.requestedEpsilon = requestedEpsilon;
    this.remainingEpsilon = remainingEpsilon;
  }
}

export interface DataPrivacyDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export type MaskingStrategy = 'partial' | 'email' | 'redact' | 'fpe' | 'noise';

export interface MaskingPolicySpec {
  readonly name: string;
  readonly table: string;
  readonly column: string;
  readonly strategy: MaskingStrategy;
  /** Roles allowed to see unmasked plaintext values (e.g. `['admin', 'compliance']`). */
  readonly exemptRoles?: readonly string[];
  readonly prefixLength?: number;
  readonly suffixLength?: number;
  readonly padding?: string;
  readonly replacement?: string;
  readonly noiseAmplitude?: number;
}

export interface PersistedMaskingPolicyInfo {
  readonly name: string;
  readonly tableName: string;
  readonly columnName: string;
  readonly strategy: MaskingStrategy;
  readonly exemptRoles: readonly string[];
  readonly config: Record<string, unknown>;
  readonly createdAt: string;
}

export interface AnalystBudgetStatus {
  readonly analystId: string;
  readonly maxEpsilon: number;
  readonly consumedEpsilon: number;
  readonly remainingEpsilon: number;
  readonly queryCount: number;
  readonly updatedAt: string;
}

export interface DpAggregateResult {
  readonly noisyValue: number;
  readonly exactCount?: number;
  readonly epsilonSpent: number;
  readonly remainingEpsilon: number;
}

export interface DataPrivacyEngineHandle {
  readonly policiesTable: string;
  readonly budgetTable: string;
  addMaskingPolicy(spec: MaskingPolicySpec): Promise<PersistedMaskingPolicyInfo>;
  removeMaskingPolicy(name: string): Promise<void>;
  listMaskingPolicies(table?: string): Promise<PersistedMaskingPolicyInfo[]>;
  createMaskedView(
    viewName: string,
    sourceTable: string,
    options?: { sessionRoleVar?: string },
  ): Promise<string>;
  queryMasked<T extends Row = Row>(
    sql: string,
    params?: QueryParams,
    options?: { role?: string; table?: string },
  ): Promise<QueryResult<T>>;
  setAnalystBudget(analystId: string, options: { maxEpsilon: number }): Promise<AnalystBudgetStatus>;
  getAnalystBudget(analystId: string): Promise<AnalystBudgetStatus | null>;
  dpCount(options: {
    analystId: string;
    epsilon: number;
    table: string;
    whereSql?: string;
    params?: QueryParams;
  }): Promise<DpAggregateResult>;
  dpSum(options: {
    analystId: string;
    epsilon: number;
    table: string;
    column: string;
    lowerBound: number;
    upperBound: number;
    whereSql?: string;
    params?: QueryParams;
  }): Promise<DpAggregateResult>;
  dpAvg(options: {
    analystId: string;
    epsilon: number;
    table: string;
    column: string;
    lowerBound: number;
    upperBound: number;
    whereSql?: string;
    params?: QueryParams;
  }): Promise<DpAggregateResult>;
  dpHistogram(options: {
    analystId: string;
    epsilon: number;
    table: string;
    groupColumn: string;
    whereSql?: string;
    params?: QueryParams;
  }): Promise<{
    buckets: Record<string, number>;
    epsilonSpent: number;
    remainingEpsilon: number;
  }>;
}

const textEnc = new TextEncoder();

function prfRound(key: string, tweak: string, round: number, pos: number, rightVal: number, mod: number): number {
  const bytes = textEnc.encode(`${key}|${tweak}|r=${round}|p=${pos}|v=${rightVal}`);
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return (h >>> 0) % mod;
}

function classifyAlphabet(ch: string): { alphabet: string; idx: number } | null {
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) {
    return { alphabet: '0123456789', idx: code - 48 };
  }
  if (code >= 65 && code <= 90) {
    return { alphabet: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', idx: code - 65 };
  }
  if (code >= 97 && code <= 122) {
    return { alphabet: 'abcdefghijklmnopqrstuvwxyz', idx: code - 97 };
  }
  return null;
}

function feistelPermuteSymbol(
  idx: number,
  radix: number,
  key: string,
  tweak: string,
  pos: number,
  decrypt: boolean,
): number {
  // Split `radix` domain via balanced modular 6-round cycle-walking / generalized Feistel
  // Using 2-half factor split for even radices (`10 = 2 * 5`, `26 = 2 * 13`)!
  const a = 2;
  const b = radix / 2;
  let left = Math.floor(idx / b); // in [0, a)
  let right = idx % b; // in [0, b)
  const rounds = 6;

  if (!decrypt) {
    for (let r = 0; r < rounds; r++) {
      if (r % 2 === 0) {
        left = (left + prfRound(key, tweak, r, pos, right, a)) % a;
      } else {
        right = (right + prfRound(key, tweak, r, pos, left, b)) % b;
      }
    }
  } else {
    for (let r = rounds - 1; r >= 0; r--) {
      if (r % 2 === 0) {
        const sub = prfRound(key, tweak, r, pos, right, a);
        left = (left - sub + a) % a;
      } else {
        const sub = prfRound(key, tweak, r, pos, left, b);
        right = (right - sub + b) % b;
      }
    }
  }
  return left * b + right;
}

/**
 * Bijective Format-Preserving Encryption/Tokenization (`FPE`) preserving character class
 * (digits, uppercase, lowercase) and punctuation (`'123-45-6789'` -> `'840-19-3526'`) (`M37 Item 3`).
 */
export function fpeTokenize(plaintext: string, key: string, tweak = 'default'): string {
  let out = '';
  let prevTag = 'init';
  for (let i = 0; i < plaintext.length; i++) {
    const ch = plaintext[i]!;
    const cls = classifyAlphabet(ch);
    if (!cls) {
      out += ch;
      continue;
    }
    const perm = feistelPermuteSymbol(
      cls.idx,
      cls.alphabet.length,
      key,
      `${tweak}:${prevTag}`,
      i,
      false,
    );
    const encChar = cls.alphabet[perm]!;
    out += encChar;
    prevTag = encChar; // CBC-like ciphertext chaining across positions while staying invertible!
  }
  return out;
}

/**
 * Exact inverse of `fpeTokenize` recovering the original plaintext (`M37 Item 3`).
 */
export function fpeDetokenize(token: string, key: string, tweak = 'default'): string {
  let out = '';
  let prevTag = 'init';
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]!;
    const cls = classifyAlphabet(ch);
    if (!cls) {
      out += ch;
      continue;
    }
    const origIdx = feistelPermuteSymbol(
      cls.idx,
      cls.alphabet.length,
      key,
      `${tweak}:${prevTag}`,
      i,
      true,
    );
    out += cls.alphabet[origIdx]!;
    prevTag = ch;
  }
  return out;
}

function cryptoUniformOpen01(): number {
  const u32 = new Uint32Array(1);
  globalThis.crypto.getRandomValues(u32);
  // Strictly in (0, 1) to avoid log(0)
  return (u32[0]! + 0.5) / 4294967296;
}

/** Sample zero-mean Laplace noise `Lap(scale)` with `scale = sensitivity / epsilon` (`M37 Item 3`). */
export function sampleLaplaceNoise(scale: number): number {
  if (scale <= 0) return 0;
  const u = cryptoUniformOpen01() - 0.5;
  const sign = u < 0 ? -1 : 1;
  return -scale * sign * Math.log(1 - 2 * Math.abs(u));
}

/** Sample zero-mean Gaussian noise `N(0, sigma^2)` via Box-Muller (`M37 Item 3`). */
export function sampleGaussianNoise(sigma: number): number {
  if (sigma <= 0) return 0;
  const u1 = cryptoUniformOpen01();
  const u2 = cryptoUniformOpen01();
  return sigma * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

export function applyDynamicMaskValue(
  value: unknown,
  policy: PersistedMaskingPolicyInfo,
  tokenKey: string,
): unknown {
  if (value === null || value === undefined) return value;

  switch (policy.strategy) {
    case 'redact':
      return policy.config.replacement ?? '[REDACTED]';

    case 'email': {
      const str = String(value);
      const atIdx = str.indexOf('@');
      if (atIdx <= 0) return '***';
      return `${str[0]}***${str.slice(atIdx)}`;
    }

    case 'partial': {
      const str = String(value);
      const pre = Number(policy.config.prefixLength ?? 2);
      const suf = Number(policy.config.suffixLength ?? 2);
      const pad = String(policy.config.padding ?? '***');
      if (str.length <= pre + suf) return pad;
      return `${str.slice(0, pre)}${pad}${str.slice(str.length - suf)}`;
    }

    case 'fpe':
      return fpeTokenize(String(value), tokenKey, `${policy.tableName}.${policy.columnName}`);

    case 'noise': {
      const num = Number(value);
      if (Number.isNaN(num)) return value;
      const amp = Number(policy.config.noiseAmplitude ?? 5);
      const jitter = Math.round((cryptoUniformOpen01() * 2 - 1) * amp);
      return num + jitter;
    }
  }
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

async function execDpSql(
  db: DataPrivacyDatabaseExecutor,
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

/**
 * Inspect persisted dynamic data masking policies in `FB_MASKING_POLICIES$` (`M37 Item 3`).
 */
export async function fetchPersistedMaskingPolicies(
  db: Pick<DataPrivacyDatabaseExecutor, 'query'>,
  policiesTable = DEFAULT_MASKING_POLICIES_TABLE,
  tableFilter?: string,
): Promise<PersistedMaskingPolicyInfo[]> {
  const tbl = safeIdent(policiesTable);
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tbl],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const sql = tableFilter
    ? `SELECT * FROM "${tbl}" WHERE "TABLE_NAME" = ? ORDER BY "POLICY_NAME"`
    : `SELECT * FROM "${tbl}" ORDER BY "POLICY_NAME"`;
  const params = tableFilter ? [safeIdent(tableFilter)] : undefined;
  const res = await db.query<Record<string, unknown>>(sql, params);

  return res.rows.map((r) => {
    const rolesCsv = String(readCol(r, 'EXEMPT_ROLES') ?? '');
    return {
      name: String(readCol(r, 'POLICY_NAME') ?? ''),
      tableName: String(readCol(r, 'TABLE_NAME') ?? ''),
      columnName: String(readCol(r, 'COLUMN_NAME') ?? ''),
      strategy: String(readCol(r, 'STRATEGY') ?? 'redact') as MaskingStrategy,
      exemptRoles: rolesCsv ? rolesCsv.split(',').filter(Boolean) : [],
      config: JSON.parse(String(readCol(r, 'CONFIG_JSON') ?? '{}')) as Record<string, unknown>,
      createdAt: String(readCol(r, 'CREATED_AT') ?? ''),
    };
  });
}

/**
 * Create a role-aware Dynamic Data Masking & Differential Privacy SQL engine (`M37 Item 3`).
 */
export async function createDataPrivacyEngine(
  db: DataPrivacyDatabaseExecutor,
  options?: {
    policiesTable?: string;
    budgetTable?: string;
    tokenKey?: string;
  },
): Promise<DataPrivacyEngineHandle> {
  const policiesTable = safeIdent(options?.policiesTable ?? DEFAULT_MASKING_POLICIES_TABLE);
  const budgetTable = safeIdent(options?.budgetTable ?? DEFAULT_PRIVACY_BUDGET_TABLE);
  const tokenKey = options?.tokenKey ?? 'default-fpe-token-key';

  const pChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [policiesTable],
  );
  if (Number(readCol(pChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execDpSql(
      db,
      `CREATE TABLE "${policiesTable}" (
        "POLICY_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
        "TABLE_NAME" VARCHAR(63) NOT NULL,
        "COLUMN_NAME" VARCHAR(63) NOT NULL,
        "STRATEGY" VARCHAR(24) NOT NULL,
        "EXEMPT_ROLES" VARCHAR(512),
        "CONFIG_JSON" VARCHAR(1024) NOT NULL,
        "CREATED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  const bChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [budgetTable],
  );
  if (Number(readCol(bChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execDpSql(
      db,
      `CREATE TABLE "${budgetTable}" (
        "ANALYST_ID" VARCHAR(128) NOT NULL PRIMARY KEY,
        "MAX_EPSILON" DOUBLE PRECISION NOT NULL,
        "CONSUMED_EPSILON" DOUBLE PRECISION DEFAULT 0 NOT NULL,
        "QUERY_COUNT" INTEGER DEFAULT 0 NOT NULL,
        "UPDATED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  const spendBudget = async (analystId: string, epsilon: number): Promise<number> => {
    if (!Number.isFinite(epsilon) || epsilon <= 0) {
      throw new Error(`Epsilon must be positive, got ${epsilon}`);
    }
    const cur = await handle.getAnalystBudget(analystId);
    if (!cur) {
      throw new Error(`No privacy budget registered for analyst "${analystId}"`);
    }
    if (cur.consumedEpsilon + epsilon > cur.maxEpsilon + 1e-12) {
      throw new PrivacyBudgetExhaustedError(analystId, epsilon, cur.remainingEpsilon);
    }
    const nextConsumed = cur.consumedEpsilon + epsilon;
    await execDpSql(
      db,
      `UPDATE "${budgetTable}"
       SET "CONSUMED_EPSILON" = ?, "QUERY_COUNT" = "QUERY_COUNT" + 1, "UPDATED_AT" = ?
       WHERE "ANALYST_ID" = ?`,
      [nextConsumed, new Date().toISOString(), analystId],
    );
    return Math.max(0, cur.maxEpsilon - nextConsumed);
  };

  const handle: DataPrivacyEngineHandle = {
    policiesTable,
    budgetTable,

    async addMaskingPolicy(spec) {
      const table = safeIdent(spec.table);
      const col = safeIdent(spec.column);
      const roles = (spec.exemptRoles ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean);
      const cfg: Record<string, unknown> = {
        prefixLength: spec.prefixLength,
        suffixLength: spec.suffixLength,
        padding: spec.padding,
        replacement: spec.replacement,
        noiseAmplitude: spec.noiseAmplitude,
      };
      const now = new Date().toISOString();

      await execDpSql(
        db,
        `UPDATE OR INSERT INTO "${policiesTable}"
           ("POLICY_NAME", "TABLE_NAME", "COLUMN_NAME", "STRATEGY", "EXEMPT_ROLES", "CONFIG_JSON", "CREATED_AT")
         VALUES (?, ?, ?, ?, ?, ?, ?)
         MATCHING ("POLICY_NAME")`,
        [spec.name, table, col, spec.strategy, roles.join(','), JSON.stringify(cfg), now],
      );

      return {
        name: spec.name,
        tableName: table,
        columnName: col,
        strategy: spec.strategy,
        exemptRoles: roles,
        config: cfg,
        createdAt: now,
      };
    },

    async removeMaskingPolicy(name) {
      await execDpSql(db, `DELETE FROM "${policiesTable}" WHERE "POLICY_NAME" = ?`, [name]);
    },

    listMaskingPolicies(table) {
      return fetchPersistedMaskingPolicies(db, policiesTable, table);
    },

    async createMaskedView(viewName, sourceTable, viewOpts) {
      const vIdent = safeIdent(viewName);
      const srcIdent = safeIdent(sourceTable);
      const roleVar = viewOpts?.sessionRoleVar ?? 'APP_ROLE';

      const colRes = await db.query<Record<string, unknown>>(
        `SELECT TRIM(RDB$FIELD_NAME) AS FNAME
         FROM RDB$RELATION_FIELDS
         WHERE TRIM(RDB$RELATION_NAME) = ?
         ORDER BY RDB$FIELD_POSITION`,
        [srcIdent],
      );
      const cols = colRes.rows.map((r) => String(readCol(r, 'FNAME') ?? '')).filter(Boolean);
      const policies = await fetchPersistedMaskingPolicies(db, policiesTable, srcIdent);
      const byCol = new Map(policies.map((p) => [p.columnName, p]));

      const selectExprs = cols.map((c) => {
        const pol = byCol.get(c);
        if (!pol) return `"${c}"`;
        const roleList =
          pol.exemptRoles.length > 0
            ? pol.exemptRoles.map((r) => `'${r.replace(/'/g, "''")}'`).join(', ')
            : "''";
        const roleCond = `LOWER(COALESCE(RDB$GET_CONTEXT('USER_SESSION', '${roleVar}'), '')) IN (${roleList})`;
        const repl = String(pol.config.replacement ?? '[REDACTED]').replace(/'/g, "''");
        const maskedSql =
          pol.strategy === 'partial'
            ? `LEFT("${c}", ${Number(pol.config.prefixLength ?? 2)}) || '***' || RIGHT("${c}", ${Number(pol.config.suffixLength ?? 2)})`
            : `'${repl}'`;
        return `CASE WHEN ${roleCond} THEN "${c}" ELSE ${maskedSql} END AS "${c}"`;
      });

      const ddl = `CREATE OR ALTER VIEW "${vIdent}" AS SELECT ${selectExprs.join(', ')} FROM "${srcIdent}"`;
      await execDpSql(db, ddl);
      return ddl;
    },

    async queryMasked<T extends Row = Row>(
      sql: string,
      params?: QueryParams,
      qOpts?: { role?: string; table?: string },
    ): Promise<QueryResult<T>> {
      const res = await db.query<T>(sql, params);
      let targetTable = qOpts?.table;
      if (!targetTable) {
        const m = /\bFROM\s+("?[A-Za-z_][A-Za-z0-9_$]*"?)/i.exec(sql);
        if (m) targetTable = m[1]!.replace(/^"|"$/g, '');
      }
      if (!targetTable) return res;

      const policies = await fetchPersistedMaskingPolicies(db, policiesTable, targetTable);
      if (policies.length === 0) return res;

      const activeRole = (qOpts?.role ?? '').trim().toLowerCase();
      const applicable = policies.filter((p) => !p.exemptRoles.includes(activeRole));
      if (applicable.length === 0) return res;

      const maskedRows = res.rows.map((row) => {
        const clone: Record<string, unknown> = { ...row };
        for (const pol of applicable) {
          const matchingKey = Object.keys(clone).find(
            (k) => k.toUpperCase() === pol.columnName,
          );
          if (matchingKey) {
            clone[matchingKey] = applyDynamicMaskValue(clone[matchingKey], pol, tokenKey);
          }
        }
        return clone as T;
      });

      return {
        ...res,
        rows: maskedRows,
      };
    },

    async setAnalystBudget(analystId, bOpts) {
      const now = new Date().toISOString();
      await execDpSql(
        db,
        `UPDATE OR INSERT INTO "${budgetTable}"
           ("ANALYST_ID", "MAX_EPSILON", "CONSUMED_EPSILON", "QUERY_COUNT", "UPDATED_AT")
         VALUES (?, ?, 0, 0, ?)
         MATCHING ("ANALYST_ID")`,
        [analystId, bOpts.maxEpsilon, now],
      );
      return {
        analystId,
        maxEpsilon: bOpts.maxEpsilon,
        consumedEpsilon: 0,
        remainingEpsilon: bOpts.maxEpsilon,
        queryCount: 0,
        updatedAt: now,
      };
    },

    async getAnalystBudget(analystId) {
      const res = await db.query<Record<string, unknown>>(
        `SELECT * FROM "${budgetTable}" WHERE "ANALYST_ID" = ?`,
        [analystId],
      );
      if (res.rows.length === 0) return null;
      const r = res.rows[0]!;
      const maxEps = Number(readCol(r, 'MAX_EPSILON') ?? 0);
      const usedEps = Number(readCol(r, 'CONSUMED_EPSILON') ?? 0);
      return {
        analystId,
        maxEpsilon: maxEps,
        consumedEpsilon: usedEps,
        remainingEpsilon: Math.max(0, maxEps - usedEps),
        queryCount: Number(readCol(r, 'QUERY_COUNT') ?? 0),
        updatedAt: String(readCol(r, 'UPDATED_AT') ?? ''),
      };
    },

    async dpCount(cOpts) {
      const remainingEpsilon = await spendBudget(cOpts.analystId, cOpts.epsilon);
      const tbl = safeIdent(cOpts.table);
      const where = cOpts.whereSql ? ` WHERE ${cOpts.whereSql}` : '';
      const res = await db.query<Record<string, unknown>>(
        `SELECT COUNT(*) AS CNT FROM "${tbl}"${where}`,
        cOpts.params,
      );
      const exactCount = Number(readCol(res.rows[0] ?? {}, 'CNT') ?? 0);
      const noisyValue = exactCount + sampleLaplaceNoise(1 / cOpts.epsilon);
      return {
        noisyValue,
        exactCount,
        epsilonSpent: cOpts.epsilon,
        remainingEpsilon,
      };
    },

    async dpSum(sOpts) {
      const remainingEpsilon = await spendBudget(sOpts.analystId, sOpts.epsilon);
      const tbl = safeIdent(sOpts.table);
      const col = safeIdent(sOpts.column);
      const where = sOpts.whereSql ? ` WHERE ${sOpts.whereSql}` : '';
      const res = await db.query<Record<string, unknown>>(
        `SELECT "${col}" AS VAL FROM "${tbl}"${where}`,
        sOpts.params,
      );

      let clampedSum = 0;
      for (const r of res.rows) {
        const raw = Number(readCol(r, 'VAL') ?? 0);
        if (!Number.isFinite(raw)) continue;
        clampedSum += Math.min(sOpts.upperBound, Math.max(sOpts.lowerBound, raw));
      }
      const sensitivity = Math.max(0, sOpts.upperBound - sOpts.lowerBound);
      const noisyValue = clampedSum + sampleLaplaceNoise(sensitivity / sOpts.epsilon);
      return {
        noisyValue,
        exactCount: res.rows.length,
        epsilonSpent: sOpts.epsilon,
        remainingEpsilon,
      };
    },

    async dpAvg(aOpts) {
      const halfEps = aOpts.epsilon / 2;
      const sumRes = await handle.dpSum({ ...aOpts, epsilon: halfEps });
      const cntRes = await handle.dpCount({
        analystId: aOpts.analystId,
        epsilon: halfEps,
        table: aOpts.table,
        whereSql: aOpts.whereSql,
        params: aOpts.params,
      });
      const safeDenom = Math.max(1, cntRes.noisyValue);
      return {
        noisyValue: sumRes.noisyValue / safeDenom,
        epsilonSpent: aOpts.epsilon,
        remainingEpsilon: cntRes.remainingEpsilon,
      };
    },

    async dpHistogram(hOpts) {
      // Disjoint GROUP BY buckets satisfy parallel composition (global sensitivity = 1)
      const remainingEpsilon = await spendBudget(hOpts.analystId, hOpts.epsilon);
      const tbl = safeIdent(hOpts.table);
      const gCol = safeIdent(hOpts.groupColumn);
      const where = hOpts.whereSql ? ` WHERE ${hOpts.whereSql}` : '';
      const res = await db.query<Record<string, unknown>>(
        `SELECT "${gCol}" AS GRP, COUNT(*) AS CNT FROM "${tbl}"${where} GROUP BY "${gCol}"`,
        hOpts.params,
      );

      const buckets: Record<string, number> = {};
      for (const r of res.rows) {
        const key = String(readCol(r, 'GRP') ?? 'NULL');
        const exact = Number(readCol(r, 'CNT') ?? 0);
        buckets[key] = Math.max(0, exact + sampleLaplaceNoise(1 / hOpts.epsilon));
      }
      return {
        buckets,
        epsilonSpent: hOpts.epsilon,
        remainingEpsilon,
      };
    },
  };

  return handle;
}
