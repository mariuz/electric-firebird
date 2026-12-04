/**
 * parquet.ts – Zero-Dependency Pure-TypeScript Apache Parquet (`PAR1`) Columnar
 * File Reader & Writer (`writeParquet`, `readParquet`, `exportParquet`, `loadParquet`,
 * `createParquetVirtualTableProvider`) (`M33 Item 2`).
 */

import type { QueryParams, QueryResult, Row } from './types';
import {
  PCodec,
  PEncoding,
  PPageType,
  PType,
  TCompact,
  ThriftCompactReader,
  decodeParquetPageHeader,
  decodeParquetStatScalar,
  encodeParquetPageHeader,
  encodeParquetStatScalar,
  parquetGzipCompress,
  parquetGzipDecompress,
  serializeParquetFileMetaData,
  type ParquetChunkMeta,
} from './parquet-thrift';

export const PARQUET_MAGIC = new Uint8Array([0x50, 0x41, 0x52, 0x31]); // "PAR1"

export type ParquetLogicalType = 'BOOLEAN' | 'INT32' | 'INT64' | 'DOUBLE' | 'UTF8';

export interface ParquetColumnSchema {
  readonly name: string;
  readonly type: ParquetLogicalType;
  readonly nullable?: boolean;
  /** Enable dictionary encoding for string columns. @default false */
  readonly dictionary?: boolean;
}

export interface WriteParquetOptions {
  readonly schema?: readonly ParquetColumnSchema[];
  readonly rowGroupSize?: number;
  readonly compression?: 'UNCOMPRESSED' | 'GZIP';
}

export interface ParquetRowGroupFilter {
  readonly column: string;
  readonly op: '=' | '>' | '>=' | '<' | '<=' | 'between';
  readonly value: number | string;
  readonly upperValue?: number | string;
}

export interface ReadParquetOptions {
  /** Column projection subset (reads only requested column chunks!). */
  readonly columns?: readonly string[];
  /** Row-group `Statistics` (`min_value` / `max_value`) predicate pushdown filter. */
  readonly rowGroupFilter?: ParquetRowGroupFilter;
}

export interface ReadParquetResult<T extends Row = Row> {
  readonly schema: readonly ParquetColumnSchema[];
  readonly rows: T[];
  readonly totalRows: number;
  readonly rowGroupsRead: number;
  readonly rowGroupsSkipped: number;
}

export interface ParquetDatabase {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

function inferParquetSchema(rows: readonly Row[]): ParquetColumnSchema[] {
  if (rows.length === 0) return [];
  const keys = Object.keys(rows[0]!);
  return keys.map((name) => {
    let sample: unknown = null;
    for (const r of rows) {
      const v = r[name];
      if (v !== null && v !== undefined) {
        sample = v;
        break;
      }
    }
    let type: ParquetLogicalType = 'UTF8';
    if (typeof sample === 'boolean') type = 'BOOLEAN';
    else if (typeof sample === 'bigint') type = 'INT64';
    else if (typeof sample === 'number') {
      type = Number.isInteger(sample)
        ? Math.abs(sample) <= 2147483647
          ? 'INT32'
          : 'INT64'
        : 'DOUBLE';
    }
    return { name, type, nullable: true, dictionary: type === 'UTF8' };
  });
}

function packValidityBitmap(values: readonly unknown[]): { bitmap: Uint8Array; nullCount: number } {
  const byteLen = Math.ceil(values.length / 8);
  const bitmap = new Uint8Array(byteLen);
  let nullCount = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== null && v !== undefined) bitmap[i >>> 3]! |= 1 << (i & 7);
    else nullCount++;
  }
  return { bitmap, nullCount };
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const c of chunks) len += c.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Encode rows into a binary Apache Parquet (`PAR1`) file (`M33 Item 2`).
 */
export async function writeParquet(
  rows: readonly Row[],
  options: WriteParquetOptions = {},
): Promise<Uint8Array> {
  const schema = options.schema ?? inferParquetSchema(rows);
  const rgSize = Math.max(1, options.rowGroupSize ?? 2_048);
  const useGzip = options.compression === 'GZIP';
  const codec = useGzip ? PCodec.GZIP : PCodec.UNCOMPRESSED;

  const fileParts: Uint8Array[] = [PARQUET_MAGIC];
  let byteOffset = PARQUET_MAGIC.byteLength;
  const rowGroupsMeta: Array<{ numRows: number; totalByteSize: number; chunks: ParquetChunkMeta[] }> = [];

  for (let rgStart = 0; rgStart < rows.length || (rows.length === 0 && rgStart === 0); rgStart += rgSize) {
    const slice = rows.slice(rgStart, rgStart + rgSize);
    const chunkMetas: ParquetChunkMeta[] = [];
    let rgBytes = 0;

    for (const col of schema) {
      const colVals = slice.map(
        (r) => r[col.name] ?? r[col.name.toUpperCase()] ?? r[col.name.toLowerCase()] ?? null,
      );
      const { bitmap, nullCount } = packValidityBitmap(colVals);
      const nonNull = colVals.filter((v) => v !== null && v !== undefined);

      let minVal: unknown = null;
      let maxVal: unknown = null;
      for (const v of nonNull) {
        const cmp = col.type === 'UTF8' ? String(v) : Number(v);
        if (minVal === null || cmp < (minVal as number | string)) minVal = cmp;
        if (maxVal === null || cmp > (maxVal as number | string)) maxVal = cmp;
      }

      const physType =
        col.type === 'BOOLEAN'
          ? PType.BOOLEAN
          : col.type === 'INT32'
            ? PType.INT32
            : col.type === 'INT64'
              ? PType.INT64
              : col.type === 'DOUBLE'
                ? PType.DOUBLE
                : PType.BYTE_ARRAY;

      let dictPageOffset: number | null = null;
      let encoding: number = PEncoding.PLAIN;
      let valuesPayload: Uint8Array;
      let chunkUncompressed = 0;
      let chunkCompressed = 0;

      if (col.type === 'UTF8' && col.dictionary !== false && nonNull.length > 0) {
        encoding = PEncoding.RLE_DICTIONARY;
        const dictMap = new Map<string, number>();
        const dictEntries: Uint8Array[] = [];
        const indices = new Uint32Array(nonNull.length);
        for (let i = 0; i < nonNull.length; i++) {
          const s = String(nonNull[i]);
          let idx = dictMap.get(s);
          if (idx === undefined) {
            idx = dictMap.size;
            dictMap.set(s, idx);
            const sb = utf8Enc.encode(s);
            const lb = new Uint8Array(4);
            new DataView(lb.buffer).setUint32(0, sb.byteLength, true);
            dictEntries.push(lb, sb);
          }
          indices[i] = idx;
        }
        const dictRaw = concatChunks(dictEntries);
        const dictComp = useGzip ? await parquetGzipCompress(dictRaw) : dictRaw;
        const dictHdr = encodeParquetPageHeader(
          PPageType.DICTIONARY_PAGE,
          dictRaw.byteLength,
          dictComp.byteLength,
          dictMap.size,
          PEncoding.PLAIN,
        );
        dictPageOffset = byteOffset;
        fileParts.push(dictHdr, dictComp);
        byteOffset += dictHdr.byteLength + dictComp.byteLength;
        chunkUncompressed += dictHdr.byteLength + dictRaw.byteLength;
        chunkCompressed += dictHdr.byteLength + dictComp.byteLength;

        valuesPayload = new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength);
      } else if (col.type === 'INT32') {
        const buf = new Uint8Array(nonNull.length * 4);
        const dv = new DataView(buf.buffer);
        for (let i = 0; i < nonNull.length; i++) dv.setInt32(i * 4, Number(nonNull[i]), true);
        valuesPayload = buf;
      } else if (col.type === 'INT64') {
        const buf = new Uint8Array(nonNull.length * 8);
        const dv = new DataView(buf.buffer);
        for (let i = 0; i < nonNull.length; i++) {
          dv.setBigInt64(
            i * 8,
            typeof nonNull[i] === 'bigint' ? (nonNull[i] as bigint) : BigInt(Math.trunc(Number(nonNull[i]))),
            true,
          );
        }
        valuesPayload = buf;
      } else if (col.type === 'DOUBLE') {
        const buf = new Uint8Array(nonNull.length * 8);
        const dv = new DataView(buf.buffer);
        for (let i = 0; i < nonNull.length; i++) dv.setFloat64(i * 8, Number(nonNull[i]), true);
        valuesPayload = buf;
      } else if (col.type === 'BOOLEAN') {
        const buf = new Uint8Array(Math.ceil(nonNull.length / 8));
        for (let i = 0; i < nonNull.length; i++) {
          if (nonNull[i]) buf[i >>> 3]! |= 1 << (i & 7);
        }
        valuesPayload = buf;
      } else {
        const parts: Uint8Array[] = [];
        for (const v of nonNull) {
          const sb = utf8Enc.encode(String(v));
          const lb = new Uint8Array(4);
          new DataView(lb.buffer).setUint32(0, sb.byteLength, true);
          parts.push(lb, sb);
        }
        valuesPayload = concatChunks(parts);
      }

      const defLenBuf = new Uint8Array(4);
      new DataView(defLenBuf.buffer).setUint32(0, bitmap.byteLength, true);
      const dataRaw = concatChunks([defLenBuf, bitmap, valuesPayload]);
      const dataComp = useGzip ? await parquetGzipCompress(dataRaw) : dataRaw;
      const dataHdr = encodeParquetPageHeader(
        PPageType.DATA_PAGE,
        dataRaw.byteLength,
        dataComp.byteLength,
        colVals.length,
        encoding,
      );
      const dataPageOffset = byteOffset;
      fileParts.push(dataHdr, dataComp);
      byteOffset += dataHdr.byteLength + dataComp.byteLength;
      chunkUncompressed += dataHdr.byteLength + dataRaw.byteLength;
      chunkCompressed += dataHdr.byteLength + dataComp.byteLength;
      rgBytes += chunkUncompressed;

      chunkMetas.push({
        colSchema: col,
        physType,
        encoding,
        dataPageOffset,
        dictPageOffset,
        totalUncompressed: chunkUncompressed,
        totalCompressed: chunkCompressed,
        numValues: colVals.length,
        nullCount,
        minBytes: minVal !== null ? encodeParquetStatScalar(col.type, minVal) : null,
        maxBytes: maxVal !== null ? encodeParquetStatScalar(col.type, maxVal) : null,
      });
    }

    rowGroupsMeta.push({ numRows: slice.length, totalByteSize: rgBytes, chunks: chunkMetas });
    if (rows.length === 0) break;
  }

  const metaBytes = serializeParquetFileMetaData(schema, rows.length, codec, rowGroupsMeta);
  const footerLenBuf = new Uint8Array(4);
  new DataView(footerLenBuf.buffer).setUint32(0, metaBytes.byteLength, true);
  fileParts.push(metaBytes, footerLenBuf, PARQUET_MAGIC);
  return concatChunks(fileParts);
}

function rowGroupMatchesFilter(
  filter: ParquetRowGroupFilter,
  colType: ParquetLogicalType,
  minBytes: Uint8Array | null,
  maxBytes: Uint8Array | null,
): boolean {
  if (!minBytes || !maxBytes) return true;
  const minV = decodeParquetStatScalar(colType, minBytes);
  const maxV = decodeParquetStatScalar(colType, maxBytes);
  const target = filter.value;
  switch (filter.op) {
    case '=':
      return target >= minV && target <= maxV;
    case '>':
      return maxV > target;
    case '>=':
      return maxV >= target;
    case '<':
      return minV < target;
    case '<=':
      return minV <= target;
    case 'between': {
      const hi = filter.upperValue ?? target;
      return maxV >= target && minV <= hi;
    }
  }
}

/**
 * Decode an Apache Parquet (`PAR1`) file with optional column projection & row-group
 * min/max statistics pushdown (`M33 Item 2`).
 */
export async function readParquet<T extends Row = Row>(
  bytes: Uint8Array,
  options: ReadParquetOptions = {},
): Promise<ReadParquetResult<T>> {
  if (
    bytes.byteLength < 12 ||
    bytes[0] !== 0x50 ||
    bytes[1] !== 0x41 ||
    bytes[2] !== 0x52 ||
    bytes[3] !== 0x31 ||
    bytes[bytes.byteLength - 4] !== 0x50 ||
    bytes[bytes.byteLength - 3] !== 0x41 ||
    bytes[bytes.byteLength - 2] !== 0x52 ||
    bytes[bytes.byteLength - 1] !== 0x31
  ) {
    throw new Error('Invalid Apache Parquet file: missing "PAR1" magic bytes.');
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footerLen = dv.getUint32(bytes.byteLength - 8, true);
  const metaStart = bytes.byteLength - 8 - footerLen;
  const r = new ThriftCompactReader(bytes.subarray(metaStart, metaStart + footerLen));

  const schema: ParquetColumnSchema[] = [];
  let totalRows = 0;

  interface ParsedChunk {
    physType: number;
    codec: number;
    numValues: number;
    dataPageOffset: number;
    dictPageOffset: number | null;
    minBytes: Uint8Array | null;
    maxBytes: Uint8Array | null;
  }
  const parsedRowGroups: Array<{ numRows: number; chunks: ParsedChunk[] }> = [];

  for (let f = r.readFieldHeader(); f !== null; f = r.readFieldHeader()) {
    if (f.fieldId === 2 && f.type === TCompact.LIST) {
      const { length } = r.readListHeader();
      for (let i = 0; i < length; i++) {
        r.enterStruct();
        let pType = -1;
        let repType = 1;
        let name = '';
        let converted = -1;
        let numChildren = 0;
        for (let sf = r.readFieldHeader(); sf !== null; sf = r.readFieldHeader()) {
          if (sf.fieldId === 1) pType = r.readZigZag32();
          else if (sf.fieldId === 3) repType = r.readZigZag32();
          else if (sf.fieldId === 4) name = r.readString();
          else if (sf.fieldId === 5) numChildren = r.readZigZag32();
          else if (sf.fieldId === 6) converted = r.readZigZag32();
          else r.skipValue(sf.type);
        }
        if (numChildren === 0 && pType >= 0) {
          const logType: ParquetLogicalType =
            pType === PType.BOOLEAN
              ? 'BOOLEAN'
              : pType === PType.INT32
                ? 'INT32'
                : pType === PType.INT64
                  ? 'INT64'
                  : pType === PType.DOUBLE
                    ? 'DOUBLE'
                    : converted === 0 || pType === PType.BYTE_ARRAY
                      ? 'UTF8'
                      : 'UTF8';
          schema.push({ name, type: logType, nullable: repType !== 0 });
        }
      }
    } else if (f.fieldId === 3) {
      totalRows = Number(r.readZigZag64());
    } else if (f.fieldId === 4 && f.type === TCompact.LIST) {
      const { length: rgCount } = r.readListHeader();
      for (let rgIdx = 0; rgIdx < rgCount; rgIdx++) {
        r.enterStruct();
        let rgRows = 0;
        const chunks: ParsedChunk[] = [];
        for (let rf = r.readFieldHeader(); rf !== null; rf = r.readFieldHeader()) {
          if (rf.fieldId === 1 && rf.type === TCompact.LIST) {
            const { length: colCount } = r.readListHeader();
            for (let c = 0; c < colCount; c++) {
              r.enterStruct();
              const chunk: ParsedChunk = {
                physType: PType.BYTE_ARRAY,
                codec: PCodec.UNCOMPRESSED,
                numValues: 0,
                dataPageOffset: 0,
                dictPageOffset: null,
                minBytes: null,
                maxBytes: null,
              };
              for (let cf = r.readFieldHeader(); cf !== null; cf = r.readFieldHeader()) {
                if (cf.fieldId === 3 && cf.type === TCompact.STRUCT) {
                  r.enterStruct();
                  for (let mf = r.readFieldHeader(); mf !== null; mf = r.readFieldHeader()) {
                    if (mf.fieldId === 1) chunk.physType = r.readZigZag32();
                    else if (mf.fieldId === 4) chunk.codec = r.readZigZag32();
                    else if (mf.fieldId === 5) chunk.numValues = Number(r.readZigZag64());
                    else if (mf.fieldId === 9) chunk.dataPageOffset = Number(r.readZigZag64());
                    else if (mf.fieldId === 11) chunk.dictPageOffset = Number(r.readZigZag64());
                    else if (mf.fieldId === 12 && mf.type === TCompact.STRUCT) {
                      r.enterStruct();
                      for (let stf = r.readFieldHeader(); stf !== null; stf = r.readFieldHeader()) {
                        if (stf.fieldId === 5) chunk.maxBytes = r.readBinary();
                        else if (stf.fieldId === 6) chunk.minBytes = r.readBinary();
                        else r.skipValue(stf.type);
                      }
                    } else {
                      r.skipValue(mf.type);
                    }
                  }
                } else {
                  r.skipValue(cf.type);
                }
              }
              chunks.push(chunk);
            }
          } else if (rf.fieldId === 3) {
            rgRows = Number(r.readZigZag64());
          } else {
            r.skipValue(rf.type);
          }
        }
        parsedRowGroups.push({ numRows: rgRows, chunks });
      }
    } else {
      r.skipValue(f.type);
    }
  }

  const projectedIndices = options.columns
    ? options.columns
        .map((cn) => schema.findIndex((s) => s.name.toUpperCase() === cn.toUpperCase()))
        .filter((idx) => idx >= 0)
    : schema.map((_, idx) => idx);

  const filterColIdx = options.rowGroupFilter
    ? schema.findIndex(
        (s) => s.name.toUpperCase() === options.rowGroupFilter!.column.toUpperCase(),
      )
    : -1;

  const outRows: T[] = [];
  let rowGroupsRead = 0;
  let rowGroupsSkipped = 0;

  for (const rg of parsedRowGroups) {
    if (filterColIdx >= 0 && options.rowGroupFilter) {
      const ch = rg.chunks[filterColIdx]!;
      const colSchema = schema[filterColIdx]!;
      if (!rowGroupMatchesFilter(options.rowGroupFilter, colSchema.type, ch.minBytes, ch.maxBytes)) {
        rowGroupsSkipped += 1;
        continue;
      }
    }
    rowGroupsRead += 1;
    if (rg.numRows === 0) continue;

    const indicesToDecode =
      filterColIdx >= 0 && !projectedIndices.includes(filterColIdx)
        ? [...projectedIndices, filterColIdx]
        : projectedIndices;

    const decodedCols = new Map<string, unknown[]>();
    for (const colIdx of indicesToDecode) {
      const colSchema = schema[colIdx]!;
      const ch = rg.chunks[colIdx]!;

      let dictStrings: string[] | null = null;
      if (ch.dictPageOffset !== null) {
        const dHdr = decodeParquetPageHeader(bytes, ch.dictPageOffset);
        const dComp = bytes.subarray(dHdr.nextOffset, dHdr.nextOffset + dHdr.compressedSize);
        const dRaw = ch.codec === PCodec.GZIP ? await parquetGzipDecompress(dComp) : dComp;
        dictStrings = [];
        let doff = 0;
        const dDv = new DataView(dRaw.buffer, dRaw.byteOffset, dRaw.byteLength);
        for (let di = 0; di < dHdr.numValues; di++) {
          const slen = dDv.getUint32(doff, true);
          doff += 4;
          dictStrings.push(utf8Dec.decode(dRaw.subarray(doff, doff + slen)));
          doff += slen;
        }
      }

      const pHdr = decodeParquetPageHeader(bytes, ch.dataPageOffset);
      const pComp = bytes.subarray(pHdr.nextOffset, pHdr.nextOffset + pHdr.compressedSize);
      const pRaw = ch.codec === PCodec.GZIP ? await parquetGzipDecompress(pComp) : pComp;
      const pDv = new DataView(pRaw.buffer, pRaw.byteOffset, pRaw.byteLength);
      const defBitmapLen = pDv.getUint32(0, true);
      const bitmap = pRaw.subarray(4, 4 + defBitmapLen);
      const valBuf = pRaw.subarray(4 + defBitmapLen);
      const vDv = new DataView(valBuf.buffer, valBuf.byteOffset, valBuf.byteLength);

      const colArr: unknown[] = new Array(rg.numRows);
      let nonNullCursor = 0;
      let byteCursor = 0;
      for (let rowI = 0; rowI < rg.numRows; rowI++) {
        const isValid = (bitmap[rowI >>> 3]! & (1 << (rowI & 7))) !== 0;
        if (!isValid) {
          colArr[rowI] = null;
          continue;
        }
        if (pHdr.encoding === PEncoding.RLE_DICTIONARY && dictStrings) {
          const dictIdx = vDv.getUint32(nonNullCursor * 4, true);
          colArr[rowI] = dictStrings[dictIdx] ?? '';
        } else if (colSchema.type === 'INT32') {
          colArr[rowI] = vDv.getInt32(nonNullCursor * 4, true);
        } else if (colSchema.type === 'INT64') {
          colArr[rowI] = Number(vDv.getBigInt64(nonNullCursor * 8, true));
        } else if (colSchema.type === 'DOUBLE') {
          colArr[rowI] = vDv.getFloat64(nonNullCursor * 8, true);
        } else if (colSchema.type === 'BOOLEAN') {
          colArr[rowI] = (valBuf[nonNullCursor >>> 3]! & (1 << (nonNullCursor & 7))) !== 0;
        } else {
          const slen = vDv.getUint32(byteCursor, true);
          byteCursor += 4;
          colArr[rowI] = utf8Dec.decode(valBuf.subarray(byteCursor, byteCursor + slen));
          byteCursor += slen;
        }
        nonNullCursor++;
      }
      decodedCols.set(colSchema.name, colArr);
    }

    const filterColName = filterColIdx >= 0 ? schema[filterColIdx]!.name : null;
    const filterArr = filterColName ? decodedCols.get(filterColName) : undefined;
    const projNames = projectedIndices.map((idx) => schema[idx]!.name);

    for (let rowI = 0; rowI < rg.numRows; rowI++) {
      if (filterArr && options.rowGroupFilter) {
        const cell = filterArr[rowI];
        if (cell === null || cell === undefined) continue;
        const cmp = typeof cell === 'number' || typeof cell === 'string' ? cell : String(cell);
        const f = options.rowGroupFilter;
        const pass =
          f.op === '='
            ? cmp === f.value
            : f.op === '>'
              ? cmp > f.value
              : f.op === '>='
                ? cmp >= f.value
                : f.op === '<'
                  ? cmp < f.value
                  : f.op === '<='
                    ? cmp <= f.value
                    : cmp >= f.value && cmp <= (f.upperValue ?? f.value);
        if (!pass) continue;
      }
      const obj: Record<string, unknown> = {};
      for (const cName of projNames) {
        obj[cName] = decodedCols.get(cName)?.[rowI] ?? null;
      }
      outRows.push(obj as T);
    }
  }

  return {
    schema: projectedIndices.map((idx) => schema[idx]!),
    rows: outRows,
    totalRows,
    rowGroupsRead,
    rowGroupsSkipped,
  };
}

/** Execute a SQL query against `db` and export the result set as a `PAR1` Parquet file (`M33 Item 2`). */
export async function exportParquet(
  db: ParquetDatabase,
  sql: string,
  params: QueryParams = [],
  options: WriteParquetOptions = {},
): Promise<Uint8Array> {
  const res = await db.query<Row>(sql, params);
  return writeParquet(res.rows, options);
}

/** Load a `PAR1` Parquet buffer into a Firebird table (`M33 Item 2`). */
export async function loadParquet(
  db: ParquetDatabase,
  tableName: string,
  parquetBytes: Uint8Array,
  options: { createTable?: boolean; primaryKey?: string } & ReadParquetOptions = {},
): Promise<{ insertedRows: number; rowGroupsRead: number; rowGroupsSkipped: number }> {
  const parsed = await readParquet(parquetBytes, options);
  const tblUpper = tableName.trim().replace(/^"|"$/g, '').toUpperCase();
  const execSql = async (s: string, p: QueryParams = []) => {
    if (typeof db.execute === 'function') await db.execute(s, p);
    else if (typeof db.exec === 'function') await db.exec(s, p);
    else await db.query(s, p);
  };

  if (options.createTable && parsed.schema.length > 0) {
    const chk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [tblUpper],
    );
    const cnt = Number((chk.rows[0]?.['CNT'] ?? chk.rows[0]?.['cnt']) ?? 0);
    if (cnt === 0) {
      const pkUpper = options.primaryKey?.toUpperCase();
      const defs = parsed.schema
        .map((col) => {
          const cu = col.name.toUpperCase();
          const fbType =
            col.type === 'BOOLEAN'
              ? 'BOOLEAN'
              : col.type === 'INT32'
                ? 'INTEGER'
                : col.type === 'INT64'
                  ? 'BIGINT'
                  : col.type === 'DOUBLE'
                    ? 'DOUBLE PRECISION'
                    : 'VARCHAR(1024)';
          const pkClause = pkUpper && cu === pkUpper ? ' NOT NULL PRIMARY KEY' : '';
          return `"${cu}" ${fbType}${pkClause}`;
        })
        .join(', ');
      await execSql(`CREATE TABLE "${tblUpper}" (${defs})`);
    }
  }

  if (parsed.rows.length > 0 && parsed.schema.length > 0) {
    const cols = parsed.schema.map((s) => s.name);
    const quotedCols = cols.map((c) => `"${c.toUpperCase()}"`).join(', ');
    const placeholders = cols.map(() => '?').join(', ');
    const pkUpper = options.primaryKey?.toUpperCase();
    const dml = pkUpper
      ? `UPDATE OR INSERT INTO "${tblUpper}" (${quotedCols}) VALUES (${placeholders}) MATCHING ("${pkUpper}")`
      : `INSERT INTO "${tblUpper}" (${quotedCols}) VALUES (${placeholders})`;
    for (const r of parsed.rows) {
      await execSql(
        dml,
        cols.map((c) => r[c] ?? null),
      );
    }
  }

  return {
    insertedRows: parsed.rows.length,
    rowGroupsRead: parsed.rowGroupsRead,
    rowGroupsSkipped: parsed.rowGroupsSkipped,
  };
}

/** Virtual table provider wrapping a `PAR1` `Uint8Array` or factory for `db.registerVirtualTable()` (`M33 Item 2`). */
export function createParquetVirtualTableProvider(
  source: Uint8Array | (() => Uint8Array | Promise<Uint8Array>),
  readOpts: ReadParquetOptions = {},
): () => Promise<Row[]> {
  return async (): Promise<Row[]> => {
    const bytes = typeof source === 'function' ? await source() : source;
    const parsed = await readParquet(bytes, readOpts);
    return parsed.rows;
  };
}
