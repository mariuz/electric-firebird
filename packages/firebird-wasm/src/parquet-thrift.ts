/**
 * parquet-thrift.ts – Minimal Thrift Compact Protocol (`TCompactProtocol`),
 * Page Header, Compression & Statistics Helpers for Apache Parquet (`PAR1`) (`M33 Item 2`).
 */

import type { ParquetColumnSchema, ParquetLogicalType } from './parquet';

export const PType = { BOOLEAN: 0, INT32: 1, INT64: 2, DOUBLE: 5, BYTE_ARRAY: 6 } as const;
export const PEncoding = { PLAIN: 0, RLE_DICTIONARY: 8 } as const;
export const PCodec = { UNCOMPRESSED: 0, GZIP: 2 } as const;
export const PPageType = { DATA_PAGE: 0, DICTIONARY_PAGE: 2 } as const;

export const TCompact = {
  STOP: 0,
  TRUE: 1,
  FALSE: 2,
  I32: 5,
  I64: 6,
  BINARY: 8,
  LIST: 9,
  STRUCT: 12,
} as const;

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

export class ThriftCompactWriter {
  private readonly bytes: number[] = [];
  private readonly fieldStack: number[] = [];
  private lastFieldId = 0;

  writeVarint32(n: number): void {
    let u = n >>> 0;
    while (u >= 0x80) {
      this.bytes.push((u & 0x7f) | 0x80);
      u >>>= 7;
    }
    this.bytes.push(u);
  }

  writeZigZag32(n: number): void {
    this.writeVarint32(((n << 1) ^ (n >> 31)) >>> 0);
  }

  writeZigZag64(n: bigint): void {
    let z = (n << 1n) ^ (n >> 63n);
    if (z < 0n) z = BigInt.asUintN(64, z);
    while (z >= 0x80n) {
      this.bytes.push(Number(z & 0x7fn) | 0x80);
      z >>= 7n;
    }
    this.bytes.push(Number(z));
  }

  private writeFieldHeader(fieldId: number, compactType: number): void {
    const delta = fieldId - this.lastFieldId;
    if (delta > 0 && delta <= 15) {
      this.bytes.push((delta << 4) | compactType);
    } else {
      this.bytes.push(compactType);
      this.writeZigZag32(fieldId);
    }
    this.lastFieldId = fieldId;
  }

  beginStructField(fieldId: number): void {
    this.writeFieldHeader(fieldId, TCompact.STRUCT);
    this.fieldStack.push(this.lastFieldId);
    this.lastFieldId = 0;
  }

  endStruct(): void {
    this.bytes.push(TCompact.STOP);
    this.lastFieldId = this.fieldStack.pop() ?? 0;
  }

  writeI32Field(fieldId: number, val: number): void {
    this.writeFieldHeader(fieldId, TCompact.I32);
    this.writeZigZag32(val);
  }

  writeI64Field(fieldId: number, val: number | bigint): void {
    this.writeFieldHeader(fieldId, TCompact.I64);
    this.writeZigZag64(typeof val === 'bigint' ? val : BigInt(Math.trunc(val)));
  }

  writeBinaryField(fieldId: number, data: Uint8Array): void {
    this.writeFieldHeader(fieldId, TCompact.BINARY);
    this.writeVarint32(data.byteLength);
    for (let i = 0; i < data.byteLength; i++) this.bytes.push(data[i]!);
  }

  writeStringField(fieldId: number, str: string): void {
    this.writeBinaryField(fieldId, utf8Enc.encode(str));
  }

  beginListField(fieldId: number, elemType: number, length: number): void {
    this.writeFieldHeader(fieldId, TCompact.LIST);
    if (length < 15) {
      this.bytes.push((length << 4) | elemType);
    } else {
      this.bytes.push(0xf0 | elemType);
      this.writeVarint32(length);
    }
  }

  beginListItemStruct(): void {
    this.fieldStack.push(this.lastFieldId);
    this.lastFieldId = 0;
  }

  toUint8Array(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

export class ThriftCompactReader {
  offset = 0;
  private readonly fieldStack: number[] = [];
  private lastFieldId = 0;

  constructor(private readonly buf: Uint8Array) {}

  readVarint32(): number {
    let result = 0;
    let shift = 0;
    while (this.offset < this.buf.byteLength) {
      const b = this.buf[this.offset++]!;
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return result >>> 0;
  }

  readZigZag32(): number {
    const u = this.readVarint32();
    return (u >>> 1) ^ -(u & 1);
  }

  readZigZag64(): bigint {
    let u = 0n;
    let shift = 0n;
    while (this.offset < this.buf.byteLength) {
      const b = BigInt(this.buf[this.offset++]!);
      u |= (b & 0x7fn) << shift;
      if ((b & 0x80n) === 0n) break;
      shift += 7n;
    }
    return (u >> 1n) ^ -(u & 1n);
  }

  readFieldHeader(): { fieldId: number; type: number } | null {
    const byte = this.buf[this.offset++]!;
    if (byte === TCompact.STOP) {
      this.lastFieldId = this.fieldStack.pop() ?? 0;
      return null;
    }
    const delta = (byte & 0xf0) >>> 4;
    const type = byte & 0x0f;
    const fieldId = delta === 0 ? this.readZigZag32() : this.lastFieldId + delta;
    this.lastFieldId = fieldId;
    return { fieldId, type };
  }

  enterStruct(): void {
    this.fieldStack.push(this.lastFieldId);
    this.lastFieldId = 0;
  }

  readBinary(): Uint8Array {
    const len = this.readVarint32();
    const slice = this.buf.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  readString(): string {
    return utf8Dec.decode(this.readBinary());
  }

  readListHeader(): { elemType: number; length: number } {
    const b = this.buf[this.offset++]!;
    const sizeNib = (b & 0xf0) >>> 4;
    const elemType = b & 0x0f;
    const length = sizeNib === 15 ? this.readVarint32() : sizeNib;
    return { elemType, length };
  }

  skipValue(type: number): void {
    switch (type) {
      case TCompact.TRUE:
      case TCompact.FALSE:
        break;
      case TCompact.I32:
        this.readZigZag32();
        break;
      case TCompact.I64:
        this.readZigZag64();
        break;
      case TCompact.BINARY:
        this.readBinary();
        break;
      case TCompact.LIST: {
        const { elemType, length } = this.readListHeader();
        for (let i = 0; i < length; i++) this.skipValue(elemType);
        break;
      }
      case TCompact.STRUCT: {
        this.enterStruct();
        for (let f = this.readFieldHeader(); f !== null; f = this.readFieldHeader()) {
          this.skipValue(f.type);
        }
        break;
      }
      default:
        throw new Error(`Unsupported Thrift compact type ${type} while skipping`);
    }
  }
}

export async function parquetGzipCompress(raw: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('gzip');
  const outPromise = new Response(cs.readable).arrayBuffer();
  const writer = cs.writable.getWriter();
  void writer.write(new Uint8Array(raw)).catch(() => {});
  await writer.close();
  return new Uint8Array(await outPromise);
}

export async function parquetGzipDecompress(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip');
  const outPromise = new Response(ds.readable).arrayBuffer();
  const writer = ds.writable.getWriter();
  void writer.write(new Uint8Array(compressed)).catch(() => {});
  await writer.close();
  return new Uint8Array(await outPromise);
}

export function encodeParquetStatScalar(type: ParquetLogicalType, val: unknown): Uint8Array {
  if (type === 'INT32') {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, Number(val), true);
    return b;
  }
  if (type === 'INT64') {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, BigInt(Math.trunc(Number(val))), true);
    return b;
  }
  if (type === 'DOUBLE') {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, Number(val), true);
    return b;
  }
  if (type === 'BOOLEAN') {
    return new Uint8Array([val ? 1 : 0]);
  }
  return utf8Enc.encode(String(val));
}

export function decodeParquetStatScalar(
  type: ParquetLogicalType,
  bytes: Uint8Array,
): number | string | boolean {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 'INT32') return dv.getInt32(0, true);
  if (type === 'INT64') return Number(dv.getBigInt64(0, true));
  if (type === 'DOUBLE') return dv.getFloat64(0, true);
  if (type === 'BOOLEAN') return bytes[0] !== 0;
  return utf8Dec.decode(bytes);
}

export function encodeParquetPageHeader(
  pageType: number,
  uncompressedSize: number,
  compressedSize: number,
  numValues: number,
  encoding: number,
): Uint8Array {
  const w = new ThriftCompactWriter();
  w.writeI32Field(1, pageType);
  w.writeI32Field(2, uncompressedSize);
  w.writeI32Field(3, compressedSize);
  if (pageType === PPageType.DATA_PAGE) {
    w.beginStructField(5);
    w.writeI32Field(1, numValues);
    w.writeI32Field(2, encoding);
    w.writeI32Field(3, PEncoding.PLAIN);
    w.writeI32Field(4, PEncoding.PLAIN);
    w.endStruct();
  } else if (pageType === PPageType.DICTIONARY_PAGE) {
    w.beginStructField(7);
    w.writeI32Field(1, numValues);
    w.writeI32Field(2, PEncoding.PLAIN);
    w.endStruct();
  }
  w.endStruct();
  return w.toUint8Array();
}

export function decodeParquetPageHeader(
  buf: Uint8Array,
  startOffset: number,
): {
  pageType: number;
  uncompressedSize: number;
  compressedSize: number;
  numValues: number;
  encoding: number;
  nextOffset: number;
} {
  const r = new ThriftCompactReader(buf.subarray(startOffset));
  let pageType = 0;
  let uncompressedSize = 0;
  let compressedSize = 0;
  let numValues = 0;
  let encoding = 0;

  for (let f = r.readFieldHeader(); f !== null; f = r.readFieldHeader()) {
    if (f.fieldId === 1) pageType = r.readZigZag32();
    else if (f.fieldId === 2) uncompressedSize = r.readZigZag32();
    else if (f.fieldId === 3) compressedSize = r.readZigZag32();
    else if ((f.fieldId === 5 || f.fieldId === 7) && f.type === TCompact.STRUCT) {
      r.enterStruct();
      for (let sub = r.readFieldHeader(); sub !== null; sub = r.readFieldHeader()) {
        if (sub.fieldId === 1) numValues = r.readZigZag32();
        else if (sub.fieldId === 2) encoding = r.readZigZag32();
        else r.skipValue(sub.type);
      }
    } else {
      r.skipValue(f.type);
    }
  }
  return {
    pageType,
    uncompressedSize,
    compressedSize,
    numValues,
    encoding,
    nextOffset: startOffset + r.offset,
  };
}

export interface ParquetChunkMeta {
  readonly colSchema: ParquetColumnSchema;
  readonly physType: number;
  readonly encoding: number;
  readonly dataPageOffset: number;
  readonly dictPageOffset: number | null;
  readonly totalUncompressed: number;
  readonly totalCompressed: number;
  readonly numValues: number;
  readonly nullCount: number;
  readonly minBytes: Uint8Array | null;
  readonly maxBytes: Uint8Array | null;
}

export function serializeParquetFileMetaData(
  schema: readonly ParquetColumnSchema[],
  totalRows: number,
  codec: number,
  rowGroups: ReadonlyArray<{
    numRows: number;
    totalByteSize: number;
    chunks: readonly ParquetChunkMeta[];
  }>,
): Uint8Array {
  const w = new ThriftCompactWriter();
  w.writeI32Field(1, 2);
  w.beginListField(2, TCompact.STRUCT, 1 + schema.length);
  w.beginListItemStruct();
  w.writeStringField(4, 'schema');
  w.writeI32Field(5, schema.length);
  w.endStruct();

  for (const col of schema) {
    const pType =
      col.type === 'BOOLEAN'
        ? PType.BOOLEAN
        : col.type === 'INT32'
          ? PType.INT32
          : col.type === 'INT64'
            ? PType.INT64
            : col.type === 'DOUBLE'
              ? PType.DOUBLE
              : PType.BYTE_ARRAY;
    w.beginListItemStruct();
    w.writeI32Field(1, pType);
    w.writeI32Field(3, col.nullable === false ? 0 : 1);
    w.writeStringField(4, col.name);
    if (col.type === 'UTF8') w.writeI32Field(6, 0);
    w.endStruct();
  }

  w.writeI64Field(3, totalRows);
  w.beginListField(4, TCompact.STRUCT, rowGroups.length);
  for (const rg of rowGroups) {
    w.beginListItemStruct();
    w.beginListField(1, TCompact.STRUCT, rg.chunks.length);
    for (const ch of rg.chunks) {
      w.beginListItemStruct();
      w.writeI64Field(2, ch.dictPageOffset ?? ch.dataPageOffset);
      w.beginStructField(3);
      w.writeI32Field(1, ch.physType);
      w.beginListField(2, TCompact.I32, 1);
      w.writeZigZag32(ch.encoding);
      w.writeI32Field(4, codec);
      w.writeI64Field(5, ch.numValues);
      w.writeI64Field(6, ch.totalUncompressed);
      w.writeI64Field(7, ch.totalCompressed);
      w.writeI64Field(9, ch.dataPageOffset);
      if (ch.dictPageOffset !== null) w.writeI64Field(11, ch.dictPageOffset);
      w.beginStructField(12);
      w.writeI64Field(3, ch.nullCount);
      if (ch.maxBytes) w.writeBinaryField(5, ch.maxBytes);
      if (ch.minBytes) w.writeBinaryField(6, ch.minBytes);
      w.endStruct();
      w.endStruct();
      w.endStruct();
    }
    w.writeI64Field(2, rg.totalByteSize);
    w.writeI64Field(3, rg.numRows);
    w.endStruct();
  }
  w.writeStringField(6, 'electric-firebird parquet v1');
  w.endStruct();
  return w.toUint8Array();
}
