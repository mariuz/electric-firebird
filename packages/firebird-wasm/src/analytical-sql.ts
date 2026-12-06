/**
 * analytical-sql.ts – DuckDB / Snowflake-Style Analytical SQL Syntactic Rewriter
 * (`rewriteAnalyticalSql`, `executeAnalyticalSql`) (`M36 Item 2`).
 *
 * Compiles modern OLAP constructs cleanly into standard Firebird 5.0 SQL:
 * - `SELECT * EXCLUDE (col1, col2) FROM <table>`
 * - `GROUP BY ALL`
 * - `QUALIFY <window_predicate>`
 * - `SELECT * FROM <src> PIVOT (<agg>(<valCol>) FOR <pivotCol> IN ('A' AS a, 'B' AS b))`
 * - `SELECT * FROM <src> UNPIVOT (<valOut> FOR <nameOut> IN (col1, col2, ...))`
 */

import type { QueryParams, QueryResult, Row } from './types';

export interface RewriteAnalyticalSqlOptions {
  /** Known columns per uppercase table name (used by `SELECT * EXCLUDE (...)` and `PIVOT`). */
  readonly tableColumns?: Readonly<Record<string, readonly string[]>>;
}

export interface AnalyticalDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
}

function splitTopLevelCommas(exprList: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;

  for (let i = 0; i < exprList.length; i++) {
    const ch = exprList[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        parts.push(exprList.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  const tail = exprList.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function isAggregateProjection(expr: string): boolean {
  if (/\bOVER\s*\(/i.test(expr)) return false;
  return /\b(COUNT|SUM|AVG|MIN|MAX|LIST|STDDEV_SAMP|STDDEV_POP)\s*\(/i.test(expr);
}

function stripAlias(expr: string): string {
  const asMatch = /^(.*)\s+AS\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s*$/is.exec(expr);
  if (asMatch && asMatch[1]) {
    const lhs = asMatch[1].trim();
    let depth = 0;
    for (const ch of lhs) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    if (depth === 0) return lhs;
  }
  return expr.trim();
}

function splitQualifyTail(afterQualify: string): { predicate: string; tail: string } {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < afterQualify.length; i++) {
    const ch = afterQualify[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0 && /\s/.test(ch)) {
        const rest = afterQualify.slice(i);
        if (/^\s+(?:ORDER\s+BY|ROWS|FETCH)\b/i.test(rest)) {
          return {
            predicate: afterQualify.slice(0, i).trim(),
            tail: rest.trim(),
          };
        }
      }
    }
  }
  return { predicate: afterQualify.trim(), tail: '' };
}

function extractProjectionAliasOrName(expr: string, index: number): string {
  const asMatch = /\bAS\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s*$/i.exec(expr.trim());
  if (asMatch) return asMatch[1]!;
  const bareCol = /^(?:[A-Za-z_][A-Za-z0-9_$]*\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)$/.exec(
    expr.trim(),
  );
  if (bareCol) return bareCol[1]!;
  return `"_COL_${index + 1}"`;
}

/**
 * Rewrite DuckDB / Snowflake-style `PIVOT`, `UNPIVOT`, `SELECT * EXCLUDE (...)`,
 * `GROUP BY ALL`, and `QUALIFY` into standard Firebird 5.0 SQL (`M36 Item 2`).
 */
export function rewriteAnalyticalSql(
  rawSql: string,
  options: RewriteAnalyticalSqlOptions = {},
): string {
  let sql = rawSql.trim().replace(/;+\s*$/, '').trim();
  const tableCols: Record<string, readonly string[]> = {};
  for (const [k, v] of Object.entries(options.tableColumns ?? {})) {
    tableCols[k.toUpperCase()] = v;
  }

  // 1. PIVOT: `SELECT * FROM <tableOrSub> PIVOT (<agg>(<valCol>) FOR <pivotCol> IN (<items>)) [ORDER BY ...]`
  const pivotRe =
    /^SELECT\s+\*\s+FROM\s+([A-Za-z_][A-Za-z0-9_$]*)\s+PIVOT\s*\(\s*([A-Za-z_]+)\s*\(\s*([A-Za-z_][A-Za-z0-9_$]*)\s*\)\s+FOR\s+([A-Za-z_][A-Za-z0-9_$]*)\s+IN\s*\(([^)]+)\)\s*\)(.*)$/is;
  const pivMatch = pivotRe.exec(sql);
  if (pivMatch) {
    const srcTable = pivMatch[1]!.toUpperCase();
    const aggFn = pivMatch[2]!.toUpperCase();
    const valCol = pivMatch[3]!.toUpperCase();
    const pivotCol = pivMatch[4]!.toUpperCase();
    const inItems = splitTopLevelCommas(pivMatch[5]!);
    const trailing = pivMatch[6]!.trim();

    const known = tableCols[srcTable] ?? [];
    const groupCols = known.filter(
      (c) => c.toUpperCase() !== valCol && c.toUpperCase() !== pivotCol,
    );

    const pivotProjections = inItems.map((item) => {
      const m = /^(.+?)(?:\s+AS\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?$/i.exec(item.trim());
      const lit = m ? m[1]!.trim() : item.trim();
      const unquoted = lit.replace(/^'|'$/g, '').replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
      const alias = m && m[2] ? m[2] : `"${unquoted}"`;
      const aggExpr = `${aggFn}(CASE WHEN "${pivotCol}" = ${lit} THEN "${valCol}" END)`;
      return aggFn === 'SUM' || aggFn === 'COUNT'
        ? `COALESCE(${aggExpr}, 0) AS ${alias}`
        : `${aggExpr} AS ${alias}`;
    });

    const selectParts = [
      ...groupCols.map((c) => `"${c.toUpperCase()}"`),
      ...pivotProjections,
    ];
    const groupClause =
      groupCols.length > 0
        ? ` GROUP BY ${groupCols.map((c) => `"${c.toUpperCase()}"`).join(', ')}`
        : '';
    return `SELECT ${selectParts.join(', ')} FROM "${srcTable}"${groupClause}${trailing ? ` ${trailing}` : ''}`;
  }

  // 2. UNPIVOT: `SELECT * FROM <table> UNPIVOT (<valOut> FOR <nameOut> IN (c1, c2, ...)) [ORDER BY ...]`
  const unpivotRe =
    /^SELECT\s+\*\s+FROM\s+([A-Za-z_][A-Za-z0-9_$]*)\s+UNPIVOT\s*\(\s*([A-Za-z_][A-Za-z0-9_$]*)\s+FOR\s+([A-Za-z_][A-Za-z0-9_$]*)\s+IN\s*\(([^)]+)\)\s*\)(.*)$/is;
  const unpivMatch = unpivotRe.exec(sql);
  if (unpivMatch) {
    const srcTable = unpivMatch[1]!.toUpperCase();
    const valOut = unpivMatch[2]!.toUpperCase();
    const nameOut = unpivMatch[3]!.toUpperCase();
    const unpivCols = splitTopLevelCommas(unpivMatch[4]!).map((c) =>
      c.replace(/^"|"$/g, '').toUpperCase(),
    );
    const trailing = unpivMatch[5]!.trim();
    const unpivSet = new Set(unpivCols);
    const keepCols = (tableCols[srcTable] ?? []).filter((c) => !unpivSet.has(c.toUpperCase()));

    const branches = unpivCols.map((col) => {
      const prefix =
        keepCols.length > 0
          ? `${keepCols.map((k) => `"${k.toUpperCase()}"`).join(', ')}, `
          : '';
      return `SELECT ${prefix}'${col}' AS "${nameOut}", "${col}" AS "${valOut}" FROM "${srcTable}" WHERE "${col}" IS NOT NULL`;
    });
    const unionSql = branches.join(' UNION ALL ');
    return trailing
      ? `WITH "_FB_UNPIVOT$" AS (${unionSql}) SELECT * FROM "_FB_UNPIVOT$" ${trailing}`
      : unionSql;
  }

  // 3. `SELECT * EXCLUDE (c1, c2) FROM <table> ...`
  const excludeRe =
    /^SELECT\s+(DISTINCT\s+)?\*\s+EXCLUDE\s*\(([^)]+)\)\s+FROM\s+("?[A-Za-z_][A-Za-z0-9_$]*"?)([\s\S]*)$/i;
  const exMatch = excludeRe.exec(sql);
  if (exMatch) {
    const distinct = exMatch[1] ?? '';
    const excluded = new Set(
      splitTopLevelCommas(exMatch[2]!).map((c) => c.replace(/^"|"$/g, '').toUpperCase()),
    );
    const rawTbl = exMatch[3]!.replace(/^"|"$/g, '').toUpperCase();
    const rest = exMatch[4] ?? '';
    const cols = tableCols[rawTbl];
    if (!cols || cols.length === 0) {
      throw new Error(`SELECT * EXCLUDE requires column metadata for table "${rawTbl}"`);
    }
    const kept = cols.filter((c) => !excluded.has(c.toUpperCase()));
    sql = `SELECT ${distinct}${kept.map((c) => `"${c.toUpperCase()}"`).join(', ')} FROM "${rawTbl}"${rest}`;
  }

  // 4. `GROUP BY ALL`
  if (/\bGROUP\s+BY\s+ALL\b/i.test(sql)) {
    const selFromMatch = /^SELECT\s+(?:FIRST\s+\d+\s+)?(?:DISTINCT\s+)?([\s\S]+?)\s+FROM\s+/i.exec(
      sql,
    );
    if (selFromMatch) {
      const projItems = splitTopLevelCommas(selFromMatch[1]!);
      const groupPositions: number[] = [];
      projItems.forEach((item, idx) => {
        if (!isAggregateProjection(item)) {
          groupPositions.push(idx + 1);
        }
      });
      sql =
        groupPositions.length > 0
          ? sql.replace(/\bGROUP\s+BY\s+ALL\b/i, `GROUP BY ${groupPositions.join(', ')}`)
          : sql.replace(/\s*\bGROUP\s+BY\s+ALL\b/i, '');
    }
  }

  // 5. `QUALIFY <window_predicate>` (before optional top-level `ORDER BY` / `ROWS` / `FETCH`)
  const qualifyRe = /^(SELECT\s+([\s\S]+?)\s+FROM\s+[\s\S]+?)\s+QUALIFY\s+([\s\S]+)$/i;
  const qualMatch = qualifyRe.exec(sql);
  if (qualMatch) {
    const baseSelect = qualMatch[1]!.trim();
    const projPart = qualMatch[2]!.trim();
    const { predicate: rawPred, tail: orderOrLimit } = splitQualifyTail(qualMatch[3]!);
    let qualifyPred = rawPred;

    const projItems = splitTopLevelCommas(projPart);
    const outerNames = projItems.map((item, idx) => extractProjectionAliasOrName(item, idx));
    const isWildcard = projItems.length === 1 && projItems[0] === '*';

    // Check if QUALIFY references an inline window function like `ROW_NUMBER() OVER (...) <= 2`
    const inlineWinRe = /([A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\)\s+OVER\s*\([^)]*\))/i;
    const winInPred = inlineWinRe.exec(qualifyPred);
    let innerSelect = baseSelect;
    if (winInPred) {
      const winExpr = winInPred[1]!;
      // Check if already projected with an alias
      let existingAlias: string | null = null;
      projItems.forEach((p, idx) => {
        if (stripAlias(p).toLowerCase() === winExpr.toLowerCase()) {
          existingAlias = outerNames[idx]!;
        }
      });
      if (existingAlias) {
        qualifyPred = qualifyPred.replace(winExpr, existingAlias);
      } else {
        innerSelect = baseSelect.replace(
          /^SELECT\s+/i,
          `SELECT ${winExpr} AS "_FB_QWIN$", `,
        );
        qualifyPred = qualifyPred.replace(winExpr, '"_FB_QWIN$"');
      }
    }

    const outerCols = isWildcard ? '*' : outerNames.join(', ');
    return `WITH "_FB_QUALIFY$" AS (${innerSelect}) SELECT ${outerCols} FROM "_FB_QUALIFY$" WHERE ${qualifyPred}${orderOrLimit ? ` ${orderOrLimit}` : ''}`;
  }

  return sql;
}

/**
 * Introspect referenced table columns from `RDB$RELATION_FIELDS` when needed and execute
 * an analytical SQL query (`PIVOT` / `UNPIVOT` / `QUALIFY` / `GROUP BY ALL` / `EXCLUDE`) (`M36 Item 2`).
 */
export async function executeAnalyticalSql<T extends Row = Row>(
  db: AnalyticalDatabaseExecutor,
  rawSql: string,
  params?: QueryParams,
): Promise<QueryResult<T>> {
  const tableColumns: Record<string, string[]> = {};
  if (/\b(EXCLUDE|PIVOT|UNPIVOT)\b/i.test(rawSql)) {
    const tblMatch = /\bFROM\s+("?[A-Za-z_][A-Za-z0-9_$]*"?)/i.exec(rawSql);
    if (tblMatch) {
      const tbl = tblMatch[1]!.replace(/^"|"$/g, '').toUpperCase();
      const colRes = await db.query<Record<string, unknown>>(
        `SELECT TRIM(RDB$FIELD_NAME) AS FNAME
         FROM RDB$RELATION_FIELDS
         WHERE TRIM(RDB$RELATION_NAME) = ?
         ORDER BY RDB$FIELD_POSITION`,
        [tbl],
      );
      tableColumns[tbl] = colRes.rows
        .map((r) => String(r.FNAME ?? r.fname ?? ''))
        .filter(Boolean);
    }
  }
  const compiled = rewriteAnalyticalSql(rawSql, { tableColumns });
  return db.query<T>(compiled, params);
}
