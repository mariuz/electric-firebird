/**
 * template-cache.ts – Fast ODS `.fdb` template caching & per-clone `DB_GUID`
 * header refresh for `DirectTransport.createDatabase()` (`M41`).
 *
 * Creating a brand-new Firebird database from scratch (`_fb_create_database`)
 * executes `INI_init` to populate ~50 `RDB$` system catalog tables and B-tree
 * indexes (~2.2 MB). Caching a cleanly detached pristine `.fdb` byte snapshot
 * per WASM engine variant (`st` vs `mt`) and cloning it with a fresh RFC 4122
 * v4 `Ods::header_page` `DB_GUID` lets subsequent databases open via
 * `_fb_attach_database` in a fraction of the time while preserving complete
 * catalog, transaction, sequence, and replication-GUID isolation.
 */

import { allocString, hasSharedHeap, type FirebirdWasmModule } from '../wasm-loader';
import {
  fsExists,
  fsMkdir,
  fsReadFile,
  fsUnlink,
  fsWriteFile,
  type OpfsSyncHandleLike,
} from './opfs-chunk-io';
import { OPFS_MOUNT, type EngineHandle } from './wasm-abi-types';

const TEMPLATE_TEMP_DIR = '/tmp';
const TEMPLATE_TEMP_FILE = '/tmp/__fb_wasm_ods_template__.fdb';
const GUID_BYTE_LENGTH = 16;

interface CachedOdsTemplate {
  /** Pristine detached `.fdb` image bytes. */
  readonly bytes: Uint8Array;
  /** ODS page size in bytes (e.g. `8192`). */
  readonly pageSize: number;
  /** ODS major version (`13` for Firebird 4/5, `14` for Firebird 6). */
  readonly odsMajor: number;
  /** Byte offset of the 16-byte `Firebird::Guid` inside Page 0 (`-1` if unknown). */
  readonly guidOffset: number;
}

export interface DatabaseTemplateCacheStats {
  /** Number of `createDatabase()` calls served by cloning a cached ODS template. */
  hits: number;
  /** Number of `createDatabase()` calls that ran cold `_fb_create_database`. */
  misses: number;
  /** Engine variant keys currently holding a cached template (e.g. `['st']`). */
  cachedVariants: string[];
  /** Total cached template bytes across variants. */
  templateBytes: number;
}

const templateByVariant = new Map<string, CachedOdsTemplate>();
let cacheHits = 0;
let cacheMisses = 0;

/**
 * Parse a Firebird `DB_GUID` string (`"{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}"`
 * or without braces) into Firebird's 16-byte mixed-endian `Firebird::Guid`
 * on-disk representation (`uint32_le`, `uint16_le`, `uint16_le`, `uint8[8]`).
 */
export function parseFirebirdGuidBytes(guidText: string): Uint8Array | null {
  const cleaned = guidText.trim().replace(/^\{|\}$/g, '');
  const match =
    /^([0-9a-fA-F]{8})-([0-9a-fA-F]{4})-([0-9a-fA-F]{4})-([0-9a-fA-F]{4})-([0-9a-fA-F]{12})$/.exec(
      cleaned,
    );
  if (!match) return null;

  const out = new Uint8Array(GUID_BYTE_LENGTH);
  const view = new DataView(out.buffer);
  view.setUint32(0, Number.parseInt(match[1]!, 16) >>> 0, true);
  view.setUint16(4, Number.parseInt(match[2]!, 16) & 0xffff, true);
  view.setUint16(6, Number.parseInt(match[3]!, 16) & 0xffff, true);

  const tailHex = `${match[4]!}${match[5]!}`;
  for (let i = 0; i < 8; i++) {
    out[8 + i] = Number.parseInt(tailHex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Format 16 on-disk `Firebird::Guid` bytes into Firebird's canonical uppercase
 * `"{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}"` `DB_GUID` text representation.
 */
export function formatFirebirdGuidBytes(bytes: Uint8Array): string {
  if (bytes.byteLength !== GUID_BYTE_LENGTH) {
    throw new RangeError(`Firebird GUID must be ${GUID_BYTE_LENGTH} bytes (got ${bytes.byteLength}).`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const d1 = view.getUint32(0, true).toString(16).padStart(8, '0').toUpperCase();
  const d2 = view.getUint16(4, true).toString(16).padStart(4, '0').toUpperCase();
  const d3 = view.getUint16(6, true).toString(16).padStart(4, '0').toUpperCase();
  let d4 = '';
  for (let i = 8; i < 16; i++) {
    d4 += bytes[i]!.toString(16).padStart(2, '0').toUpperCase();
  }
  return `{${d1}-${d2}-${d3}-${d4.slice(0, 4)}-${d4.slice(4)}}`;
}

/**
 * Generate 16 fresh cryptographically random RFC 4122 v4 `Firebird::Guid` bytes.
 */
export function generateFirebirdGuidBytes(): Uint8Array {
  const bytes = new Uint8Array(GUID_BYTE_LENGTH);
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => void } }).crypto;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < GUID_BYTE_LENGTH; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  // In little-endian uint16 `data3` (bytes 6..7), the high nibble of `data3` sits in byte 7.
  bytes[7] = (bytes[7]! & 0x0f) | 0x40;
  // RFC 4122 variant `10xx` sits in the first byte of `data4` (byte 8).
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes;
}

/** Find `needle` inside `haystack` (returns first byte offset, or `-1`). */
export function findBytesInHeaderPage(haystack: Uint8Array, needle: Uint8Array): number {
  if (needle.byteLength === 0 || haystack.byteLength < needle.byteLength) return -1;
  const limit = haystack.byteLength - needle.byteLength;
  outer: for (let i = 0; i <= limit; i++) {
    for (let j = 0; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * Clone `templateImage` and write a fresh 16-byte `Firebird::Guid` onto Page 0
 * at `guidOffset` (auto-detecting ODS 14 offset `84` or ODS 13 `HDR_guid`
 * clumplet when `guidOffset` is omitted).
 */
export function refreshOdsHeaderGuid(
  templateImage: Uint8Array,
  guidOffset?: number,
  nextGuidBytes: Uint8Array = generateFirebirdGuidBytes(),
): { image: Uint8Array; guidOffset: number; guid: string } {
  if (nextGuidBytes.byteLength !== GUID_BYTE_LENGTH) {
    throw new RangeError(`nextGuidBytes must be ${GUID_BYTE_LENGTH} bytes.`);
  }
  if (templateImage.byteLength < 152 || templateImage[0] !== 1) {
    throw new Error('Invalid Firebird ODS header page: expected pag_type=1 and >= 152 bytes.');
  }

  const view = new DataView(
    templateImage.buffer,
    templateImage.byteOffset,
    templateImage.byteLength,
  );
  const pageSize = view.getUint16(16, true);
  const odsMajor = view.getUint16(18, true) & 0x7fff;

  let resolvedOffset = typeof guidOffset === 'number' ? guidOffset : -1;
  if (resolvedOffset < 0) {
    if (odsMajor >= 14) {
      // ODS 14 (`Firebird 6.0` `Ods::header_page::hdr_guid` fixed struct field at offset 84)
      resolvedOffset = 84;
    } else if (odsMajor === 13) {
      // ODS 13 (`Firebird 4 / 5` `HDR_guid = 12` clumplet inside `hdr_data[]` starting at offset 72)
      const scanEnd = Math.min(pageSize, templateImage.byteLength) - 18;
      let pos = 72;
      while (pos >= 72 && pos <= scanEnd) {
        const type = templateImage[pos]!;
        if (type === 0) break; // HDR_end
        const len = templateImage[pos + 1]!;
        if (type === 12 && len === GUID_BYTE_LENGTH) {
          resolvedOffset = pos + 2;
          break;
        }
        pos += 2 + len;
      }
    }
  }

  const cloned = templateImage.slice();
  if (resolvedOffset >= 0 && resolvedOffset + GUID_BYTE_LENGTH <= Math.min(pageSize, cloned.byteLength)) {
    cloned.set(nextGuidBytes, resolvedOffset);
  }

  return {
    image: cloned,
    guidOffset: resolvedOffset,
    guid: formatFirebirdGuidBytes(nextGuidBytes),
  };
}

/** Return current ODS `.fdb` template cache hit/miss statistics (`M41`). */
export function getDatabaseTemplateCacheStats(): DatabaseTemplateCacheStats {
  let templateBytes = 0;
  for (const entry of templateByVariant.values()) {
    templateBytes += entry.bytes.byteLength;
  }
  return {
    hits: cacheHits,
    misses: cacheMisses,
    cachedVariants: [...templateByVariant.keys()],
    templateBytes,
  };
}

/** Clear all cached ODS `.fdb` template snapshots and reset hit/miss counters (`M41`). */
export function clearDatabaseTemplateCache(): void {
  templateByVariant.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

function withWasmString<T>(mod: FirebirdWasmModule, text: string, fn: (ptr: number) => T): T {
  const ptr = allocString(mod, text);
  try {
    return fn(ptr);
  } finally {
    mod._free(ptr);
  }
}

function queryDatabaseGuidOnHandle(mod: FirebirdWasmModule, dbHandle: EngineHandle): string | null {
  const resPtr = withWasmString(
    mod,
    "SELECT RDB$GET_CONTEXT('SYSTEM', 'DB_GUID') FROM RDB$DATABASE",
    (sqlPtr) => mod._fb_query(dbHandle, 0, sqlPtr, 0),
  );
  if (!resPtr) return null;
  try {
    const parsed = JSON.parse(mod.UTF8ToString(resPtr)) as { rows?: unknown[][] };
    const val = parsed.rows?.[0]?.[0];
    return typeof val === 'string' && val.length > 0 ? val : null;
  } catch {
    return null;
  } finally {
    mod._fb_free_result(resPtr);
  }
}

function canUseTemplateForPath(
  mod: FirebirdWasmModule,
  opfsHandle: OpfsSyncHandleLike | null,
  targetPath: string,
): boolean {
  if (!targetPath || fsExists(mod, opfsHandle, targetPath)) {
    // Let Firebird's own `_fb_create_database` produce the authentic "already exists" error.
    return false;
  }
  if (opfsHandle && targetPath.startsWith(`${OPFS_MOUNT}/`)) {
    return true;
  }
  const slash = targetPath.lastIndexOf('/');
  const parentDir = slash <= 0 ? '/' : targetPath.slice(0, slash);
  return mod.FS.analyzePath(parentDir).exists;
}

function buildAndCacheTemplate(
  mod: FirebirdWasmModule,
  variantKey: string,
): CachedOdsTemplate | null {
  try {
    fsMkdir(mod, TEMPLATE_TEMP_DIR);
    if (mod.FS.analyzePath(TEMPLATE_TEMP_FILE).exists) {
      fsUnlink(mod, null, TEMPLATE_TEMP_FILE);
    }
    const tplHandle = withWasmString(mod, TEMPLATE_TEMP_FILE, (p) => mod._fb_create_database(p));
    if (!tplHandle) {
      return null;
    }

    const guidText = queryDatabaseGuidOnHandle(mod, tplHandle);
    const detachRc = mod._fb_detach_database(tplHandle);
    if (detachRc !== 0) {
      fsUnlink(mod, null, TEMPLATE_TEMP_FILE);
      return null;
    }

    const rawBytes = fsReadFile(mod, null, TEMPLATE_TEMP_FILE).slice();
    fsUnlink(mod, null, TEMPLATE_TEMP_FILE);

    if (rawBytes.byteLength < 8192 || rawBytes[0] !== 1) {
      return null;
    }
    const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    const pageSize = view.getUint16(16, true);
    const odsMajor = view.getUint16(18, true) & 0x7fff;

    let guidOffset = -1;
    if (guidText) {
      const guidBytes = parseFirebirdGuidBytes(guidText);
      if (guidBytes) {
        guidOffset = findBytesInHeaderPage(
          rawBytes.subarray(0, Math.min(pageSize, rawBytes.byteLength)),
          guidBytes,
        );
      }
    }

    const entry: CachedOdsTemplate = {
      bytes: rawBytes,
      pageSize,
      odsMajor,
      guidOffset,
    };
    templateByVariant.set(variantKey, entry);
    return entry;
  } catch {
    try {
      if (mod.FS.analyzePath(TEMPLATE_TEMP_FILE).exists) {
        fsUnlink(mod, null, TEMPLATE_TEMP_FILE);
      }
    } catch {
      // Ignore cleanup failure
    }
    return null;
  }
}

/**
 * Create a new database at `path`, cloning a cached pristine ODS template with
 * a fresh `DB_GUID` when running against the real compiled Firebird WASM
 * engine (`templateCache !== false`), or falling back transparently to cold
 * `_fb_create_database`.
 */
export function createDatabaseWithTemplateCache(params: {
  mod: FirebirdWasmModule;
  opfsHandle: OpfsSyncHandleLike | null;
  path: string;
  enabled: boolean;
  onError: (message: string) => Error;
}): EngineHandle {
  const { mod, opfsHandle, path, enabled, onError } = params;
  const isRealCompiledEngine =
    typeof (mod as { _fb_replicate_changelog?: unknown })._fb_replicate_changelog === 'function';

  if (!enabled || !isRealCompiledEngine || !canUseTemplateForPath(mod, opfsHandle, path)) {
    if (isRealCompiledEngine) cacheMisses += 1;
    const handle = withWasmString(mod, path, (p) => mod._fb_create_database(p));
    if (handle === 0) {
      throw onError(`Failed to create database "${path}"`);
    }
    return handle;
  }

  const isThreaded = typeof mod.fbTerminateThreads === 'function' || hasSharedHeap(mod);
  const variantKey = isThreaded ? 'mt' : 'st';
  let template = templateByVariant.get(variantKey) ?? null;
  const hadCachedTemplate = template !== null;

  if (!template) {
    cacheMisses += 1;
    template = buildAndCacheTemplate(mod, variantKey);
  }

  if (template) {
    try {
      const { image } = refreshOdsHeaderGuid(template.bytes, template.guidOffset);
      fsWriteFile(mod, opfsHandle, path, image);
      const attached = withWasmString(mod, path, (p) => mod._fb_attach_database(p));
      if (attached > 0) {
        if (hadCachedTemplate) {
          cacheHits += 1;
        }
        return attached;
      }
      fsUnlink(mod, opfsHandle, path);
    } catch {
      try {
        fsUnlink(mod, opfsHandle, path);
      } catch {
        // Ignore cleanup failure before cold fallback
      }
    }
  }

  const coldHandle = withWasmString(mod, path, (p) => mod._fb_create_database(p));
  if (coldHandle === 0) {
    throw onError(`Failed to create database "${path}"`);
  }
  return coldHandle;
}
