/**
 * pgwire/copy-catalog.ts – PostgreSQL v3 `COPY FROM STDIN` / `COPY TO STDOUT`
 * Streaming Codec (CSV, TSV, Binary `PGCOPY\n\xff\r\n\0`) & `pg_catalog`
 * Introspection Queries (`pg_namespace`, `pg_class`, `pg_attribute`, `pg_index`) (`M33 Item 3`).
 */

import type { FieldInfo, Row } from '../types';
import {
  buildPgBackendFrame,
  encodePgCommandComplete,
  type PgWireDatabase,
} from './protocol';

export const PGCOPY_BINARY_SIGNATURE = new Uint8Array([
  0x50, 0x47, 0x43, 0x4f, 0x50, 0x59, 0x0a, 0xff, 0x0d, 0x0a, 0x00,
]);

export type PgCopyFormat = 'text' | 'csv' | 'binary';

export interface ParsedCopyCommand {
  readonly direction: 'in' | 'out';
  readonly table?: string;
  readonly columns?: readonly string[];
  readonly selectSql?: string;
  readonly format: PgCopyFormat;
  readonly header: boolean;
  readonly delimiter: string;
}

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** Encode `CopyInResponse` (`'G'`) or `CopyOutResponse` (`'H'`) frame (`M33 Item 3`). */
function encodeCopyResponse(typeChar: 'G' | 'H', format: PgCopyFormat, colCount: number): Uint8Array {
  const fmtCode = format === 'binary' ? 1 : 0;
  const payload = new Uint8Array(1 + 2 + colCount * 2);
  payload[0] = fmtCode;
  const dv = new DataView(payload.buffer);
  dv.setInt16(1, colCount, false);
  for (let i = 0; i < colCount; i++) {
    dv.setInt16(3 + i * 2, fmtCode, false);
  }
  return buildPgBackendFrame(typeChar, payload);
}

export const encodePgCopyInResponse = (format: PgCopyFormat, colCount: number): Uint8Array =>
  encodeCopyResponse('G', format, colCount);

export const encodePgCopyOutResponse = (format: PgCopyFormat, colCount: number): Uint8Array =>
  encodeCopyResponse('H', format, colCount);

export const encodePgCopyData = (chunk: Uint8Array): Uint8Array =>
  buildPgBackendFrame('d', chunk);

export const encodePgCopyDone = (): Uint8Array =>
  buildPgBackendFrame('c', new Uint8Array(0));

/** Parse PostgreSQL `COPY ... FROM STDIN` and `COPY ... TO STDOUT` SQL statements (`M33 Item 3`). */
export function parsePgCopyStatement(rawSql: string): ParsedCopyCommand | null {
  const trimmed = rawSql.trim().replace(/;+\s*$/, '').trim();
  if (!/^COPY\b/i.test(trimmed)) return null;

  let format: PgCopyFormat = 'text';
  let header = false;
  let delimiter = '\t';

  const withMatch = /\bWITH\s*\(([^)]*)\)\s*$/i.exec(trimmed);
  let core = withMatch ? trimmed.slice(0, withMatch.index).trim() : trimmed;
  if (withMatch) {
    const opts = withMatch[1]!;
    if (/\bFORMAT\s+csv\b/i.test(opts) || /\bCSV\b/i.test(opts)) {
      format = 'csv';
      delimiter = ',';
    } else if (/\bFORMAT\s+binary\b/i.test(opts) || /\bBINARY\b/i.test(opts)) {
      format = 'binary';
    }
    if (/\bHEADER(?:\s+true|\b)/i.test(opts) && !/\bHEADER\s+false\b/i.test(opts)) {
      header = true;
    }
    const delMatch = /\bDELIMITER\s+'([^'])'/i.exec(opts);
    if (delMatch) delimiter = delMatch[1]!;
  } else {
    if (/\bCSV\b/i.test(core)) {
      format = 'csv';
      delimiter = ',';
      if (/\bHEADER\b/i.test(core)) header = true;
      core = core.replace(/\b(?:WITH\s+)?CSV(?:\s+HEADER)?\s*$/i, '').trim();
    } else if (/\bBINARY\b/i.test(core)) {
      format = 'binary';
      core = core.replace(/\b(?:WITH\s+)?BINARY\s*$/i, '').trim();
    }
  }

  // 1. COPY (<select>) TO STDOUT
  const subQueryOut = /^COPY\s*\(([\s\S]+)\)\s+TO\s+STDOUT$/i.exec(core);
  if (subQueryOut) {
    return {
      direction: 'out',
      selectSql: subQueryOut[1]!.trim(),
      format,
      header,
      delimiter,
    };
  }

  // 2. COPY <table> [(cols)] FROM STDIN | TO STDOUT
  const tblMatch =
    /^COPY\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$.]*))(?:\s*\(([^)]+)\))?\s+(FROM\s+STDIN|TO\s+STDOUT)$/i.exec(
      core,
    );
  if (!tblMatch) return null;

  const rawTbl = (tblMatch[1] ?? tblMatch[2] ?? '').replace(/^public\./i, '');
  const cols = tblMatch[3]
    ? tblMatch[3]
        .split(',')
        .map((c) => c.trim().replace(/^"|"$/g, ''))
        .filter(Boolean)
    : undefined;
  const isIn = /^FROM\b/i.test(tblMatch[4]!);

  return {
    direction: isIn ? 'in' : 'out',
    table: rawTbl,
    ...(cols ? { columns: cols } : {}),
    format,
    header,
    delimiter: format === 'csv' && delimiter === '\t' ? ',' : delimiter,
  };
}

function parseCsvLine(line: string, delimiter: string): Array<string | null> {
  const out: Array<string | null> = [];
  let i = 0;
  while (i <= line.length) {
    if (i === line.length) {
      if (line.endsWith(delimiter)) out.push('');
      break;
    }
    if (line[i] === '"') {
      let val = '';
      i++;
      while (i < line.length) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            val += '"';
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          val += line[i]!;
          i++;
        }
      }
      out.push(val);
      if (line[i] === delimiter) i++;
    } else {
      const nextDel = line.indexOf(delimiter, i);
      if (nextDel < 0) {
        const raw = line.slice(i);
        out.push(raw === '' ? null : raw);
        break;
      }
      const raw = line.slice(i, nextDel);
      out.push(raw === '' ? null : raw);
      i = nextDel + 1;
    }
  }
  return out;
}

function coerceCopyScalar(v: string | null): unknown {
  if (v === null) return null;
  if (/^-?\d+$/.test(v) && Math.abs(Number(v)) <= Number.MAX_SAFE_INTEGER) return Number(v);
  if (/^-?\d+\.\d+$/.test(v)) return Number(v);
  return v;
}

/** Encode a `PGCOPY\n\xff\r\n\0` binary stream from rows (`M33 Item 3`). */
export function encodePgCopyBinaryTuples(rows: ReadonlyArray<readonly unknown[]>): Uint8Array {
  const parts: Uint8Array[] = [PGCOPY_BINARY_SIGNATURE];
  const hdrExt = new Uint8Array(8); // flags (0) + header extension length (0)
  parts.push(hdrExt);

  for (const r of rows) {
    const colCountBuf = new Uint8Array(2);
    new DataView(colCountBuf.buffer).setInt16(0, r.length, false);
    parts.push(colCountBuf);
    for (const cell of r) {
      if (cell === null || cell === undefined) {
        const nullLen = new Uint8Array(4);
        new DataView(nullLen.buffer).setInt32(0, -1, false);
        parts.push(nullLen);
      } else {
        const encoded = utf8Enc.encode(String(cell));
        const lenBuf = new Uint8Array(4);
        new DataView(lenBuf.buffer).setInt32(0, encoded.byteLength, false);
        parts.push(lenBuf, encoded);
      }
    }
  }

  const trailer = new Uint8Array(2);
  new DataView(trailer.buffer).setInt16(0, -1, false);
  parts.push(trailer);
  return concatBytes(parts);
}

/** Decode a `PGCOPY\n\xff\r\n\0` binary stream into tuples (`M33 Item 3`). */
export function decodePgCopyBinaryTuples(buf: Uint8Array): unknown[][] {
  if (buf.byteLength < 19) throw new Error('Truncated PGCOPY binary stream');
  for (let i = 0; i < PGCOPY_BINARY_SIGNATURE.byteLength; i++) {
    if (buf[i] !== PGCOPY_BINARY_SIGNATURE[i]) {
      throw new Error('Invalid PGCOPY binary header signature');
    }
  }
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const extLen = dv.getInt32(15, false);
  let off = 19 + extLen;
  const rows: unknown[][] = [];

  while (off + 2 <= buf.byteLength) {
    const fieldCount = dv.getInt16(off, false);
    off += 2;
    if (fieldCount === -1) break;
    const tuple: unknown[] = [];
    for (let f = 0; f < fieldCount; f++) {
      const fLen = dv.getInt32(off, false);
      off += 4;
      if (fLen === -1) {
        tuple.push(null);
      } else {
        const slice = buf.subarray(off, off + fLen);
        off += fLen;
        tuple.push(coerceCopyScalar(utf8Dec.decode(slice)));
      }
    }
    rows.push(tuple);
  }
  return rows;
}

export async function resolveCopyTableColumns(
  db: PgWireDatabase,
  tableUpper: string,
  explicitCols?: readonly string[],
): Promise<string[]> {
  if (explicitCols && explicitCols.length > 0) {
    return explicitCols.map((c) => c.toUpperCase());
  }
  const res = await db.query<Record<string, unknown>>(
    `SELECT TRIM(RDB$FIELD_NAME) AS FNAME
       FROM RDB$RELATION_FIELDS
      WHERE TRIM(RDB$RELATION_NAME) = ?
      ORDER BY RDB$FIELD_POSITION`,
    [tableUpper],
  );
  return res.rows.map((r) => String(r['FNAME'] ?? r['fname'] ?? '').trim());
}

/** Execute `COPY ... FROM STDIN` once `CopyDone` (`'c'`) arrives (`M33 Item 3`). */
export async function executePgCopyInPayload(
  db: PgWireDatabase,
  cmd: ParsedCopyCommand,
  colsUpper: readonly string[],
  rawPayload: Uint8Array,
): Promise<Uint8Array[]> {
  const tblUpper = cmd.table!.toUpperCase();
  let tuples: unknown[][];

  if (cmd.format === 'binary') {
    tuples = decodePgCopyBinaryTuples(rawPayload);
  } else {
    const text = utf8Dec.decode(rawPayload).replace(/\r\n/g, '\n');
    let lines = text.split('\n').filter((l) => l.length > 0 && l !== '\\.');
    if (cmd.header && lines.length > 0) lines = lines.slice(1);
    tuples = lines.map((line) => {
      if (cmd.format === 'csv') {
        return parseCsvLine(line, cmd.delimiter).map(coerceCopyScalar);
      }
      return line
        .split(cmd.delimiter)
        .map((cell) => (cell === '\\N' ? null : coerceCopyScalar(cell)));
    });
  }

  if (tuples.length > 0) {
    const qCols = colsUpper.map((c) => `"${c}"`).join(', ');
    const ph = colsUpper.map(() => '?').join(', ');
    const dml = `INSERT INTO "${tblUpper}" (${qCols}) VALUES (${ph})`;
    for (const tup of tuples) {
      const params = colsUpper.map((_, i) => tup[i] ?? null);
      if (typeof db.execute === 'function') await db.execute(dml, params);
      else if (typeof db.exec === 'function') await db.exec(dml, params);
      else await db.query(dml, params);
    }
  }

  return [encodePgCommandComplete(`COPY ${tuples.length}`)];
}

/** Execute `COPY ... TO STDOUT` and return wire frames (`'H'`, `'d'`..., `'c'`, `'C'`) (`M33 Item 3`). */
export async function executePgCopyOut(
  db: PgWireDatabase,
  cmd: ParsedCopyCommand,
): Promise<Uint8Array[]> {
  const sql = cmd.selectSql
    ? cmd.selectSql
    : cmd.columns && cmd.columns.length > 0
      ? `SELECT ${cmd.columns.map((c) => `"${c.toUpperCase()}"`).join(', ')} FROM "${cmd.table!.toUpperCase()}"`
      : `SELECT * FROM "${cmd.table!.toUpperCase()}"`;

  const res = await db.query<Row>(sql);
  const fields: FieldInfo[] =
    res.fields && res.fields.length > 0
      ? res.fields
      : res.rows.length > 0
        ? Object.keys(res.rows[0]!).map((k) => ({ name: k }))
        : (cmd.columns ?? []).map((k) => ({ name: k }));

  const frames: Uint8Array[] = [encodePgCopyOutResponse(cmd.format, fields.length)];

  const matrix: unknown[][] = res.rows.map((r) =>
    fields.map((f) => r[f.name] ?? r[f.name.toUpperCase()] ?? r[f.name.toLowerCase()] ?? null),
  );

  if (cmd.format === 'binary') {
    frames.push(encodePgCopyData(encodePgCopyBinaryTuples(matrix)));
  } else {
    if (cmd.header && fields.length > 0) {
      const hdrLine = `${fields.map((f) => f.name.toLowerCase()).join(cmd.delimiter)}\n`;
      frames.push(encodePgCopyData(utf8Enc.encode(hdrLine)));
    }
    for (const tup of matrix) {
      const line =
        cmd.format === 'csv'
          ? tup
              .map((v) => {
                if (v === null || v === undefined) return '';
                const s = String(v);
                return s.includes(cmd.delimiter) || s.includes('"') || s.includes('\n')
                  ? `"${s.replace(/"/g, '""')}"`
                  : s;
              })
              .join(cmd.delimiter)
          : tup.map((v) => (v === null || v === undefined ? '\\N' : String(v))).join(cmd.delimiter);
      frames.push(encodePgCopyData(utf8Enc.encode(`${line}\n`)));
    }
  }

  frames.push(encodePgCopyDone(), encodePgCommandComplete(`COPY ${matrix.length}`));
  return frames;
}

/** Translate PostgreSQL `pg_catalog` GUI introspection queries to Firebird `RDB$*` (`M33 Item 3`). */
export function translatePgCatalogQuery(
  trimmedSql: string,
):
  | { kind: 'synthetic'; fields: FieldInfo[]; rows: unknown[][] }
  | { kind: 'firebird'; sql: string; isSelect: boolean }
  | null {
  if (/\bpg_namespace\b/i.test(trimmedSql)) {
    return {
      kind: 'synthetic',
      fields: [
        { name: 'oid', typeName: 'INTEGER' },
        { name: 'nspname', typeName: 'VARYING' },
      ],
      rows: [
        [2200, 'public'],
        [11, 'pg_catalog'],
        [13000, 'information_schema'],
      ],
    };
  }

  if (/\bpg_class\b/i.test(trimmedSql)) {
    return {
      kind: 'firebird',
      isSelect: true,
      sql: `SELECT RDB$RELATION_ID + 16384 AS "oid",
                   LOWER(TRIM(RDB$RELATION_NAME)) AS "relname",
                   2200 AS "relnamespace",
                   CASE WHEN RDB$VIEW_BLR IS NULL THEN 'r' ELSE 'v' END AS "relkind"
              FROM RDB$RELATIONS
             WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0
             ORDER BY RDB$RELATION_NAME`,
    };
  }

  if (/\bpg_attribute\b/i.test(trimmedSql)) {
    return {
      kind: 'firebird',
      isSelect: true,
      sql: `SELECT r.RDB$RELATION_ID + 16384 AS "attrelid",
                   LOWER(TRIM(rf.RDB$RELATION_NAME)) AS "relname",
                   LOWER(TRIM(rf.RDB$FIELD_NAME)) AS "attname",
                   rf.RDB$FIELD_POSITION + 1 AS "attnum",
                   COALESCE(rf.RDB$NULL_FLAG, 0) AS "attnotnull"
              FROM RDB$RELATION_FIELDS rf
              JOIN RDB$RELATIONS r ON r.RDB$RELATION_NAME = rf.RDB$RELATION_NAME
             WHERE COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0
             ORDER BY rf.RDB$RELATION_NAME, rf.RDB$FIELD_POSITION`,
    };
  }

  if (/\bpg_index\b/i.test(trimmedSql) || /\bpg_indexes\b/i.test(trimmedSql)) {
    return {
      kind: 'firebird',
      isSelect: true,
      sql: `SELECT 'public' AS "schemaname",
                   LOWER(TRIM(i.RDB$RELATION_NAME)) AS "tablename",
                   LOWER(TRIM(i.RDB$INDEX_NAME)) AS "indexname",
                   COALESCE(i.RDB$UNIQUE_FLAG, 0) AS "indisunique"
              FROM RDB$INDICES i
             WHERE COALESCE(i.RDB$SYSTEM_FLAG, 0) = 0
             ORDER BY i.RDB$RELATION_NAME, i.RDB$INDEX_NAME`,
    };
  }

  return null;
}

/** Rewrite common `pg_catalog` / `information_schema` / Postgres session commands for Firebird (`M32 Item 3`). */
export function translatePgCompatSql(
  rawSql: string,
  serverVersion: string,
):
  | { kind: 'noop'; tag: string }
  | { kind: 'tx'; action: 'BEGIN' | 'COMMIT' | 'ROLLBACK' }
  | { kind: 'synthetic'; fields: FieldInfo[]; rows: unknown[][] }
  | { kind: 'firebird'; sql: string; isSelect: boolean } {
  const trimmed = rawSql.trim().replace(/;+\s*$/, '').trim();
  if (!trimmed) return { kind: 'noop', tag: '' };

  if (/^BEGIN(\s+TRANSACTION|\s+WORK)?$/i.test(trimmed) || /^START\s+TRANSACTION/i.test(trimmed)) {
    return { kind: 'tx', action: 'BEGIN' };
  }
  if (/^COMMIT(\s+TRANSACTION|\s+WORK)?$/i.test(trimmed) || /^END(\s+TRANSACTION)?$/i.test(trimmed)) {
    return { kind: 'tx', action: 'COMMIT' };
  }
  if (/^ROLLBACK(\s+TRANSACTION|\s+WORK)?$/i.test(trimmed)) {
    return { kind: 'tx', action: 'ROLLBACK' };
  }
  if (/^SET\s+/i.test(trimmed)) return { kind: 'noop', tag: 'SET' };
  if (/^(DISCARD\s+ALL|DEALLOCATE\s+ALL|UNLISTEN\s+\*|RESET\s+ALL)/i.test(trimmed)) {
    return { kind: 'noop', tag: trimmed.split(/\s+/)[0]!.toUpperCase() };
  }
  if (/^SHOW\s+TRANSACTION\s+ISOLATION\s+LEVEL$/i.test(trimmed)) {
    return {
      kind: 'synthetic',
      fields: [{ name: 'transaction_isolation', typeName: 'VARYING' }],
      rows: [['read committed']],
    };
  }
  if (/^SHOW\s+/i.test(trimmed)) {
    return {
      kind: 'synthetic',
      fields: [{ name: 'setting', typeName: 'VARYING' }],
      rows: [['UTF8']],
    };
  }
  if (/^SELECT\s+version\s*\(\s*\)/i.test(trimmed)) {
    return {
      kind: 'synthetic',
      fields: [{ name: 'version', typeName: 'VARYING' }],
      rows: [[`PostgreSQL ${serverVersion} on wasm32-electric-firebird`]],
    };
  }
  if (/^SELECT\s+current_schema\s*\(\s*\)/i.test(trimmed)) {
    return {
      kind: 'synthetic',
      fields: [{ name: 'current_schema', typeName: 'VARYING' }],
      rows: [['public']],
    };
  }
  if (/^SELECT\s+current_database\s*\(\s*\)/i.test(trimmed)) {
    return {
      kind: 'synthetic',
      fields: [{ name: 'current_database', typeName: 'VARYING' }],
      rows: [['firebird']],
    };
  }
  if (/information_schema\.tables/i.test(trimmed)) {
    return {
      kind: 'firebird',
      isSelect: true,
      sql: `SELECT 'public' AS "table_schema", LOWER(TRIM(RDB$RELATION_NAME)) AS "table_name", 'BASE TABLE' AS "table_type"
              FROM RDB$RELATIONS
             WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND RDB$VIEW_BLR IS NULL
             ORDER BY RDB$RELATION_NAME`,
    };
  }
  if (/information_schema\.columns/i.test(trimmed)) {
    return {
      kind: 'firebird',
      isSelect: true,
      sql: `SELECT 'public' AS "table_schema",
                   LOWER(TRIM(rf.RDB$RELATION_NAME)) AS "table_name",
                   LOWER(TRIM(rf.RDB$FIELD_NAME)) AS "column_name",
                   rf.RDB$FIELD_POSITION + 1 AS "ordinal_position"
              FROM RDB$RELATION_FIELDS rf
              JOIN RDB$RELATIONS r ON r.RDB$RELATION_NAME = rf.RDB$RELATION_NAME
             WHERE COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0
             ORDER BY rf.RDB$RELATION_NAME, rf.RDB$FIELD_POSITION`,
    };
  }

  const pgCatalog = translatePgCatalogQuery(trimmed);
  if (pgCatalog) return pgCatalog;

  let fbSql = trimmed.replace(/::[a-zA-Z_][a-zA-Z0-9_]*(?:\[\])?/g, '');
  if (/^SELECT\b/i.test(fbSql) && !/\bFROM\b/i.test(fbSql)) {
    fbSql = `${fbSql} FROM RDB$DATABASE`;
  }
  const isSelect = /^\s*(SELECT|WITH)\b/i.test(fbSql) || /\bRETURNING\b/i.test(fbSql);
  return { kind: 'firebird', sql: fbSql, isSelect };
}
