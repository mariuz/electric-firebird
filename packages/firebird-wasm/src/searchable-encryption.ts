/**
 * searchable-encryption.ts – Searchable Blind-Index (`HMAC-SHA256`) & Trigram
 * Bloom-Filter Trapdoor Encryption over AES-256-GCM E2EE Columns (`createSearchableEncryption`,
 * `FB_BLIND_INDEX$`, `wrapDekWithKek` / `unwrapDekWithKek`) (`M34 Item 4`).
 *
 * 100% Browser & WinterCG safe (WebCrypto `crypto.subtle`).
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_BLIND_INDEX_TABLE = 'FB_BLIND_INDEX$';
export const SE_CIPHERTEXT_PREFIX = 'enc:se:v1:';

export interface SearchableEncryptionDatabase {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface WrappedDekEnvelope {
  readonly version: 1;
  readonly kekId: string;
  readonly ivBase64: string;
  readonly wrappedDekBase64: string;
}

export interface EncryptedColumnSpec {
  /** Normalize case/whitespace before computing blind index & Bloom trapdoors. @default true */
  readonly caseInsensitive?: boolean;
  /** Hex characters of `HMAC-SHA256` kept for exact blind index (`4..64`, shorter = k-anonymity buckets). @default 32 */
  readonly blindIndexHexLength?: number;
  /** Enable 256-bit trigram Bloom-filter trapdoor for encrypted substring search. @default true */
  readonly enableSubstringBloom?: boolean;
}

export interface CreateSearchableEncryptionOptions {
  readonly table: string;
  readonly primaryKey?: string;
  readonly keyId?: string;
  /** Raw 32-byte Data Encryption Key (`Uint8Array`), passphrase `string`, or wrapped `{ kek, envelope }`. */
  readonly keyMaterial:
    | string
    | Uint8Array
    | { readonly kek: string | Uint8Array; readonly envelope: WrappedDekEnvelope };
  readonly columns: Readonly<Record<string, EncryptedColumnSpec>>;
  readonly blindIndexTable?: string;
}

export interface SearchableEncryptionHandle<T extends Row = Row> {
  readonly table: string;
  readonly keyId: string;
  encryptValue(column: string, plaintext: string): Promise<string>;
  decryptValue(ciphertext: string): Promise<string>;
  encryptRow<R extends Row>(row: R): Promise<R>;
  decryptRow<R extends Row>(row: R): Promise<R>;
  /** Encrypt protected columns, upsert row into `table`, and update `FB_BLIND_INDEX$` trapdoors. */
  upsertEncrypted(row: T): Promise<void>;
  /** Query `FB_BLIND_INDEX$` by keyed `HMAC-SHA256` blind index, decrypt & verify exact match. */
  searchExact(column: string, queryValue: string): Promise<T[]>;
  /** Probe 256-bit trigram Bloom trapdoors in `FB_BLIND_INDEX$`, decrypt candidates & verify substring match. */
  searchSubstring(column: string, substring: string): Promise<T[]>;
}

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

async function derive256BitBytes(secret: string | Uint8Array, domain: string): Promise<Uint8Array> {
  const raw = typeof secret === 'string' ? utf8Enc.encode(secret) : secret;
  if (raw.byteLength === 32 && domain === 'raw') return new Uint8Array(raw);
  const combined = new Uint8Array(utf8Enc.encode(`${domain}:`).byteLength + raw.byteLength);
  const prefix = utf8Enc.encode(`${domain}:`);
  combined.set(prefix, 0);
  combined.set(raw, prefix.byteLength);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', combined);
  return new Uint8Array(digest);
}

/** Generate a random 256-bit Data Encryption Key (`DEK`) (`M34 Item 4`). */
export function generateDataEncryptionKey(): Uint8Array {
  const dek = new Uint8Array(32);
  globalThis.crypto.getRandomValues(dek);
  return dek;
}

/** Envelope KMS: wrap a 256-bit `DEK` under a Master Key Encryption Key (`KEK`) via AES-256-GCM (`M34 Item 4`). */
export async function wrapDekWithKek(
  dek: Uint8Array,
  kek: string | Uint8Array,
  kekId = 'kek_v1',
): Promise<WrappedDekEnvelope> {
  const kekBytes = await derive256BitBytes(kek, 'kek-wrap');
  const cryptoKek = await globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(kekBytes),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ct = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8Enc.encode(kekId) },
    cryptoKek,
    new Uint8Array(dek),
  );
  return {
    version: 1,
    kekId,
    ivBase64: toBase64(iv),
    wrappedDekBase64: toBase64(new Uint8Array(ct)),
  };
}

/** Envelope KMS: unwrap a `WrappedDekEnvelope` using `KEK` (`M34 Item 4`). */
export async function unwrapDekWithKek(
  envelope: WrappedDekEnvelope,
  kek: string | Uint8Array,
): Promise<Uint8Array> {
  const kekBytes = await derive256BitBytes(kek, 'kek-wrap');
  const cryptoKek = await globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(kekBytes),
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const pt = await globalThis.crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: new Uint8Array(fromBase64(envelope.ivBase64)),
      additionalData: utf8Enc.encode(envelope.kekId),
    },
    cryptoKek,
    new Uint8Array(fromBase64(envelope.wrappedDekBase64)),
  );
  return new Uint8Array(pt);
}

function extractNormalizedTrigrams(text: string): string[] {
  if (text.length < 3) return text.length > 0 ? [text] : [];
  const out = new Set<string>();
  for (let i = 0; i <= text.length - 3; i++) {
    out.add(text.slice(i, i + 3));
  }
  return [...out];
}

function bloomContainsAll(docBloom: Uint8Array, queryBloom: Uint8Array): boolean {
  for (let i = 0; i < 32; i++) {
    if ((docBloom[i]! & queryBloom[i]!) !== queryBloom[i]!) return false;
  }
  return true;
}

function seCol(row: Record<string, unknown>, col: string): unknown {
  const u = col.toUpperCase();
  if (u in row) return row[u];
  const l = col.toLowerCase();
  if (l in row) return row[l];
  for (const k of Object.keys(row)) {
    if (k.toUpperCase() === u) return row[k];
  }
  return undefined;
}

async function execSeSql(
  db: SearchableEncryptionDatabase,
  sql: string,
  params: QueryParams = [],
): Promise<void> {
  if (typeof db.execute === 'function') await db.execute(sql, params);
  else if (typeof db.exec === 'function') await db.exec(sql, params);
  else await db.query(sql, params);
}

/**
 * Create a searchable encryption manager combining AES-256-GCM column encryption with
 * keyed `HMAC-SHA256` blind indexes & 256-bit trigram Bloom trapdoors (`M34 Item 4`).
 */
export async function createSearchableEncryption<T extends Row = Row>(
  db: SearchableEncryptionDatabase,
  options: CreateSearchableEncryptionOptions,
): Promise<SearchableEncryptionHandle<T>> {
  const tableUpper = options.table.trim().toUpperCase();
  const pkUpper = (options.primaryKey ?? 'ID').trim().toUpperCase();
  const keyId = options.keyId ?? 'k1';
  const blindTbl = (options.blindIndexTable ?? DEFAULT_BLIND_INDEX_TABLE).trim().toUpperCase();

  const masterBytes =
    typeof options.keyMaterial === 'object' && !(options.keyMaterial instanceof Uint8Array)
      ? await unwrapDekWithKek(options.keyMaterial.envelope, options.keyMaterial.kek)
      : await derive256BitBytes(options.keyMaterial, 'se-master');

  // Domain-separated subkeys for AES-256-GCM encryption vs HMAC-SHA256 blind indexing
  const aesKeyBytes = await derive256BitBytes(masterBytes, `aes:${tableUpper}`);
  const hmacKeyBytes = await derive256BitBytes(masterBytes, `hmac:${tableUpper}`);

  const aesKey = await globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(aesKeyBytes),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const hmacKey = await globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(hmacKeyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  const colSpecs = new Map<string, Required<EncryptedColumnSpec>>();
  for (const [cName, spec] of Object.entries(options.columns)) {
    colSpecs.set(cName.toUpperCase(), {
      caseInsensitive: spec.caseInsensitive !== false,
      blindIndexHexLength: Math.min(64, Math.max(4, spec.blindIndexHexLength ?? 32)),
      enableSubstringBloom: spec.enableSubstringBloom !== false,
    });
  }

  const normalizeText = (colUpper: string, text: string): string => {
    const spec = colSpecs.get(colUpper);
    const trimmed = text.trim();
    return spec?.caseInsensitive !== false ? trimmed.toLowerCase() : trimmed;
  };

  const computeBlindToken = async (colUpper: string, text: string): Promise<string> => {
    const spec = colSpecs.get(colUpper);
    const norm = normalizeText(colUpper, text);
    const sig = await globalThis.crypto.subtle.sign(
      'HMAC',
      hmacKey,
      utf8Enc.encode(`exact:${colUpper}:${norm}`),
    );
    return toHex(new Uint8Array(sig)).slice(0, spec?.blindIndexHexLength ?? 32);
  };

  const computeTrigramBloom = async (colUpper: string, text: string): Promise<Uint8Array> => {
    const bloom = new Uint8Array(32); // 256 bits
    const norm = normalizeText(colUpper, text);
    const trigrams = extractNormalizedTrigrams(norm);
    for (const tg of trigrams) {
      const sig = new Uint8Array(
        await globalThis.crypto.subtle.sign('HMAC', hmacKey, utf8Enc.encode(`trgm:${colUpper}:${tg}`)),
      );
      // 3 independent bit positions (k=3 hash probes in 0..255)
      for (let k = 0; k < 3; k++) {
        const bitPos = sig[k]! & 0xff;
        bloom[bitPos >>> 3]! |= 1 << (bitPos & 7);
      }
    }
    return bloom;
  };

  const ensureBlindTable = async (): Promise<void> => {
    const chk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [blindTbl],
    );
    if (Number(seCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execSeSql(
        db,
        `CREATE TABLE "${blindTbl}" (
          "TABLE_NAME" VARCHAR(64) NOT NULL,
          "COLUMN_NAME" VARCHAR(64) NOT NULL,
          "DOC_KEY" VARCHAR(128) NOT NULL,
          "BLIND_TOKEN" VARCHAR(64) NOT NULL,
          "BLOOM_HEX" VARCHAR(64),
          PRIMARY KEY ("TABLE_NAME", "COLUMN_NAME", "DOC_KEY")
        )`,
      );
    }
  };

  const encryptValue = async (_column: string, plaintext: string): Promise<string> => {
    if (plaintext.startsWith(SE_CIPHERTEXT_PREFIX)) return plaintext;
    const iv = new Uint8Array(12);
    globalThis.crypto.getRandomValues(iv);
    const ct = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: utf8Enc.encode(`${tableUpper}:${keyId}`) },
      aesKey,
      utf8Enc.encode(plaintext),
    );
    return `${SE_CIPHERTEXT_PREFIX}${keyId}:${toBase64(iv)}:${toBase64(new Uint8Array(ct))}`;
  };

  const decryptValue = async (ciphertext: string): Promise<string> => {
    if (!ciphertext.startsWith(SE_CIPHERTEXT_PREFIX)) return ciphertext;
    const rest = ciphertext.slice(SE_CIPHERTEXT_PREFIX.length);
    const parts = rest.split(':');
    if (parts.length < 3) throw new Error('Malformed searchable encryption envelope');
    const kid = parts[0]!;
    const iv = fromBase64(parts[1]!);
    const ct = fromBase64(parts.slice(2).join(':'));
    const pt = await globalThis.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: new Uint8Array(iv),
        additionalData: utf8Enc.encode(`${tableUpper}:${kid}`),
      },
      aesKey,
      new Uint8Array(ct),
    );
    return utf8Dec.decode(pt);
  };

  const encryptRow = async <R extends Row>(row: R): Promise<R> => {
    const out: Record<string, unknown> = { ...row };
    for (const k of Object.keys(out)) {
      const ku = k.toUpperCase();
      if (colSpecs.has(ku) && typeof out[k] === 'string') {
        out[k] = await encryptValue(ku, out[k] as string);
      }
    }
    return out as R;
  };

  const decryptRow = async <R extends Row>(row: R): Promise<R> => {
    const out: Record<string, unknown> = { ...row };
    for (const k of Object.keys(out)) {
      const val = out[k];
      if (typeof val === 'string' && val.startsWith(SE_CIPHERTEXT_PREFIX)) {
        out[k] = await decryptValue(val);
      }
    }
    return out as R;
  };

  return {
    table: tableUpper,
    keyId,
    encryptValue,
    decryptValue,
    encryptRow,
    decryptRow,

    async upsertEncrypted(row: T): Promise<void> {
      await ensureBlindTable();
      const docKeyVal = seCol(row, pkUpper);
      if (docKeyVal === undefined || docKeyVal === null) {
        throw new Error(`Missing primary key "${pkUpper}" on row in upsertEncrypted().`);
      }
      const docKey = String(docKeyVal);

      // Update blind index & Bloom trapdoors from plaintext BEFORE encrypting row
      for (const [colUpper, spec] of colSpecs.entries()) {
        const rawPlain = seCol(row, colUpper);
        if (typeof rawPlain === 'string' && !rawPlain.startsWith(SE_CIPHERTEXT_PREFIX)) {
          const token = await computeBlindToken(colUpper, rawPlain);
          const bloomHex = spec.enableSubstringBloom
            ? toHex(await computeTrigramBloom(colUpper, rawPlain))
            : null;
          await execSeSql(
            db,
            `UPDATE OR INSERT INTO "${blindTbl}" (
              "TABLE_NAME", "COLUMN_NAME", "DOC_KEY", "BLIND_TOKEN", "BLOOM_HEX"
            ) VALUES (?, ?, ?, ?, ?) MATCHING ("TABLE_NAME", "COLUMN_NAME", "DOC_KEY")`,
            [tableUpper, colUpper, docKey, token, bloomHex],
          );
        }
      }

      const encrypted = await encryptRow(row);
      const cols = Object.keys(encrypted);
      const qCols = cols.map((c) => `"${c.toUpperCase()}"`).join(', ');
      const ph = cols.map(() => '?').join(', ');
      await execSeSql(
        db,
        `UPDATE OR INSERT INTO "${tableUpper}" (${qCols}) VALUES (${ph}) MATCHING ("${pkUpper}")`,
        cols.map((c) => encrypted[c]),
      );
    },

    async searchExact(column: string, queryValue: string): Promise<T[]> {
      await ensureBlindTable();
      const colUpper = column.trim().toUpperCase();
      const token = await computeBlindToken(colUpper, queryValue);
      const idxRes = await db.query<Record<string, unknown>>(
        `SELECT "DOC_KEY" FROM "${blindTbl}"
          WHERE "TABLE_NAME" = ? AND "COLUMN_NAME" = ? AND "BLIND_TOKEN" = ?`,
        [tableUpper, colUpper, token],
      );
      if (idxRes.rows.length === 0) return [];

      const keys = idxRes.rows.map((r) => String(seCol(r, 'DOC_KEY') ?? ''));
      const ph = keys.map(() => '?').join(', ');
      const rowRes = await db.query<T>(
        `SELECT * FROM "${tableUpper}" WHERE CAST("${pkUpper}" AS VARCHAR(128)) IN (${ph})`,
        keys,
      );

      const expectedNorm = normalizeText(colUpper, queryValue);
      const verified: T[] = [];
      for (const encRow of rowRes.rows) {
        const dec = await decryptRow(encRow);
        const actual = seCol(dec, colUpper);
        if (typeof actual === 'string' && normalizeText(colUpper, actual) === expectedNorm) {
          verified.push(dec);
        }
      }
      return verified;
    },

    async searchSubstring(column: string, substring: string): Promise<T[]> {
      await ensureBlindTable();
      const colUpper = column.trim().toUpperCase();
      const queryBloom = await computeTrigramBloom(colUpper, substring);
      const idxRes = await db.query<Record<string, unknown>>(
        `SELECT "DOC_KEY", "BLOOM_HEX" FROM "${blindTbl}"
          WHERE "TABLE_NAME" = ? AND "COLUMN_NAME" = ? AND "BLOOM_HEX" IS NOT NULL`,
        [tableUpper, colUpper],
      );

      const candidateKeys: string[] = [];
      for (const r of idxRes.rows) {
        const hex = String(seCol(r, 'BLOOM_HEX') ?? '');
        if (hex.length !== 64) continue;
        const docBloom = new Uint8Array(32);
        for (let i = 0; i < 32; i++) docBloom[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        if (bloomContainsAll(docBloom, queryBloom)) {
          candidateKeys.push(String(seCol(r, 'DOC_KEY') ?? ''));
        }
      }
      if (candidateKeys.length === 0) return [];

      const ph = candidateKeys.map(() => '?').join(', ');
      const rowRes = await db.query<T>(
        `SELECT * FROM "${tableUpper}" WHERE CAST("${pkUpper}" AS VARCHAR(128)) IN (${ph})`,
        candidateKeys,
      );

      const needle = normalizeText(colUpper, substring);
      const verified: T[] = [];
      for (const encRow of rowRes.rows) {
        const dec = await decryptRow(encRow);
        const actual = seCol(dec, colUpper);
        if (typeof actual === 'string' && normalizeText(colUpper, actual).includes(needle)) {
          verified.push(dec);
        }
      }
      return verified;
    },
  };
}
