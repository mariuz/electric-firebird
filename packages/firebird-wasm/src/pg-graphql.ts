/**
 * pg-graphql.ts – `pg_graphql`-Style Automatic GraphQL Schema Reflection,
 * Relay Cursor Connections, N+1-Free Batched Foreign-Key Joins, Mutations &
 * `@live` Reactive Subscriptions (`M38 Item 5`).
 */

import type { QueryParams, QueryResult, Row } from './types';
import { parseGraphqlDocument, type GqlFieldNode } from './pg-graphql-parser';

export const DEFAULT_GRAPHQL_META_TABLE = 'FB_GRAPHQL_META$';

export interface GraphqlDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

async function runExec(
  db: GraphqlDatabaseExecutor,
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

function toPascalCase(sqlIdent: string): string {
  return sqlIdent
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join('');
}

function toCamelCase(sqlIdent: string): string {
  const pascal = toPascalCase(sqlIdent);
  return pascal ? pascal[0]!.toLowerCase() + pascal.slice(1) : sqlIdent.toLowerCase();
}

function encodeCursor(offset: number): string {
  const str = `cursor:${offset}`;
  if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64');
  return btoa(str);
}

function decodeCursor(cursor: string): number {
  const raw =
    typeof Buffer !== 'undefined'
      ? Buffer.from(cursor, 'base64').toString('utf8')
      : atob(cursor);
  const m = /^cursor:(\d+)$/.exec(raw);
  return m ? Number.parseInt(m[1]!, 10) : 0;
}

// ============================================================================
// Firebird Catalog Introspection & pg_graphql Execution Engine
// ============================================================================

interface ReflectedColumn {
  readonly sqlName: string;
  readonly gqlName: string;
  readonly gqlType: 'Int' | 'Float' | 'String' | 'Boolean';
}

interface ReflectedForeignKey {
  readonly fromTable: string;
  readonly fromColumn: string;
  readonly toTable: string;
  readonly toColumn: string;
}

interface ReflectedTable {
  readonly sqlName: string;
  readonly typeName: string;
  readonly collectionField: string;
  readonly pkColumn: string;
  readonly columns: ReflectedColumn[];
  readonly belongsTo: Array<{
    readonly fieldName: string;
    readonly fkColumn: string;
    readonly targetTable: string;
    readonly targetPk: string;
  }>;
  readonly hasMany: Array<{
    readonly fieldName: string;
    readonly childTable: string;
    readonly childFkColumn: string;
    readonly localPk: string;
  }>;
}

export interface GraphqlExecutionResult {
  readonly data?: Record<string, unknown> | null;
  readonly errors?: ReadonlyArray<{ readonly message: string }>;
  readonly extensions?: {
    readonly sqlQueryCount: number;
    readonly live?: boolean;
  };
}

export interface GraphqlLiveSubscription {
  unsubscribe(): void;
}

export interface FirebirdGraphqlEngine {
  refreshSchema(): Promise<string>;
  getSchemaSdl(): Promise<string>;
  execute(
    query: string,
    variables?: Readonly<Record<string, unknown>>,
  ): Promise<GraphqlExecutionResult>;
  subscribeLive(
    query: string,
    variables: Readonly<Record<string, unknown>> | undefined,
    onResult: (result: GraphqlExecutionResult) => void,
  ): Promise<GraphqlLiveSubscription>;
  fetch(request: Request): Promise<Response>;
}

function mapFirebirdFieldType(fieldType: number, fieldSubType: number): 'Int' | 'Float' | 'String' | 'Boolean' {
  if (fieldType === 23) return 'Boolean'; // BOOLEAN
  if (fieldType === 7 || fieldType === 8 || fieldType === 16) {
    return fieldSubType === 1 || fieldSubType === 2 ? 'Float' : 'Int';
  }
  if (fieldType === 10 || fieldType === 27) return 'Float';
  return 'String';
}

export async function createGraphqlEngine(
  db: GraphqlDatabaseExecutor,
  options: {
    readonly metaTable?: string;
  } = {},
): Promise<FirebirdGraphqlEngine> {
  const metaTable = assertIdent(options.metaTable ?? DEFAULT_GRAPHQL_META_TABLE, 'meta table');
  let tablesByCollection = new Map<string, ReflectedTable>();
  let tablesBySqlName = new Map<string, ReflectedTable>();
  let cachedSdl = '';
  const liveWatchers = new Set<() => Promise<void>>();

  const metaCheck = await db.query<{ CNT: number }>(
    `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
    [metaTable],
  );
  if (Number(metaCheck.rows[0]?.CNT ?? 0) === 0) {
    await runExec(
      db,
      `CREATE TABLE ${metaTable} (
        SCHEMA_KEY VARCHAR(64) NOT NULL PRIMARY KEY,
        SDL_TEXT BLOB SUB_TYPE TEXT NOT NULL,
        TABLE_COUNT INTEGER NOT NULL,
        UPDATED_AT BIGINT NOT NULL
      )`,
    );
  }

  async function introspectCatalog(): Promise<string> {
    const relRes = await db.query<{ REL_NAME: string }>(
      `SELECT TRIM(RDB$RELATION_NAME) AS REL_NAME
       FROM RDB$RELATIONS
       WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0
         AND RDB$VIEW_BLR IS NULL
       ORDER BY RDB$RELATION_NAME`,
    );

    const userTables = relRes.rows
      .map((r) => String(r.REL_NAME).trim())
      .filter(
        (n) =>
          !n.startsWith('RDB$') &&
          !n.startsWith('MON$') &&
          !n.startsWith('SEC$') &&
          !n.endsWith('$'),
      );

    const fks: ReflectedForeignKey[] = [];
    const fkRes = await db.query<{
      CHILD_TBL: string;
      CHILD_COL: string;
      PARENT_TBL: string;
      PARENT_COL: string;
    }>(
      `SELECT
         TRIM(rc_child.RDB$RELATION_NAME) AS CHILD_TBL,
         TRIM(iseg_child.RDB$FIELD_NAME) AS CHILD_COL,
         TRIM(rc_parent.RDB$RELATION_NAME) AS PARENT_TBL,
         TRIM(iseg_parent.RDB$FIELD_NAME) AS PARENT_COL
       FROM RDB$REF_CONSTRAINTS refc
       JOIN RDB$RELATION_CONSTRAINTS rc_child
         ON rc_child.RDB$CONSTRAINT_NAME = refc.RDB$CONSTRAINT_NAME
       JOIN RDB$INDEX_SEGMENTS iseg_child
         ON iseg_child.RDB$INDEX_NAME = rc_child.RDB$INDEX_NAME
       JOIN RDB$RELATION_CONSTRAINTS rc_parent
         ON rc_parent.RDB$CONSTRAINT_NAME = refc.RDB$CONST_NAME_UQ
       JOIN RDB$INDEX_SEGMENTS iseg_parent
         ON iseg_parent.RDB$INDEX_NAME = rc_parent.RDB$INDEX_NAME`,
    );
    for (const r of fkRes.rows) {
      fks.push({
        fromTable: String(r.CHILD_TBL).trim(),
        fromColumn: String(r.CHILD_COL).trim(),
        toTable: String(r.PARENT_TBL).trim(),
        toColumn: String(r.PARENT_COL).trim(),
      });
    }

    const nextBySql = new Map<string, ReflectedTable>();
    const nextByColl = new Map<string, ReflectedTable>();

    for (const tblName of userTables) {
      const colRes = await db.query<{
        COL_NAME: string;
        F_TYPE: number;
        F_SUB: number;
      }>(
        `SELECT
           TRIM(rf.RDB$FIELD_NAME) AS COL_NAME,
           f.RDB$FIELD_TYPE AS F_TYPE,
           COALESCE(f.RDB$FIELD_SUB_TYPE, 0) AS F_SUB
         FROM RDB$RELATION_FIELDS rf
         JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE
         WHERE TRIM(rf.RDB$RELATION_NAME) = ?
         ORDER BY rf.RDB$FIELD_POSITION`,
        [tblName],
      );

      const pkRes = await db.query<{ PK_COL: string }>(
        `SELECT TRIM(iseg.RDB$FIELD_NAME) AS PK_COL
         FROM RDB$RELATION_CONSTRAINTS rc
         JOIN RDB$INDEX_SEGMENTS iseg ON iseg.RDB$INDEX_NAME = rc.RDB$INDEX_NAME
         WHERE TRIM(rc.RDB$RELATION_NAME) = ?
           AND rc.RDB$CONSTRAINT_TYPE = 'PRIMARY KEY'
         ORDER BY iseg.RDB$FIELD_POSITION`,
        [tblName],
      );

      const cols: ReflectedColumn[] = colRes.rows.map((c) => {
        const sqlName = String(c.COL_NAME).trim();
        return {
          sqlName,
          gqlName: toCamelCase(sqlName),
          gqlType: mapFirebirdFieldType(Number(c.F_TYPE), Number(c.F_SUB)),
        };
      });
      const pkColumn = pkRes.rows[0]?.PK_COL ? String(pkRes.rows[0].PK_COL).trim() : (cols[0]?.sqlName ?? 'ID');
      const typeName = toPascalCase(tblName);
      const collectionField = `${toCamelCase(tblName)}Collection`;

      const belongsTo = fks
        .filter((fk) => fk.fromTable === tblName)
        .map((fk) => ({
          fieldName: toCamelCase(fk.fromColumn.replace(/_ID$/i, '') || fk.toTable),
          fkColumn: fk.fromColumn,
          targetTable: fk.toTable,
          targetPk: fk.toColumn,
        }));

      const hasMany = fks
        .filter((fk) => fk.toTable === tblName)
        .map((fk) => ({
          fieldName: `${toCamelCase(fk.fromTable)}Collection`,
          childTable: fk.fromTable,
          childFkColumn: fk.fromColumn,
          localPk: fk.toColumn,
        }));

      const info: ReflectedTable = {
        sqlName: tblName,
        typeName,
        collectionField,
        pkColumn,
        columns: cols,
        belongsTo,
        hasMany,
      };
      nextBySql.set(tblName, info);
      nextByColl.set(collectionField, info);
    }

    tablesBySqlName = nextBySql;
    tablesByCollection = nextByColl;

    // Build SDL
    const sdlLines: string[] = [
      'directive @live on QUERY',
      'type PageInfo { hasNextPage: Boolean! endCursor: String }',
    ];
    const queryFields: string[] = [];
    const mutationFields: string[] = [];

    for (const t of nextBySql.values()) {
      const fieldLines = t.columns.map((c) => `  ${c.gqlName}: ${c.gqlType}`);
      for (const b of t.belongsTo) {
        const parentInfo = nextBySql.get(b.targetTable);
        if (parentInfo) fieldLines.push(`  ${b.fieldName}: ${parentInfo.typeName}`);
      }
      for (const h of t.hasMany) {
        const childInfo = nextBySql.get(h.childTable);
        if (childInfo) fieldLines.push(`  ${h.fieldName}: ${childInfo.typeName}Connection!`);
      }
      sdlLines.push(`type ${t.typeName} {\n${fieldLines.join('\n')}\n}`);
      sdlLines.push(`type ${t.typeName}Edge { cursor: String! node: ${t.typeName}! }`);
      sdlLines.push(
        `type ${t.typeName}Connection { totalCount: Int! edges: [${t.typeName}Edge!]! pageInfo: PageInfo! }`,
      );
      queryFields.push(
        `  ${t.collectionField}(first: Int, after: String, filter: JSON, orderBy: JSON): ${t.typeName}Connection!`,
      );
      mutationFields.push(
        `  insertInto${t.typeName}Collection(objects: [JSON!]!): ${t.typeName}MutationResponse!`,
        `  update${t.typeName}Collection(set: JSON!, filter: JSON): ${t.typeName}MutationResponse!`,
        `  deleteFrom${t.typeName}Collection(filter: JSON): ${t.typeName}MutationResponse!`,
      );
      sdlLines.push(
        `type ${t.typeName}MutationResponse { affectedCount: Int! records: [${t.typeName}!]! }`,
      );
    }

    if (queryFields.length > 0) {
      sdlLines.push(`type Query {\n${queryFields.join('\n')}\n}`);
      sdlLines.push(`type Mutation {\n${mutationFields.join('\n')}\n}`);
    }

    cachedSdl = sdlLines.join('\n\n');
    await runExec(
      db,
      `UPDATE OR INSERT INTO ${metaTable} (SCHEMA_KEY, SDL_TEXT, TABLE_COUNT, UPDATED_AT)
       VALUES ('default', ?, ?, ?)
       MATCHING (SCHEMA_KEY)`,
      [cachedSdl, nextBySql.size, Date.now()],
    );
    return cachedSdl;
  }

  function buildFilterSql(
    tbl: ReflectedTable,
    filterArg: unknown,
    params: unknown[],
  ): string {
    if (!filterArg || typeof filterArg !== 'object') return '';
    const clauses: string[] = [];
    const colLookup = new Map<string, string>();
    for (const c of tbl.columns) {
      colLookup.set(c.gqlName.toLowerCase(), c.sqlName);
      colLookup.set(c.sqlName.toLowerCase(), c.sqlName);
    }

    for (const [rawKey, cond] of Object.entries(filterArg as Record<string, unknown>)) {
      const sqlCol = colLookup.get(rawKey.toLowerCase());
      if (!sqlCol) continue;
      if (cond !== null && typeof cond === 'object' && !Array.isArray(cond)) {
        const opObj = cond as Record<string, unknown>;
        if ('eq' in opObj) {
          clauses.push(`${sqlCol} = ?`);
          params.push(opObj.eq);
        }
        if ('neq' in opObj) {
          clauses.push(`${sqlCol} <> ?`);
          params.push(opObj.neq);
        }
        if ('gt' in opObj) {
          clauses.push(`${sqlCol} > ?`);
          params.push(opObj.gt);
        }
        if ('gte' in opObj) {
          clauses.push(`${sqlCol} >= ?`);
          params.push(opObj.gte);
        }
        if ('lt' in opObj) {
          clauses.push(`${sqlCol} < ?`);
          params.push(opObj.lt);
        }
        if ('lte' in opObj) {
          clauses.push(`${sqlCol} <= ?`);
          params.push(opObj.lte);
        }
        if ('in' in opObj && Array.isArray(opObj.in) && opObj.in.length > 0) {
          clauses.push(`${sqlCol} IN (${opObj.in.map(() => '?').join(', ')})`);
          params.push(...opObj.in);
        }
      } else {
        clauses.push(`${sqlCol} = ?`);
        params.push(cond);
      }
    }
    return clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
  }

  async function projectNodesWithRelations(
    tbl: ReflectedTable,
    rawRows: readonly Row[],
    nodeSelections: readonly GqlFieldNode[],
    counter: { sqlCount: number },
  ): Promise<Array<Record<string, unknown>>> {
    if (rawRows.length === 0) return [];

    // Pre-batch belongsTo & hasMany relations across ALL rawRows (`O(1)` SQL query per relation!)
    const belongsToMaps = new Map<string, Map<string, Record<string, unknown>>>();
    const hasManyMaps = new Map<string, Map<string, Array<Record<string, unknown>>>>();

    for (const sel of nodeSelections) {
      const bt = tbl.belongsTo.find((b) => b.fieldName === sel.name);
      if (bt) {
        const targetTbl = tablesBySqlName.get(bt.targetTable);
        if (targetTbl) {
          const fkValues = Array.from(
            new Set(
              rawRows
                .map((r) => r[bt.fkColumn])
                .filter((v) => v !== null && v !== undefined),
            ),
          );
          const mapByPk = new Map<string, Record<string, unknown>>();
          if (fkValues.length > 0) {
            counter.sqlCount += 1;
            const pRes = await db.query<Row>(
              `SELECT * FROM ${targetTbl.sqlName} WHERE ${bt.targetPk} IN (${fkValues.map(() => '?').join(', ')})`,
              fkValues,
            );
            const projectedParents = await projectNodesWithRelations(
              targetTbl,
              pRes.rows,
              sel.selections,
              counter,
            );
            pRes.rows.forEach((pRow, idx) => {
              mapByPk.set(String(pRow[bt.targetPk]), projectedParents[idx]!);
            });
          }
          belongsToMaps.set(sel.alias, mapByPk);
        }
        continue;
      }

      const hm = tbl.hasMany.find((h) => h.fieldName === sel.name);
      if (hm) {
        const childTbl = tablesBySqlName.get(hm.childTable);
        if (childTbl) {
          const parentPks = Array.from(
            new Set(
              rawRows
                .map((r) => r[hm.localPk])
                .filter((v) => v !== null && v !== undefined),
            ),
          );
          const grouped = new Map<string, Array<Record<string, unknown>>>();
          const edgesNodeSel =
            sel.selections.find((s) => s.name === 'edges')?.selections.find((s) => s.name === 'node')
              ?.selections ?? sel.selections;

          if (parentPks.length > 0) {
            counter.sqlCount += 1;
            const cRes = await db.query<Row>(
              `SELECT * FROM ${childTbl.sqlName} WHERE ${hm.childFkColumn} IN (${parentPks.map(() => '?').join(', ')}) ORDER BY ${childTbl.pkColumn} ASC`,
              parentPks,
            );
            const projectedChildren = await projectNodesWithRelations(
              childTbl,
              cRes.rows,
              edgesNodeSel,
              counter,
            );
            cRes.rows.forEach((cRow, idx) => {
              const fkKey = String(cRow[hm.childFkColumn]);
              let list = grouped.get(fkKey);
              if (!list) {
                list = [];
                grouped.set(fkKey, list);
              }
              list.push(projectedChildren[idx]!);
            });
          }
          hasManyMaps.set(sel.alias, grouped);
        }
      }
    }

    return rawRows.map((row) => {
      const obj: Record<string, unknown> = {};
      for (const sel of nodeSelections) {
        if (sel.name === '__typename') {
          obj[sel.alias] = tbl.typeName;
          continue;
        }
        const col = tbl.columns.find(
          (c) => c.gqlName === sel.name || c.sqlName.toLowerCase() === sel.name.toLowerCase(),
        );
        if (col) {
          obj[sel.alias] = row[col.sqlName] ?? null;
          continue;
        }
        const bt = tbl.belongsTo.find((b) => b.fieldName === sel.name);
        if (bt) {
          const fkVal = row[bt.fkColumn];
          obj[sel.alias] =
            fkVal !== null && fkVal !== undefined
              ? (belongsToMaps.get(sel.alias)?.get(String(fkVal)) ?? null)
              : null;
          continue;
        }
        const hm = tbl.hasMany.find((h) => h.fieldName === sel.name);
        if (hm) {
          const pkVal = String(row[hm.localPk]);
          const children = hasManyMaps.get(sel.alias)?.get(pkVal) ?? [];
          const connObj: Record<string, unknown> = {};
          for (const cSel of sel.selections) {
            if (cSel.name === 'totalCount') {
              connObj[cSel.alias] = children.length;
            } else if (cSel.name === 'edges') {
              connObj[cSel.alias] = children.map((node, i) => ({
                cursor: encodeCursor(i),
                node,
              }));
            } else if (cSel.name === 'nodes') {
              connObj[cSel.alias] = children;
            }
          }
          obj[sel.alias] = connObj;
        }
      }
      return obj;
    });
  }

  async function resolveConnectionField(
    tbl: ReflectedTable,
    field: GqlFieldNode,
    counter: { sqlCount: number },
  ): Promise<Record<string, unknown>> {
    const filterParams: unknown[] = [];
    const whereSql = buildFilterSql(tbl, field.args.filter, filterParams);

    const afterOffset =
      typeof field.args.after === 'string' && field.args.after
        ? decodeCursor(field.args.after) + 1
        : 0;
    const firstLimit =
      typeof field.args.first === 'number' && field.args.first > 0
        ? Math.floor(field.args.first)
        : undefined;

    let orderSql = ` ORDER BY ${tbl.pkColumn} ASC`;
    if (field.args.orderBy && typeof field.args.orderBy === 'object') {
      const orderParts: string[] = [];
      for (const [k, dir] of Object.entries(field.args.orderBy as Record<string, unknown>)) {
        const col = tbl.columns.find(
          (c) => c.gqlName.toLowerCase() === k.toLowerCase() || c.sqlName.toLowerCase() === k.toLowerCase(),
        );
        if (col) {
          orderParts.push(
            `${col.sqlName} ${String(dir).toUpperCase().startsWith('DESC') ? 'DESC' : 'ASC'}`,
          );
        }
      }
      if (orderParts.length > 0) orderSql = ` ORDER BY ${orderParts.join(', ')}`;
    }

    counter.sqlCount += 1;
    const cntRes = await db.query<{ CNT: number }>(
      `SELECT COUNT(*) AS CNT FROM ${tbl.sqlName}${whereSql}`,
      filterParams,
    );
    const totalCount = Number(cntRes.rows[0]?.CNT ?? 0);

    // Fetch firstLimit + 1 to accurately compute `hasNextPage`
    const fetchCount = firstLimit !== undefined ? firstLimit + 1 : undefined;
    const pagClause = [
      fetchCount !== undefined ? `FIRST ${fetchCount}` : '',
      afterOffset > 0 ? `SKIP ${afterOffset}` : '',
    ]
      .filter(Boolean)
      .join(' ');

    counter.sqlCount += 1;
    const rowsRes = await db.query<Row>(
      `SELECT ${pagClause ? `${pagClause} ` : ''}* FROM ${tbl.sqlName}${whereSql}${orderSql}`,
      filterParams,
    );

    const hasNextPage = firstLimit !== undefined && rowsRes.rows.length > firstLimit;
    const pageRows = firstLimit !== undefined ? rowsRes.rows.slice(0, firstLimit) : rowsRes.rows;

    const edgesField = field.selections.find((s) => s.name === 'edges');
    const nodeSelections =
      edgesField?.selections.find((s) => s.name === 'node')?.selections ??
      field.selections.find((s) => s.name === 'nodes')?.selections ??
      [];

    const projected = await projectNodesWithRelations(tbl, pageRows, nodeSelections, counter);

    const out: Record<string, unknown> = {};
    for (const sel of field.selections) {
      if (sel.name === 'totalCount') {
        out[sel.alias] = totalCount;
      } else if (sel.name === 'edges') {
        out[sel.alias] = projected.map((node, idx) => ({
          cursor: encodeCursor(afterOffset + idx),
          node,
        }));
      } else if (sel.name === 'nodes') {
        out[sel.alias] = projected;
      } else if (sel.name === 'pageInfo') {
        const endCursor =
          projected.length > 0 ? encodeCursor(afterOffset + projected.length - 1) : null;
        const pi: Record<string, unknown> = {};
        for (const pSel of sel.selections) {
          if (pSel.name === 'hasNextPage') pi[pSel.alias] = hasNextPage;
          if (pSel.name === 'endCursor') pi[pSel.alias] = endCursor;
        }
        out[sel.alias] = pi;
      }
    }
    return out;
  }

  async function resolveMutationField(
    field: GqlFieldNode,
    counter: { sqlCount: number },
  ): Promise<Record<string, unknown>> {
    for (const tbl of tablesBySqlName.values()) {
      const insertName = `insertInto${tbl.typeName}Collection`;
      const updateName = `update${tbl.typeName}Collection`;
      const deleteName = `deleteFrom${tbl.typeName}Collection`;

      if (field.name === insertName) {
        const objects = Array.isArray(field.args.objects) ? field.args.objects : [];
        const insertedRows: Row[] = [];
        for (const rawObj of objects) {
          const sqlCols: string[] = [];
          const vals: unknown[] = [];
          for (const [k, v] of Object.entries(rawObj as Record<string, unknown>)) {
            const col = tbl.columns.find(
              (c) => c.gqlName.toLowerCase() === k.toLowerCase() || c.sqlName.toLowerCase() === k.toLowerCase(),
            );
            if (col) {
              sqlCols.push(col.sqlName);
              vals.push(v);
            }
          }
          counter.sqlCount += 1;
          await runExec(
            db,
            `INSERT INTO ${tbl.sqlName} (${sqlCols.join(', ')}) VALUES (${sqlCols.map(() => '?').join(', ')})`,
            vals,
          );
          const pkIdx = sqlCols.indexOf(tbl.pkColumn);
          if (pkIdx >= 0) {
            counter.sqlCount += 1;
            const fetched = await db.query<Row>(
              `SELECT * FROM ${tbl.sqlName} WHERE ${tbl.pkColumn} = ?`,
              [vals[pkIdx]],
            );
            if (fetched.rows[0]) insertedRows.push(fetched.rows[0]);
          }
        }
        const recSel = field.selections.find((s) => s.name === 'records')?.selections ?? [];
        const records = await projectNodesWithRelations(tbl, insertedRows, recSel, counter);
        return { affectedCount: objects.length, records };
      }

      if (field.name === updateName) {
        const setObj = (field.args.set ?? {}) as Record<string, unknown>;
        const setClauses: string[] = [];
        const params: unknown[] = [];
        for (const [k, v] of Object.entries(setObj)) {
          const col = tbl.columns.find(
            (c) => c.gqlName.toLowerCase() === k.toLowerCase() || c.sqlName.toLowerCase() === k.toLowerCase(),
          );
          if (col) {
            setClauses.push(`${col.sqlName} = ?`);
            params.push(v);
          }
        }
        const filterParams: unknown[] = [];
        const whereSql = buildFilterSql(tbl, field.args.filter, filterParams);
        counter.sqlCount += 1;
        await runExec(
          db,
          `UPDATE ${tbl.sqlName} SET ${setClauses.join(', ')}${whereSql}`,
          [...params, ...filterParams],
        );
        counter.sqlCount += 1;
        const updated = await db.query<Row>(`SELECT * FROM ${tbl.sqlName}${whereSql}`, filterParams);
        const recSel = field.selections.find((s) => s.name === 'records')?.selections ?? [];
        const records = await projectNodesWithRelations(tbl, updated.rows, recSel, counter);
        return { affectedCount: updated.rows.length, records };
      }

      if (field.name === deleteName) {
        const filterParams: unknown[] = [];
        const whereSql = buildFilterSql(tbl, field.args.filter, filterParams);
        counter.sqlCount += 1;
        const existing = await db.query<Row>(`SELECT * FROM ${tbl.sqlName}${whereSql}`, filterParams);
        counter.sqlCount += 1;
        await runExec(db, `DELETE FROM ${tbl.sqlName}${whereSql}`, filterParams);
        const recSel = field.selections.find((s) => s.name === 'records')?.selections ?? [];
        const records = await projectNodesWithRelations(tbl, existing.rows, recSel, counter);
        return { affectedCount: existing.rows.length, records };
      }
    }

    throw new Error(`Unknown GraphQL mutation field "${field.name}"`);
  }

  await introspectCatalog();

  const engine: FirebirdGraphqlEngine = {
    refreshSchema: introspectCatalog,

    async getSchemaSdl() {
      if (!cachedSdl) await introspectCatalog();
      return cachedSdl;
    },

    async execute(query, variables = {}) {
      try {
        if (tablesBySqlName.size === 0) {
          await introspectCatalog();
        }
        const op = parseGraphqlDocument(query, variables);
        const counter = { sqlCount: 0 };
        const data: Record<string, unknown> = {};
        const isLive = op.directives.includes('live') || op.kind === 'subscription';

        if (op.kind === 'mutation') {
          for (const f of op.selections) {
            data[f.alias] = await resolveMutationField(f, counter);
          }
          // Notify active @live subscribers!
          for (const watcher of [...liveWatchers]) {
            await watcher();
          }
        } else {
          for (const f of op.selections) {
            if (f.name === '__schema' || f.name === '_sdl') {
              data[f.alias] = cachedSdl;
              continue;
            }
            const tbl = tablesByCollection.get(f.name);
            if (!tbl) {
              throw new Error(`Unknown GraphQL query field "${f.name}"`);
            }
            data[f.alias] = await resolveConnectionField(tbl, f, counter);
          }
        }

        return {
          data,
          extensions: {
            sqlQueryCount: counter.sqlCount,
            ...(isLive ? { live: true } : {}),
          },
        };
      } catch (err) {
        return {
          data: null,
          errors: [{ message: err instanceof Error ? err.message : String(err) }],
        };
      }
    },

    async subscribeLive(query, variables, onResult) {
      let lastSerialized = '';
      const emitIfChanged = async (): Promise<void> => {
        const res = await engine.execute(query, variables);
        const ser = JSON.stringify(res.data);
        if (ser !== lastSerialized) {
          lastSerialized = ser;
          onResult({
            ...res,
            extensions: {
              sqlQueryCount: res.extensions?.sqlQueryCount ?? 0,
              live: true,
            },
          });
        }
      };

      liveWatchers.add(emitIfChanged);
      await emitIfChanged();

      return {
        unsubscribe() {
          liveWatchers.delete(emitIfChanged);
        },
      };
    },

    async fetch(request: Request): Promise<Response> {
      if (request.method === 'GET') {
        return new Response(await engine.getSchemaSdl(), {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      const body = (await request.json()) as {
        query?: string;
        variables?: Record<string, unknown>;
      };
      const result = await engine.execute(body.query ?? '', body.variables);
      return new Response(JSON.stringify(result), {
        status: result.errors ? 400 : 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    },
  };

  return engine;
}
