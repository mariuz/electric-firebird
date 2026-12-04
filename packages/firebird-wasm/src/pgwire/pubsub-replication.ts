/**
 * pgwire/pubsub-replication.ts – PostgreSQL v3 `LISTEN` / `NOTIFY` / `UNLISTEN`
 * Asynchronous Pub/Sub (`NotificationResponse` `'A'`) & `START_REPLICATION`
 * `pgoutput` Logical Replication Slot Streaming (`CopyBothResponse` `'W'`) (`M34 Item 2`).
 */

import type { FieldInfo, Row } from '../types';
import {
  PgTypeOid,
  buildPgBackendFrame,
  encodePgCommandComplete,
  encodePgDataRow,
  encodePgRowDescription,
  type PgWireDatabase,
} from './protocol';

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

function concatChunks(parts: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function cStr(s: string): Uint8Array {
  const b = utf8Enc.encode(s);
  const out = new Uint8Array(b.byteLength + 1);
  out.set(b, 0);
  return out;
}

/** Encode PostgreSQL v3 `NotificationResponse` (`'A'`: `[pid: Int32BE][channel\0][payload\0]`). */
export function encodePgNotificationResponse(
  senderPid: number,
  channel: string,
  payload: string,
): Uint8Array {
  const pidBuf = new Uint8Array(4);
  new DataView(pidBuf.buffer).setInt32(0, senderPid, false);
  return buildPgBackendFrame('A', concatChunks([pidBuf, cStr(channel), cStr(payload)]));
}

/** Encode PostgreSQL v3 `CopyBothResponse` (`'W'`) initiating logical replication streaming. */
export function encodePgCopyBothResponse(): Uint8Array {
  const payload = new Uint8Array(3); // format=0 (binary stream), numCols=0
  return buildPgBackendFrame('W', payload);
}

export function encodePgCopyDoneFrame(): Uint8Array {
  return buildPgBackendFrame('c', new Uint8Array(0));
}

export interface PgWirePubSubHub {
  subscribe(channel: string, listener: (frame: Uint8Array) => void): () => void;
  notify(channel: string, payload: string, senderPid?: number): number;
}

/** Create an in-memory multi-session `LISTEN` / `NOTIFY` pub/sub hub (`M34 Item 2`). */
export function createPgWirePubSubHub(): PgWirePubSubHub {
  const subs = new Map<string, Set<(frame: Uint8Array) => void>>();

  return {
    subscribe(channel: string, listener: (frame: Uint8Array) => void): () => void {
      const key = channel.toLowerCase();
      let set = subs.get(key);
      if (!set) {
        set = new Set();
        subs.set(key, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) subs.delete(key);
      };
    },

    notify(channel: string, payload: string, senderPid = 4201): number {
      const key = channel.toLowerCase();
      const set = subs.get(key);
      if (!set || set.size === 0) return 0;
      const frame = encodePgNotificationResponse(senderPid, key, payload);
      let delivered = 0;
      for (const fn of set) {
        fn(frame);
        delivered++;
      }
      return delivered;
    },
  };
}

export type ParsedPubSubOrReplCommand =
  | { readonly kind: 'listen'; readonly channel: string }
  | { readonly kind: 'unlisten'; readonly channel: string | '*' }
  | { readonly kind: 'notify'; readonly channel: string; readonly payload: string }
  | { readonly kind: 'identify_system' }
  | { readonly kind: 'create_replication_slot'; readonly slotName: string; readonly plugin: string }
  | { readonly kind: 'drop_replication_slot'; readonly slotName: string }
  | { readonly kind: 'start_replication'; readonly slotName: string; readonly startLsn: number };

function parsePgLsnHex(raw: string): number {
  const parts = raw.trim().split('/');
  if (parts.length === 2) {
    return parseInt(parts[1]!, 16) || 0;
  }
  return Number(raw) || 0;
}

export function formatPgLsnHex(lsn: number): string {
  const lo = Math.max(0, Math.trunc(lsn)) >>> 0;
  return `0/${lo.toString(16).toUpperCase().padStart(8, '0')}`;
}

export function parsePubSubOrReplicationSql(rawSql: string): ParsedPubSubOrReplCommand | null {
  const trimmed = rawSql.trim().replace(/;+\s*$/, '').trim();
  if (!trimmed) return null;

  const listenMatch = /^LISTEN\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))$/i.exec(trimmed);
  if (listenMatch) {
    return { kind: 'listen', channel: listenMatch[1] ?? listenMatch[2]! };
  }

  const unlistenMatch = /^UNLISTEN\s+(\*|(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*)))$/i.exec(trimmed);
  if (unlistenMatch) {
    const ch = unlistenMatch[1] === '*' ? '*' : (unlistenMatch[2] ?? unlistenMatch[3]!);
    return { kind: 'unlisten', channel: ch };
  }

  const notifyMatch =
    /^NOTIFY\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))(?:\s*,\s*'((?:[^']|'')*)')?$/i.exec(trimmed);
  if (notifyMatch) {
    return {
      kind: 'notify',
      channel: notifyMatch[1] ?? notifyMatch[2]!,
      payload: (notifyMatch[3] ?? '').replace(/''/g, "'"),
    };
  }

  const pgNotifyMatch =
    /^SELECT\s+pg_notify\s*\(\s*'((?:[^']|'')*)'\s*,\s*'((?:[^']|'')*)'\s*\)$/i.exec(trimmed);
  if (pgNotifyMatch) {
    return {
      kind: 'notify',
      channel: pgNotifyMatch[1]!.replace(/''/g, "'"),
      payload: pgNotifyMatch[2]!.replace(/''/g, "'"),
    };
  }

  if (/^IDENTIFY_SYSTEM$/i.test(trimmed)) {
    return { kind: 'identify_system' };
  }

  const createSlotMatch =
    /^CREATE_REPLICATION_SLOT\s+(?:"([^"]+)"|([A-Za-z0-9_]+))(?:\s+TEMPORARY)?\s+LOGICAL\s+([A-Za-z0-9_]+)/i.exec(
      trimmed,
    );
  if (createSlotMatch) {
    return {
      kind: 'create_replication_slot',
      slotName: createSlotMatch[1] ?? createSlotMatch[2]!,
      plugin: createSlotMatch[3]!,
    };
  }

  const dropSlotMatch = /^DROP_REPLICATION_SLOT\s+(?:"([^"]+)"|([A-Za-z0-9_]+))/i.exec(trimmed);
  if (dropSlotMatch) {
    return { kind: 'drop_replication_slot', slotName: dropSlotMatch[1] ?? dropSlotMatch[2]! };
  }

  const startReplMatch =
    /^START_REPLICATION\s+SLOT\s+(?:"([^"]+)"|([A-Za-z0-9_]+))\s+LOGICAL\s+([0-9A-Fa-f/]+)/i.exec(
      trimmed,
    );
  if (startReplMatch) {
    return {
      kind: 'start_replication',
      slotName: startReplMatch[1] ?? startReplMatch[2]!,
      startLsn: parsePgLsnHex(startReplMatch[3]!),
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// PostgreSQL `pgoutput` v1 Logical Replication Encoders & Decoders (`M34 Item 2`)
// ---------------------------------------------------------------------------

const PG_EPOCH_OFFSET_US = 946_684_800_000_000n; // 2000-01-01T00:00:00Z in Unix microseconds

function nowPgMicros(): bigint {
  return BigInt(Date.now()) * 1000n - PG_EPOCH_OFFSET_US;
}

function wrapXLogData(lsn: number, pgOutputMsg: Uint8Array): Uint8Array {
  const buf = new Uint8Array(1 + 24 + pgOutputMsg.byteLength);
  buf[0] = 'w'.charCodeAt(0);
  const dv = new DataView(buf.buffer);
  dv.setBigInt64(1, BigInt(lsn), false);
  dv.setBigInt64(9, BigInt(lsn), false);
  dv.setBigInt64(17, nowPgMicros(), false);
  buf.set(pgOutputMsg, 25);
  return buildPgBackendFrame('d', buf);
}

export function encodePgPrimaryKeepalive(endLsn: number, replyRequested = false): Uint8Array {
  const buf = new Uint8Array(1 + 17);
  buf[0] = 'k'.charCodeAt(0);
  const dv = new DataView(buf.buffer);
  dv.setBigInt64(1, BigInt(endLsn), false);
  dv.setBigInt64(9, nowPgMicros(), false);
  buf[17] = replyRequested ? 1 : 0;
  return buildPgBackendFrame('d', buf);
}

export function parseStandbyStatusUpdate(copyDataBody: Uint8Array): {
  receivedLsn: number;
  flushedLsn: number;
  appliedLsn: number;
  replyRequested: boolean;
} | null {
  if (copyDataBody.byteLength < 34 || copyDataBody[0] !== 'r'.charCodeAt(0)) return null;
  const dv = new DataView(copyDataBody.buffer, copyDataBody.byteOffset, copyDataBody.byteLength);
  return {
    receivedLsn: Number(dv.getBigInt64(1, false)),
    flushedLsn: Number(dv.getBigInt64(9, false)),
    appliedLsn: Number(dv.getBigInt64(17, false)),
    replyRequested: copyDataBody[33] !== 0,
  };
}

function encodePgOutputBegin(lsn: number, xid: number): Uint8Array {
  const b = new Uint8Array(1 + 20);
  b[0] = 'B'.charCodeAt(0);
  const dv = new DataView(b.buffer);
  dv.setBigInt64(1, BigInt(lsn), false);
  dv.setBigInt64(9, nowPgMicros(), false);
  dv.setInt32(17, xid, false);
  return b;
}

function encodePgOutputCommit(lsn: number): Uint8Array {
  const b = new Uint8Array(1 + 25);
  b[0] = 'C'.charCodeAt(0);
  const dv = new DataView(b.buffer);
  b[1] = 0; // flags
  dv.setBigInt64(2, BigInt(lsn), false);
  dv.setBigInt64(10, BigInt(lsn), false);
  dv.setBigInt64(18, nowPgMicros(), false);
  return b;
}

function encodePgOutputRelation(relId: number, tableName: string, columns: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const head = new Uint8Array(5);
  head[0] = 'R'.charCodeAt(0);
  new DataView(head.buffer).setInt32(1, relId, false);
  parts.push(head, cStr('public'), cStr(tableName.toLowerCase()));

  const mid = new Uint8Array(3);
  mid[0] = 'd'.charCodeAt(0); // replica identity default
  new DataView(mid.buffer).setInt16(1, columns.length, false);
  parts.push(mid);

  for (let i = 0; i < columns.length; i++) {
    const flag = new Uint8Array([i === 0 ? 1 : 0]);
    const tail = new Uint8Array(8);
    const dv = new DataView(tail.buffer);
    dv.setInt32(0, PgTypeOid.VARCHAR, false);
    dv.setInt32(4, -1, false);
    parts.push(flag, cStr(columns[i]!.toLowerCase()), tail);
  }
  return concatChunks(parts);
}

function encodePgOutputTuple(values: ReadonlyArray<unknown>): Uint8Array {
  const parts: Uint8Array[] = [];
  const cnt = new Uint8Array(2);
  new DataView(cnt.buffer).setInt16(0, values.length, false);
  parts.push(cnt);

  for (const v of values) {
    if (v === null || v === undefined) {
      parts.push(new Uint8Array(['n'.charCodeAt(0)]));
    } else {
      const tb = utf8Enc.encode(String(v));
      const hdr = new Uint8Array(5);
      hdr[0] = 't'.charCodeAt(0);
      new DataView(hdr.buffer).setInt32(1, tb.byteLength, false);
      parts.push(hdr, tb);
    }
  }
  return concatChunks(parts);
}

function encodePgOutputDml(
  op: 'I' | 'U' | 'D',
  relId: number,
  values: ReadonlyArray<unknown>,
): Uint8Array {
  const head = new Uint8Array(6);
  head[0] = op.charCodeAt(0);
  new DataView(head.buffer).setInt32(1, relId, false);
  head[5] = op === 'D' ? 'K'.charCodeAt(0) : 'N'.charCodeAt(0);
  return concatChunks([head, encodePgOutputTuple(values)]);
}

export interface DecodedPgOutputMessage {
  readonly kind: 'Begin' | 'Relation' | 'Insert' | 'Update' | 'Delete' | 'Commit';
  readonly lsn?: number;
  readonly xid?: number;
  readonly relId?: number;
  readonly table?: string;
  readonly columns?: string[];
  readonly values?: Array<string | null>;
}

/** Decode `XLogData` `'w'` `CopyData` payloads emitted during `START_REPLICATION` (`M34 Item 2`). */
export function decodePgOutputXLogData(copyDataBody: Uint8Array): DecodedPgOutputMessage | null {
  if (copyDataBody.byteLength < 26 || copyDataBody[0] !== 'w'.charCodeAt(0)) return null;
  const dv = new DataView(copyDataBody.buffer, copyDataBody.byteOffset, copyDataBody.byteLength);
  const walStart = Number(dv.getBigInt64(1, false));
  const msg = copyDataBody.subarray(25);
  const mDv = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  const tag = String.fromCharCode(msg[0]!);

  if (tag === 'B') {
    return {
      kind: 'Begin',
      lsn: Number(mDv.getBigInt64(1, false)),
      xid: mDv.getInt32(17, false),
    };
  }
  if (tag === 'C') {
    return { kind: 'Commit', lsn: Number(mDv.getBigInt64(2, false)) };
  }
  if (tag === 'R') {
    const relId = mDv.getInt32(1, false);
    let off = 5;
    while (off < msg.byteLength && msg[off] !== 0) off++;
    off++; // skip namespace\0
    const relStart = off;
    while (off < msg.byteLength && msg[off] !== 0) off++;
    const table = utf8Dec.decode(msg.subarray(relStart, off));
    off++; // skip relName\0
    off++; // skip replicaIdentity
    const colCnt = mDv.getInt16(off, false);
    off += 2;
    const columns: string[] = [];
    for (let i = 0; i < colCnt; i++) {
      off += 1; // key flag
      const cs = off;
      while (off < msg.byteLength && msg[off] !== 0) off++;
      columns.push(utf8Dec.decode(msg.subarray(cs, off)));
      off += 1 + 8;
    }
    return { kind: 'Relation', lsn: walStart, relId, table, columns };
  }
  if (tag === 'I' || tag === 'U' || tag === 'D') {
    const relId = mDv.getInt32(1, false);
    let off = 6; // tag(1) + relId(4) + tupleKind(1)
    const cnt = mDv.getInt16(off, false);
    off += 2;
    const values: Array<string | null> = [];
    for (let i = 0; i < cnt; i++) {
      const kind = String.fromCharCode(msg[off++]!);
      if (kind === 'n' || kind === 'u') {
        values.push(null);
      } else {
        const len = mDv.getInt32(off, false);
        off += 4;
        values.push(utf8Dec.decode(msg.subarray(off, off + len)));
        off += len;
      }
    }
    return {
      kind: tag === 'I' ? 'Insert' : tag === 'U' ? 'Update' : 'Delete',
      lsn: walStart,
      relId,
      values,
    };
  }
  return null;
}

export function buildIdentifySystemFrames(dbName: string): Uint8Array[] {
  const fields: FieldInfo[] = [
    { name: 'systemid', typeName: 'VARYING' },
    { name: 'timeline', typeName: 'INTEGER' },
    { name: 'xlogpos', typeName: 'VARYING' },
    { name: 'dbname', typeName: 'VARYING' },
  ];
  return [
    encodePgRowDescription(fields),
    encodePgDataRow(['7300000000000000001', 1, '0/00000010', dbName]),
    encodePgCommandComplete('SELECT 1'),
  ];
}

export function buildCreateReplicationSlotFrames(slotName: string, plugin: string): Uint8Array[] {
  const fields: FieldInfo[] = [
    { name: 'slot_name', typeName: 'VARYING' },
    { name: 'consistent_point', typeName: 'VARYING' },
    { name: 'snapshot_name', typeName: 'VARYING' },
    { name: 'output_plugin', typeName: 'VARYING' },
  ];
  return [
    encodePgRowDescription(fields),
    encodePgDataRow([slotName, '0/00000001', null, plugin]),
    encodePgCommandComplete('CREATE_REPLICATION_SLOT'),
  ];
}

/**
 * Stream committed database changes (`FB_REPL_JOURNAL$` or `ELECTRIC_WASM_CHANGES$` or user tables)
 * as `pgoutput` v1 binary frames inside `CopyBothResponse` (`M34 Item 2`).
 */
export async function buildStartReplicationBatch(
  db: PgWireDatabase,
  startLsn: number,
): Promise<{ frames: Uint8Array[]; headLsn: number }> {
  const frames: Uint8Array[] = [encodePgCopyBothResponse()];
  let headLsn = startLsn;

  // Check `FB_REPL_JOURNAL$` first, then `ELECTRIC_WASM_CHANGES$`
  const jChk = await db.query<Record<string, unknown>>(
    `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = 'FB_REPL_JOURNAL$'`,
  );
  const hasReplJournal = Number((jChk.rows[0]?.['CNT'] ?? jChk.rows[0]?.['cnt']) ?? 0) > 0;

  if (hasReplJournal) {
    const res = await db.query<Row>(
      `SELECT "LSN", "TX_ID", TRIM("OP") AS OP_NAME, TRIM("TABLE_NAME") AS TNAME, "BEFORE_JSON", "AFTER_JSON"
         FROM "FB_REPL_JOURNAL$"
        WHERE "LSN" > ? AND TRIM("OP") IN ('INSERT', 'UPDATE', 'DELETE')
        ORDER BY "LSN" ASC`,
      [startLsn],
    );
    const emittedRels = new Map<string, { relId: number; cols: string[] }>();
    let relSeq = 16384;

    for (const r of res.rows) {
      const lsn = Number(r['LSN'] ?? r['lsn'] ?? 0);
      const txid = Number(r['TX_ID'] ?? r['tx_id'] ?? lsn);
      const opName = String(r['OP_NAME'] ?? r['op_name'] ?? 'INSERT').toUpperCase();
      const tbl = String(r['TNAME'] ?? r['tname'] ?? 'UNKNOWN');
      const rowJson = opName === 'DELETE' ? (r['BEFORE_JSON'] ?? r['before_json']) : (r['AFTER_JSON'] ?? r['after_json']);
      const rowObj = typeof rowJson === 'string' && rowJson ? (JSON.parse(rowJson) as Record<string, unknown>) : {};
      const cols = Object.keys(rowObj);
      if (cols.length === 0) continue;

      frames.push(wrapXLogData(lsn, encodePgOutputBegin(lsn, txid)));
      let relInfo = emittedRels.get(tbl);
      if (!relInfo) {
        relInfo = { relId: ++relSeq, cols };
        emittedRels.set(tbl, relInfo);
        frames.push(wrapXLogData(lsn, encodePgOutputRelation(relInfo.relId, tbl, cols)));
      }
      const dmlCode: 'I' | 'U' | 'D' = opName === 'DELETE' ? 'D' : opName === 'UPDATE' ? 'U' : 'I';
      frames.push(
        wrapXLogData(
          lsn,
          encodePgOutputDml(
            dmlCode,
            relInfo.relId,
            relInfo.cols.map((c) => rowObj[c] ?? null),
          ),
        ),
      );
      frames.push(wrapXLogData(lsn, encodePgOutputCommit(lsn)));
      if (lsn > headLsn) headLsn = lsn;
    }
    frames.push(encodePgPrimaryKeepalive(headLsn, false));
    return { frames, headLsn };
  }

  // Fallback: check `ELECTRIC_WASM_CHANGES$`
  const eChk = await db.query<Record<string, unknown>>(
    `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = 'ELECTRIC_WASM_CHANGES$'`,
  );
  if (Number((eChk.rows[0]?.['CNT'] ?? eChk.rows[0]?.['cnt']) ?? 0) > 0) {
    const res = await db.query<Row>(
      `SELECT "SEQ", "TX_ID", TRIM("OP") AS OP_CODE, TRIM("TABLE_NAME") AS TNAME, "OLD_JSON", "NEW_JSON"
         FROM "ELECTRIC_WASM_CHANGES$"
        WHERE "SEQ" > ?
        ORDER BY "SEQ" ASC`,
      [startLsn],
    );
    const emittedRels = new Map<string, { relId: number; cols: string[] }>();
    let relSeq = 16384;

    for (const r of res.rows) {
      const lsn = Number(r['SEQ'] ?? r['seq'] ?? 0);
      const txid = Number(r['TX_ID'] ?? r['tx_id'] ?? lsn);
      const opCode = String(r['OP_CODE'] ?? r['op_code'] ?? 'I').toUpperCase();
      const tbl = String(r['TNAME'] ?? r['tname'] ?? 'UNKNOWN');
      const rawJson = opCode === 'D' ? (r['OLD_JSON'] ?? r['old_json']) : (r['NEW_JSON'] ?? r['new_json']);
      const rowObj = typeof rawJson === 'string' && rawJson ? (JSON.parse(rawJson) as Record<string, unknown>) : {};
      const cols = Object.keys(rowObj);
      if (cols.length === 0) continue;

      frames.push(wrapXLogData(lsn, encodePgOutputBegin(lsn, txid)));
      let relInfo = emittedRels.get(tbl);
      if (!relInfo) {
        relInfo = { relId: ++relSeq, cols };
        emittedRels.set(tbl, relInfo);
        frames.push(wrapXLogData(lsn, encodePgOutputRelation(relInfo.relId, tbl, cols)));
      }
      const dml: 'I' | 'U' | 'D' = opCode === 'D' ? 'D' : opCode === 'U' ? 'U' : 'I';
      frames.push(
        wrapXLogData(
          lsn,
          encodePgOutputDml(
            dml,
            relInfo.relId,
            relInfo.cols.map((c) => rowObj[c] ?? null),
          ),
        ),
      );
      frames.push(wrapXLogData(lsn, encodePgOutputCommit(lsn)));
      if (lsn > headLsn) headLsn = lsn;
    }
  }

  frames.push(encodePgPrimaryKeepalive(headLsn, false));
  return { frames, headLsn };
}
