/**
 * rls-policy.ts – Declarative Postgres-Style Row-Level Security Engine
 * (`createRlsPolicyEngine`, `FB_RLS_POLICIES$`, `RDB$SET_CONTEXT('USER_SESSION', ...)`
 * + PSQL `BEFORE` Trigger Enforcement & `SELECT` Rewriting) (`M33 Item 4`).
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_RLS_POLICIES_TABLE = 'FB_RLS_POLICIES$';
export const RLS_DENIED_EXCEPTION = 'FB_RLS_DENIED$';

export type RlsCommandKind = 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

export interface RlsDatabase {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface RlsSessionContext {
  readonly tenantId?: string | number | null;
  readonly userId?: string | number | null;
  readonly role?: string | null;
  readonly claims?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface CreateRlsPolicyInput {
  readonly name: string;
  readonly table: string;
  /** Applicable command(s). @default 'ALL' */
  readonly command?: RlsCommandKind;
  /** Optional roles this policy applies to (empty/`['PUBLIC']` applies to all non-`BYPASSRLS` roles). */
  readonly roles?: readonly string[];
  /**
   * Boolean SQL expression checked against existing rows (`SELECT`, `UPDATE`, `DELETE`).
   * Supports `current_setting('app.tenant_id')` or `RLS_CONTEXT('tenant_id')`.
   */
  readonly usingExpr?: string;
  /**
   * Boolean SQL expression checked against new rows (`INSERT`, `UPDATE`).
   * Defaults to `usingExpr` when `command` is `'ALL'`, `'INSERT'`, or `'UPDATE'`.
   */
  readonly withCheckExpr?: string;
}

export interface RlsPolicyInfo {
  readonly name: string;
  readonly table: string;
  readonly command: RlsCommandKind;
  readonly roles: readonly string[];
  readonly usingExpr: string | null;
  readonly withCheckExpr: string | null;
  readonly createdAtMs: number;
}

export interface RlsPolicyEngine {
  setSessionContext(ctx: RlsSessionContext): Promise<void>;
  getSessionContext(): RlsSessionContext;
  createPolicy(input: CreateRlsPolicyInput): Promise<RlsPolicyInfo>;
  dropPolicy(name: string, table: string): Promise<void>;
  listPolicies(table?: string): Promise<RlsPolicyInfo[]>;
  /** Rewrite a `SELECT` query to inject active `SELECT`/`ALL` `USING` policy subqueries. */
  rewriteSelectSql(sql: string): string;
  /** Execute a `SELECT` query with automatic RLS `USING` predicate injection. */
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
}

function qRls(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function rlsCol(row: Record<string, unknown>, col: string): unknown {
  const u = col.toUpperCase();
  if (u in row) return row[u];
  const l = col.toLowerCase();
  if (l in row) return row[l];
  return undefined;
}

async function execRlsSql(db: RlsDatabase, sql: string, params: QueryParams = []): Promise<void> {
  if (typeof db.execute === 'function') await db.execute(sql, params);
  else if (typeof db.exec === 'function') await db.exec(sql, params);
  else await db.query(sql, params);
}

async function execRlsTrigger(db: RlsDatabase, ddl: string): Promise<void> {
  if (typeof db.exec === 'function') {
    await db.exec(`SET TERM ^ ;\n${ddl}^\nSET TERM ; ^`);
  } else if (typeof db.execute === 'function') {
    await db.execute(ddl);
  } else {
    await db.query(ddl);
  }
}

/**
 * Translate Postgres `current_setting('app.<key>', true)` / `RLS_CONTEXT('<key>')`
 * into Firebird `RDB$GET_CONTEXT('USER_SESSION', 'RLS_<KEY>')` (`M33 Item 4`).
 */
export function compileRlsSqlExpression(
  expr: string,
  rowPrefix?: { kind: 'OLD' | 'NEW'; columns: readonly string[] },
): string {
  let out = expr.replace(
    /\b(?:current_setting|RLS_CONTEXT)\s*\(\s*'([^']+)'(?:\s*,\s*(?:true|false))?\s*\)/gi,
    (_m, rawKey: string) => {
      const cleanKey = rawKey.replace(/^app\./i, '').toUpperCase();
      return `RDB$GET_CONTEXT('USER_SESSION', 'RLS_${cleanKey}')`;
    },
  );

  if (rowPrefix) {
    const colSet = new Set(rowPrefix.columns.map((c) => c.toUpperCase()));
    // Prefix bare column identifiers outside string literals with `OLD."COL"` or `NEW."COL"`
    out = out.replace(
      /'(?:[^']|'')*'|"([^"]+)"|\b([A-Za-z_][A-Za-z0-9_$]*)\b/g,
      (token, quoted: string | undefined, bare: string | undefined, offset: number, full: string) => {
        if (quoted !== undefined) {
          const qu = quoted.toUpperCase();
          if (colSet.has(qu)) {
            const before = full.slice(Math.max(0, offset - 5), offset);
            if (!/\b(?:OLD|NEW)\.$/i.test(before)) return `${rowPrefix.kind}.${qRls(qu)}`;
          }
          return token;
        }
        if (bare !== undefined) {
          const bu = bare.toUpperCase();
          if (colSet.has(bu)) {
            const before = full.slice(Math.max(0, offset - 5), offset);
            const after = full.slice(offset + token.length).trimStart();
            if (!/\b(?:OLD|NEW)\.$/i.test(before) && !after.startsWith('(')) {
              return `${rowPrefix.kind}.${qRls(bu)}`;
            }
          }
        }
        return token;
      },
    );
  }
  return out;
}

function rlsTriggerName(tableUpper: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < tableUpper.length; i++) {
    h ^= tableUpper.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `FB_RLS_TRG$${h.toString(16).padStart(8, '0').toUpperCase()}`;
}

/** Read persisted `FB_RLS_POLICIES$` metadata without mutating schema (`M33 Item 5`). */
export async function fetchPersistedRlsPolicies(
  db: RlsDatabase,
  policiesTable = DEFAULT_RLS_POLICIES_TABLE,
): Promise<RlsPolicyInfo[]> {
  const tblUpper = policiesTable.trim().toUpperCase();
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tblUpper],
  );
  if (Number(rlsCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];
  const res = await db.query<Record<string, unknown>>(
    `SELECT "POLICY_NAME", "TABLE_NAME", "COMMAND_KIND", "ROLES_JSON", "USING_EXPR", "CHECK_EXPR", "CREATED_AT_MS"
       FROM ${qRls(tblUpper)} ORDER BY "TABLE_NAME" ASC, "POLICY_NAME" ASC`,
  );
  return res.rows.map((r) => ({
    name: String(rlsCol(r, 'POLICY_NAME') ?? '').trim(),
    table: String(rlsCol(r, 'TABLE_NAME') ?? '').trim(),
    command: String(rlsCol(r, 'COMMAND_KIND') ?? 'ALL').trim() as RlsCommandKind,
    roles: JSON.parse(String(rlsCol(r, 'ROLES_JSON') ?? '[]')) as string[],
    usingExpr: rlsCol(r, 'USING_EXPR') ? String(rlsCol(r, 'USING_EXPR')) : null,
    withCheckExpr: rlsCol(r, 'CHECK_EXPR') ? String(rlsCol(r, 'CHECK_EXPR')) : null,
    createdAtMs: Number(rlsCol(r, 'CREATED_AT_MS') ?? 0),
  }));
}

/**
 * Create a declarative PostgreSQL-style Row-Level Security (`RLS`) policy engine (`M33 Item 4`).
 */
export async function createRlsPolicyEngine(
  db: RlsDatabase,
  options: { policiesTable?: string } = {},
): Promise<RlsPolicyEngine> {
  const polTbl = (options.policiesTable ?? DEFAULT_RLS_POLICIES_TABLE).trim().toUpperCase();
  let currentSession: RlsSessionContext = {};
  const policiesByTable = new Map<string, RlsPolicyInfo[]>();

  const ensureCatalogAndException = async (): Promise<void> => {
    const chk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [polTbl],
    );
    if (Number(rlsCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execRlsSql(
        db,
        `CREATE TABLE ${qRls(polTbl)} (
          "POLICY_NAME" VARCHAR(128) NOT NULL,
          "TABLE_NAME" VARCHAR(64) NOT NULL,
          "COMMAND_KIND" VARCHAR(16) NOT NULL,
          "ROLES_JSON" VARCHAR(512) NOT NULL,
          "USING_EXPR" VARCHAR(2048),
          "CHECK_EXPR" VARCHAR(2048),
          "CREATED_AT_MS" BIGINT NOT NULL,
          PRIMARY KEY ("TABLE_NAME", "POLICY_NAME")
        )`,
      );
    }

    const exChk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$EXCEPTIONS WHERE TRIM(RDB$EXCEPTION_NAME) = ?',
      [RLS_DENIED_EXCEPTION],
    );
    if (Number(rlsCol(exChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execRlsSql(
        db,
        `CREATE EXCEPTION "${RLS_DENIED_EXCEPTION}" 'new row violates row-level security policy'`,
      );
    }
  };

  const reloadPoliciesCache = async (): Promise<void> => {
    policiesByTable.clear();
    const all = await fetchPersistedRlsPolicies(db, polTbl);
    for (const p of all) {
      let arr = policiesByTable.get(p.table);
      if (!arr) {
        arr = [];
        policiesByTable.set(p.table, arr);
      }
      arr.push(p);
    }
  };

  const rebuildTableTrigger = async (tableUpper: string): Promise<void> => {
    const policies = policiesByTable.get(tableUpper) ?? [];
    const trigName = rlsTriggerName(tableUpper);
    const writePolicies = policies.filter((p) => p.command !== 'SELECT');

    if (writePolicies.length === 0) {
      const trigChk = await db.query<Record<string, unknown>>(
        'SELECT COUNT(*) AS CNT FROM RDB$TRIGGERS WHERE TRIM(RDB$TRIGGER_NAME) = ?',
        [trigName],
      );
      if (Number(rlsCol(trigChk.rows[0] ?? {}, 'CNT') ?? 0) > 0) {
        await execRlsSql(db, `DROP TRIGGER "${trigName}"`);
      }
      return;
    }

    const colRes = await db.query<Record<string, unknown>>(
      `SELECT TRIM(RDB$FIELD_NAME) AS FNAME
         FROM RDB$RELATION_FIELDS
        WHERE TRIM(RDB$RELATION_NAME) = ?
        ORDER BY RDB$FIELD_POSITION`,
      [tableUpper],
    );
    const cols = colRes.rows.map((r) => String(rlsCol(r, 'FNAME') ?? '').trim());

    const roleFilterSql = (p: RlsPolicyInfo): string => {
      if (p.roles.length === 0 || p.roles.some((r) => r.toUpperCase() === 'PUBLIC')) return '1 = 1';
      const list = p.roles.map((r) => `'${r.toUpperCase().replace(/'/g, "''")}'`).join(', ');
      return `UPPER(COALESCE(RDB$GET_CONTEXT('USER_SESSION', 'RLS_ROLE'), '')) IN (${list})`;
    };

    const insertConds = writePolicies
      .filter((p) => (p.command === 'ALL' || p.command === 'INSERT') && (p.withCheckExpr ?? p.usingExpr))
      .map(
        (p) =>
          `((${roleFilterSql(p)}) AND (${compileRlsSqlExpression((p.withCheckExpr ?? p.usingExpr)!, { kind: 'NEW', columns: cols })}))`,
      );

    const updateUsingConds = writePolicies
      .filter((p) => (p.command === 'ALL' || p.command === 'UPDATE') && p.usingExpr)
      .map(
        (p) =>
          `((${roleFilterSql(p)}) AND (${compileRlsSqlExpression(p.usingExpr!, { kind: 'OLD', columns: cols })}))`,
      );

    const updateCheckConds = writePolicies
      .filter((p) => (p.command === 'ALL' || p.command === 'UPDATE') && (p.withCheckExpr ?? p.usingExpr))
      .map(
        (p) =>
          `((${roleFilterSql(p)}) AND (${compileRlsSqlExpression((p.withCheckExpr ?? p.usingExpr)!, { kind: 'NEW', columns: cols })}))`,
      );

    const deleteConds = writePolicies
      .filter((p) => (p.command === 'ALL' || p.command === 'DELETE') && p.usingExpr)
      .map(
        (p) =>
          `((${roleFilterSql(p)}) AND (${compileRlsSqlExpression(p.usingExpr!, { kind: 'OLD', columns: cols })}))`,
      );

    const lines: string[] = [
      `CREATE OR ALTER TRIGGER "${trigName}" FOR ${qRls(tableUpper)}`,
      `ACTIVE BEFORE INSERT OR UPDATE OR DELETE POSITION 1`,
      `AS`,
      `BEGIN`,
      `  IF (UPPER(COALESCE(RDB$GET_CONTEXT('USER_SESSION', 'RLS_ROLE'), '')) = 'BYPASSRLS') THEN EXIT;`,
    ];

    if (insertConds.length > 0) {
      lines.push(
        `  IF (INSERTING AND NOT (${insertConds.join(' OR ')})) THEN`,
        `    EXCEPTION "${RLS_DENIED_EXCEPTION}" 'new row violates row-level security policy on ${tableUpper}';`,
      );
    }
    if (updateUsingConds.length > 0) {
      lines.push(
        `  IF (UPDATING AND NOT (${updateUsingConds.join(' OR ')})) THEN`,
        `    EXCEPTION "${RLS_DENIED_EXCEPTION}" 'existing row violates row-level security USING policy on ${tableUpper}';`,
      );
    }
    if (updateCheckConds.length > 0) {
      lines.push(
        `  IF (UPDATING AND NOT (${updateCheckConds.join(' OR ')})) THEN`,
        `    EXCEPTION "${RLS_DENIED_EXCEPTION}" 'updated row violates row-level security WITH CHECK policy on ${tableUpper}';`,
      );
    }
    if (deleteConds.length > 0) {
      lines.push(
        `  IF (DELETING AND NOT (${deleteConds.join(' OR ')})) THEN`,
        `    EXCEPTION "${RLS_DENIED_EXCEPTION}" 'delete violates row-level security USING policy on ${tableUpper}';`,
      );
    }
    lines.push(`END`);

    await execRlsTrigger(db, lines.join('\n'));
  };

  await reloadPoliciesCache();

  const setCtxVar = async (key: string, val: string | number | boolean | null | undefined) => {
    await db.query(
      `SELECT RDB$SET_CONTEXT('USER_SESSION', ?, ?) AS CTX FROM RDB$DATABASE`,
      [`RLS_${key.toUpperCase()}`, val === undefined || val === null ? null : String(val)],
    );
  };

  const rewriteSelectSql = (sql: string): string => {
    if ((currentSession.role ?? '').toUpperCase() === 'BYPASSRLS') return sql;
    let rewritten = sql;

    for (const [tblUpper, pols] of policiesByTable.entries()) {
      const activeRole = (currentSession.role ?? '').toUpperCase();
      const selectPols = pols.filter((p) => {
        if (p.command !== 'ALL' && p.command !== 'SELECT') return false;
        if (!p.usingExpr) return false;
        if (p.roles.length === 0 || p.roles.some((r) => r.toUpperCase() === 'PUBLIC')) return true;
        return p.roles.some((r) => r.toUpperCase() === activeRole);
      });
      if (selectPols.length === 0) continue;

      const disjunct = selectPols
        .map((p) => `(${compileRlsSqlExpression(p.usingExpr!)})`)
        .join(' OR ');

      const fromJoinRe = new RegExp(
        `\\b(FROM|JOIN)\\s+(?:"${tblUpper}"|${tblUpper})(?:\\s+(?:AS\\s+)?(?!WHERE\\b|ORDER\\b|GROUP\\b|JOIN\\b|LEFT\\b|INNER\\b|ON\\b)([A-Za-z_][A-Za-z0-9_$]*))?`,
        'gi',
      );
      rewritten = rewritten.replace(
        fromJoinRe,
        (_m, kw: string, alias: string | undefined) => {
          const outAlias = alias ? alias : `"${tblUpper}"`;
          return `${kw} (SELECT * FROM "${tblUpper}" WHERE ${disjunct}) AS ${outAlias}`;
        },
      );
    }

    return rewritten;
  };

  return {
    async setSessionContext(ctx: RlsSessionContext): Promise<void> {
      currentSession = { ...ctx };
      await setCtxVar('TENANT_ID', ctx.tenantId ?? null);
      await setCtxVar('USER_ID', ctx.userId ?? null);
      await setCtxVar('ROLE', ctx.role ?? null);
      for (const [k, v] of Object.entries(ctx.claims ?? {})) {
        await setCtxVar(k, v);
      }
    },

    getSessionContext(): RlsSessionContext {
      return currentSession;
    },

    async createPolicy(input: CreateRlsPolicyInput): Promise<RlsPolicyInfo> {
      await ensureCatalogAndException();
      const name = input.name.trim();
      const tblUpper = input.table.trim().replace(/^"|"$/g, '').toUpperCase();
      const cmd = (input.command ?? 'ALL').toUpperCase() as RlsCommandKind;
      const roles = (input.roles ?? []).map((r) => r.trim());
      const usingExpr = input.usingExpr?.trim() ?? null;
      const withCheckExpr =
        input.withCheckExpr?.trim() ??
        (cmd === 'ALL' || cmd === 'INSERT' || cmd === 'UPDATE' ? usingExpr : null);
      const now = Date.now();

      await execRlsSql(
        db,
        `UPDATE OR INSERT INTO ${qRls(polTbl)} (
          "POLICY_NAME", "TABLE_NAME", "COMMAND_KIND", "ROLES_JSON", "USING_EXPR", "CHECK_EXPR", "CREATED_AT_MS"
        ) VALUES (?, ?, ?, ?, ?, ?, ?) MATCHING ("TABLE_NAME", "POLICY_NAME")`,
        [name, tblUpper, cmd, JSON.stringify(roles), usingExpr, withCheckExpr, now],
      );

      await reloadPoliciesCache();
      await rebuildTableTrigger(tblUpper);

      return {
        name,
        table: tblUpper,
        command: cmd,
        roles,
        usingExpr,
        withCheckExpr,
        createdAtMs: now,
      };
    },

    async dropPolicy(name: string, table: string): Promise<void> {
      const tblUpper = table.trim().replace(/^"|"$/g, '').toUpperCase();
      await execRlsSql(
        db,
        `DELETE FROM ${qRls(polTbl)} WHERE "TABLE_NAME" = ? AND "POLICY_NAME" = ?`,
        [tblUpper, name.trim()],
      );
      await reloadPoliciesCache();
      await rebuildTableTrigger(tblUpper);
    },

    async listPolicies(table?: string): Promise<RlsPolicyInfo[]> {
      const all = await fetchPersistedRlsPolicies(db, polTbl);
      if (!table) return all;
      const tu = table.trim().replace(/^"|"$/g, '').toUpperCase();
      return all.filter((p) => p.table === tu);
    },

    rewriteSelectSql,

    async query<T extends Row = Row>(sql: string, params: QueryParams = []): Promise<QueryResult<T>> {
      return db.query<T>(rewriteSelectSql(sql), params);
    },
  };
}
