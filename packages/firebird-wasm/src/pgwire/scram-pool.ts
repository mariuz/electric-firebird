/**
 * pgwire/scram-pool.ts – PostgreSQL v3 `SCRAM-SHA-256` SASL Authentication (RFC 5802),
 * `CancelRequest` (`80877102`) Registry & `PgBouncer`-Style Connection Multiplexer (`M35 Item 3`).
 *
 * Browser & WinterCG safe (zero `node:*` imports; uses Web Crypto `crypto.subtle`).
 */

import type { ConnectionPool } from '../typeorm';
import type { QueryParams, QueryResult, Row } from '../types';
import {
  PG_CANCEL_REQUEST_CODE,
  buildPgBackendFrame,
  type PgWireDatabase,
} from './protocol';

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function xorBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength);
  for (let i = 0; i < a.byteLength; i++) {
    out[i] = a[i]! ^ (b[i] ?? 0);
  }
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function randomNonceBase64(byteLen = 18): string {
  const raw = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(raw);
  return toBase64(raw);
}

async function pbkdf2Sha256(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const keyMat = await globalThis.crypto.subtle.importKey(
    'raw',
    textEnc.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const saltBuf = new Uint8Array(salt).buffer;
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBuf, iterations },
    keyMat,
    256,
  );
  return new Uint8Array(bits);
}

async function hmacSha256(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    new Uint8Array(keyBytes).buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, textEnc.encode(message));
  return new Uint8Array(sig);
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer);
  return new Uint8Array(digest);
}

export interface ParsedScramVerifier {
  readonly iterations: number;
  readonly salt: Uint8Array;
  readonly saltB64: string;
  readonly storedKey: Uint8Array;
  readonly serverKey: Uint8Array;
}

/**
 * Generate a PostgreSQL-format `SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>` verifier (`M35 Item 3`).
 */
export async function createScramVerifier(
  password: string,
  options?: { iterations?: number; salt?: Uint8Array },
): Promise<string> {
  const iterations = Math.max(1000, options?.iterations ?? 4096);
  const salt = options?.salt ?? (() => {
    const s = new Uint8Array(16);
    globalThis.crypto.getRandomValues(s);
    return s;
  })();
  const saltedPassword = await pbkdf2Sha256(password, salt, iterations);
  const clientKey = await hmacSha256(saltedPassword, 'Client Key');
  const storedKey = await sha256(clientKey);
  const serverKey = await hmacSha256(saltedPassword, 'Server Key');
  return `SCRAM-SHA-256$${iterations}:${toBase64(salt)}$${toBase64(storedKey)}:${toBase64(serverKey)}`;
}

export function parseScramVerifier(verifier: string): ParsedScramVerifier | null {
  const m = /^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(
    verifier.trim(),
  );
  if (!m) return null;
  const saltB64 = m[2]!;
  return {
    iterations: Number(m[1]),
    saltB64,
    salt: fromBase64(saltB64),
    storedKey: fromBase64(m[3]!),
    serverKey: fromBase64(m[4]!),
  };
}

/** Encode `AuthenticationSASL` (`10`) listing supported SASL mechanisms. */
export function encodePgAuthSasl(
  mechanisms: readonly string[] = ['SCRAM-SHA-256'],
): Uint8Array {
  const parts: Uint8Array[] = [];
  const hdr = new Uint8Array(4);
  new DataView(hdr.buffer).setInt32(0, 10, false);
  parts.push(hdr);
  for (const mech of mechanisms) {
    const b = textEnc.encode(mech);
    const nul = new Uint8Array(b.byteLength + 1);
    nul.set(b, 0);
    parts.push(nul);
  }
  parts.push(new Uint8Array([0]));
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const payload = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    payload.set(p, off);
    off += p.byteLength;
  }
  return buildPgBackendFrame('R', payload);
}

/** Encode `AuthenticationSASLContinue` (`11`) carrying `server-first-message`. */
export function encodePgAuthSaslContinue(serverFirstMessage: string): Uint8Array {
  const msgBytes = textEnc.encode(serverFirstMessage);
  const payload = new Uint8Array(4 + msgBytes.byteLength);
  new DataView(payload.buffer).setInt32(0, 11, false);
  payload.set(msgBytes, 4);
  return buildPgBackendFrame('R', payload);
}

/** Encode `AuthenticationSASLFinal` (`12`) carrying `server-final-message` (`v=...`). */
export function encodePgAuthSaslFinal(serverFinalMessage: string): Uint8Array {
  const msgBytes = textEnc.encode(serverFinalMessage);
  const payload = new Uint8Array(4 + msgBytes.byteLength);
  new DataView(payload.buffer).setInt32(0, 12, false);
  payload.set(msgBytes, 4);
  return buildPgBackendFrame('R', payload);
}

/** Encode frontend `SASLInitialResponse` (`'p'`) frame (`[mechanism\0][Int32BE len][clientFirst]`). */
export function encodePgSaslInitialResponse(
  mechanism: string,
  clientFirstMessage: string,
): Uint8Array {
  const mechBytes = textEnc.encode(mechanism);
  const cfBytes = textEnc.encode(clientFirstMessage);
  const bodyLen = mechBytes.byteLength + 1 + 4 + cfBytes.byteLength;
  const out = new Uint8Array(1 + 4 + bodyLen);
  out[0] = 'p'.charCodeAt(0);
  const dv = new DataView(out.buffer);
  dv.setInt32(1, 4 + bodyLen, false);
  out.set(mechBytes, 5);
  out[5 + mechBytes.byteLength] = 0;
  dv.setInt32(5 + mechBytes.byteLength + 1, cfBytes.byteLength, false);
  out.set(cfBytes, 5 + mechBytes.byteLength + 5);
  return out;
}

/** Encode frontend `SASLResponse` (`'p'`) frame (`[clientFinal]`). */
export function encodePgSaslResponse(clientFinalMessage: string): Uint8Array {
  const cfBytes = textEnc.encode(clientFinalMessage);
  const out = new Uint8Array(1 + 4 + cfBytes.byteLength);
  out[0] = 'p'.charCodeAt(0);
  new DataView(out.buffer).setInt32(1, 4 + cfBytes.byteLength, false);
  out.set(cfBytes, 5);
  return out;
}

export interface ScramClientExchange {
  readonly clientFirstMessage: string;
  readonly initialFrame: Uint8Array;
  processServerFirst(serverFirstMessage: string): Promise<{
    clientFinalMessage: string;
    responseFrame: Uint8Array;
    verifyServerFinal(serverFinalMessage: string): boolean;
  }>;
}

/**
 * Client-side RFC 5802 `SCRAM-SHA-256` handshake helper (`M35 Item 3`).
 */
export function createScramSha256ClientExchange(
  username: string,
  password: string,
  clientNonce = randomNonceBase64(18),
): ScramClientExchange {
  const safeUser = username.replace(/=/g, '=3D').replace(/,/g, '=2C');
  const clientFirstBare = `n=${safeUser},r=${clientNonce}`;
  const clientFirstMessage = `n,,${clientFirstBare}`;

  return {
    clientFirstMessage,
    initialFrame: encodePgSaslInitialResponse('SCRAM-SHA-256', clientFirstMessage),

    async processServerFirst(serverFirstMessage: string) {
      const attrs = new Map<string, string>();
      for (const part of serverFirstMessage.split(',')) {
        const eq = part.indexOf('=');
        if (eq > 0) attrs.set(part.slice(0, eq), part.slice(eq + 1));
      }
      const combinedNonce = attrs.get('r') ?? '';
      const saltB64 = attrs.get('s') ?? '';
      const iterStr = attrs.get('i') ?? '0';
      const iterations = Number(iterStr);

      if (!combinedNonce.startsWith(clientNonce) || !saltB64 || iterations < 1) {
        throw new Error('Invalid SCRAM-SHA-256 server-first-message');
      }

      const salt = fromBase64(saltB64);
      const saltedPw = await pbkdf2Sha256(password, salt, iterations);
      const clientKey = await hmacSha256(saltedPw, 'Client Key');
      const storedKey = await sha256(clientKey);
      const serverKey = await hmacSha256(saltedPw, 'Server Key');

      const clientFinalWithoutProof = `c=biws,r=${combinedNonce}`;
      const authMessage = `${clientFirstBare},${serverFirstMessage},${clientFinalWithoutProof}`;
      const clientSignature = await hmacSha256(storedKey, authMessage);
      const clientProof = xorBytes(clientKey, clientSignature);
      const expectedServerSig = await hmacSha256(serverKey, authMessage);
      const expectedServerSigB64 = toBase64(expectedServerSig);

      const clientFinalMessage = `${clientFinalWithoutProof},p=${toBase64(clientProof)}`;
      return {
        clientFinalMessage,
        responseFrame: encodePgSaslResponse(clientFinalMessage),
        verifyServerFinal(serverFinalMessage: string): boolean {
          return serverFinalMessage.trim() === `v=${expectedServerSigB64}`;
        },
      };
    },
  };
}

export interface ScramServerExchangeOptions {
  /** Return plaintext password, a `SCRAM-SHA-256$...` verifier, or `null` if unknown user. */
  readonly resolveSecret: (username: string) => string | null | Promise<string | null>;
  readonly iterations?: number;
}

export interface ScramServerExchange {
  handleInitialResponse(
    sessionUsername: string,
    body: Uint8Array,
  ): Promise<{ serverFirstMessage: string; continueFrame: Uint8Array }>;
  handleClientFinal(
    body: Uint8Array,
  ): Promise<{ ok: boolean; serverFinalFrame?: Uint8Array; error?: string }>;
}

/**
 * Server-side RFC 5802 `SCRAM-SHA-256` state machine (`M35 Item 3`).
 */
export function createScramSha256ServerExchange(
  options: ScramServerExchangeOptions,
): ScramServerExchange {
  let storedKey: Uint8Array | null = null;
  let serverKey: Uint8Array | null = null;
  let combinedNonce = '';
  let clientFirstBare = '';
  let serverFirstMsg = '';

  return {
    async handleInitialResponse(sessionUsername, body) {
      let end = 0;
      while (end < body.byteLength && body[end] !== 0) end++;
      const mechanism = textDec.decode(body.subarray(0, end));
      if (mechanism !== 'SCRAM-SHA-256') {
        throw new Error(`Unsupported SASL mechanism: ${mechanism}`);
      }
      const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
      const initLen = dv.getInt32(end + 1, false);
      const cfRaw =
        initLen >= 0
          ? textDec.decode(body.subarray(end + 5, end + 5 + initLen))
          : '';

      // Parse gs2-header `n,,` or `y,,` followed by `client-first-message-bare`
      const headerMatch = /^(?:n|y),,(.+)$/.exec(cfRaw);
      if (!headerMatch) {
        throw new Error('Malformed SCRAM client-first-message');
      }
      clientFirstBare = headerMatch[1]!;

      const attrs = new Map<string, string>();
      for (const p of clientFirstBare.split(',')) {
        const eq = p.indexOf('=');
        if (eq > 0) attrs.set(p.slice(0, eq), p.slice(eq + 1));
      }
      const clientNonce = attrs.get('r') ?? '';
      if (!clientNonce) {
        throw new Error('Missing client nonce in SCRAM client-first-message');
      }

      const secret = await options.resolveSecret(sessionUsername);
      let saltB64: string;
      let iterations = Math.max(1000, options.iterations ?? 4096);

      if (secret) {
        const parsedVerifier = parseScramVerifier(secret);
        if (parsedVerifier) {
          iterations = parsedVerifier.iterations;
          saltB64 = parsedVerifier.saltB64;
          storedKey = parsedVerifier.storedKey;
          serverKey = parsedVerifier.serverKey;
        } else {
          const verStr = await createScramVerifier(secret, { iterations });
          const pv = parseScramVerifier(verStr)!;
          saltB64 = pv.saltB64;
          storedKey = pv.storedKey;
          serverKey = pv.serverKey;
        }
      } else {
        // Generate dummy challenge to prevent username enumeration before failing in step 2
        const dummySalt = new Uint8Array(16);
        globalThis.crypto.getRandomValues(dummySalt);
        saltB64 = toBase64(dummySalt);
        storedKey = null;
        serverKey = null;
      }

      combinedNonce = `${clientNonce}${randomNonceBase64(18)}`;
      serverFirstMsg = `r=${combinedNonce},s=${saltB64},i=${iterations}`;
      return {
        serverFirstMessage: serverFirstMsg,
        continueFrame: encodePgAuthSaslContinue(serverFirstMsg),
      };
    },

    async handleClientFinal(body) {
      const clientFinal = textDec.decode(body);
      const proofIdx = clientFinal.lastIndexOf(',p=');
      if (proofIdx <= 0) {
        return { ok: false, error: 'Missing client proof in SCRAM client-final-message' };
      }
      const clientFinalWithoutProof = clientFinal.slice(0, proofIdx);
      const proofB64 = clientFinal.slice(proofIdx + 3);

      const attrs = new Map<string, string>();
      for (const p of clientFinalWithoutProof.split(',')) {
        const eq = p.indexOf('=');
        if (eq > 0) attrs.set(p.slice(0, eq), p.slice(eq + 1));
      }
      if (attrs.get('r') !== combinedNonce) {
        return { ok: false, error: 'SCRAM nonce mismatch' };
      }
      if (!storedKey || !serverKey) {
        return { ok: false, error: 'SCRAM authentication failed' };
      }

      const authMessage = `${clientFirstBare},${serverFirstMsg},${clientFinalWithoutProof}`;
      const clientSignature = await hmacSha256(storedKey, authMessage);
      const clientProof = fromBase64(proofB64);
      if (clientProof.byteLength !== clientSignature.byteLength) {
        return { ok: false, error: 'Invalid SCRAM proof length' };
      }
      const recoveredClientKey = xorBytes(clientProof, clientSignature);
      const computedStoredKey = await sha256(recoveredClientKey);
      if (!constantTimeEqual(computedStoredKey, storedKey)) {
        return { ok: false, error: 'SCRAM password authentication failed' };
      }

      const serverSig = await hmacSha256(serverKey, authMessage);
      return {
        ok: true,
        serverFinalFrame: encodePgAuthSaslFinal(`v=${toBase64(serverSig)}`),
      };
    },
  };
}

/** Encode a 16-byte PostgreSQL `CancelRequest` (`80877102`) frontend packet (`M35 Item 3`). */
export function encodePgCancelRequest(backendPid: number, secretKey: number): Uint8Array {
  const pkt = new Uint8Array(16);
  const dv = new DataView(pkt.buffer);
  dv.setInt32(0, 16, false);
  dv.setInt32(4, PG_CANCEL_REQUEST_CODE, false);
  dv.setInt32(8, backendPid, false);
  dv.setInt32(12, secretKey, false);
  return pkt;
}

export interface PgCancelRegistry {
  register(pid: number, secretKey: number, onCancel: () => void): () => void;
  cancel(pid: number, secretKey: number): boolean;
  readonly activeBackends: number;
}

/**
 * Shared registry mapping `(backendPid, secretKey)` pairs for `CancelRequest` (`80877102`) (`M35 Item 3`).
 */
export function createPgCancelRegistry(): PgCancelRegistry {
  const entries = new Map<number, { secretKey: number; onCancel: () => void }>();
  return {
    get activeBackends() {
      return entries.size;
    },
    register(pid, secretKey, onCancel) {
      entries.set(pid, { secretKey, onCancel });
      return () => {
        const cur = entries.get(pid);
        if (cur && cur.secretKey === secretKey) entries.delete(pid);
      };
    },
    cancel(pid, secretKey) {
      const hit = entries.get(pid);
      if (!hit || hit.secretKey !== secretKey) return false;
      hit.onCancel();
      return true;
    },
  };
}

export type PgPoolMode = 'session' | 'transaction' | 'statement';

export interface CreatePgWirePoolerOptions {
  /** Multiplexing granularity (`'transaction'` pins backend only between `BEGIN` and `COMMIT`/`ROLLBACK`). @default 'transaction' */
  readonly poolMode?: PgPoolMode;
  /** Optional SQL run before returning a pooled connection on release. */
  readonly resetQuery?: string;
}

export interface PgWirePoolerStats {
  readonly poolMode: PgPoolMode;
  readonly activeClients: number;
  readonly pinnedBackends: number;
  readonly totalRoutedQueries: number;
  readonly poolSize: number;
  readonly poolAvailable: number;
}

export interface PgWirePoolerHandle {
  readonly poolMode: PgPoolMode;
  createClientSessionDb(clientId?: string): PgWireDatabase & { releaseClient(): Promise<void> };
  stats(): PgWirePoolerStats;
}

/**
 * `PgBouncer`-style connection multiplexer routing many `pgwire` sessions over a bounded
 * `ConnectionPoolHandle` (`M35 Item 3`).
 */
export function createPgWirePooler<TConn extends PgWireDatabase>(
  pool: ConnectionPool<TConn>,
  options: CreatePgWirePoolerOptions = {},
): PgWirePoolerHandle {
  const poolMode: PgPoolMode = options.poolMode ?? 'transaction';
  let activeClients = 0;
  let pinnedBackends = 0;
  let totalRoutedQueries = 0;

  return {
    poolMode,

    createClientSessionDb() {
      activeClients++;
      let pinnedLease: { conn: TConn; release(): void } | null = null;
      let released = false;

      const ensurePinned = async (): Promise<TConn> => {
        if (!pinnedLease) {
          const lease = await pool.acquire();
          pinnedLease = {
            conn: lease.connection,
            release: () => lease.release(),
          };
          pinnedBackends++;
        }
        return pinnedLease.conn;
      };

      const unpin = async (): Promise<void> => {
        if (!pinnedLease) return;
        const cur = pinnedLease;
        pinnedLease = null;
        pinnedBackends = Math.max(0, pinnedBackends - 1);
        try {
          if (options.resetQuery) {
            await cur.conn.query(options.resetQuery);
          }
        } catch {
          // ignore reset errors
        }
        cur.release();
      };

      const runWithPolicy = async <R>(
        sql: string,
        fn: (conn: TConn) => Promise<R>,
      ): Promise<R> => {
        totalRoutedQueries++;
        const trimmed = sql.trim();

        if (poolMode === 'session') {
          const conn = await ensurePinned();
          return fn(conn);
        }

        if (poolMode === 'statement') {
          if (pinnedLease) {
            return fn(pinnedLease.conn);
          }
          return pool.withConnection(fn);
        }

        // `transaction` mode: pin on BEGIN/START TRANSACTION, unpin on COMMIT/ROLLBACK/DISCARD ALL
        if (/^(BEGIN|START\s+TRANSACTION)\b/i.test(trimmed)) {
          const conn = await ensurePinned();
          return fn(conn);
        }

        if (/^(COMMIT|END|ROLLBACK|DISCARD\s+ALL)\b/i.test(trimmed)) {
          try {
            if (pinnedLease) {
              return await fn(pinnedLease.conn);
            }
            return await pool.withConnection(fn);
          } finally {
            await unpin();
          }
        }

        if (pinnedLease) {
          return fn(pinnedLease.conn);
        }
        return pool.withConnection(fn);
      };

      return {
        query<T extends Row = Row>(
          sql: string,
          params?: QueryParams,
          qOpts?: { rowMode?: 'array' | 'object' },
        ): Promise<QueryResult<T>> {
          return runWithPolicy(sql, (conn) => conn.query<T>(sql, params, qOpts));
        },
        execute(sql: string, params?: QueryParams): Promise<{ affectedRows: number }> {
          return runWithPolicy(sql, async (conn) => {
            if (typeof conn.execute === 'function') return conn.execute(sql, params);
            if (typeof conn.exec === 'function') {
              await conn.exec(sql, params);
              return { affectedRows: 1 };
            }
            await conn.query(sql, params);
            return { affectedRows: 1 };
          });
        },
        async releaseClient(): Promise<void> {
          if (released) return;
          released = true;
          activeClients = Math.max(0, activeClients - 1);
          await unpin();
        },
      };
    },

    stats(): PgWirePoolerStats {
      const ps = pool.stats();
      return {
        poolMode,
        activeClients,
        pinnedBackends,
        totalRoutedQueries,
        poolSize: ps.totalConnections,
        poolAvailable: ps.idleConnections,
      };
    },
  };
}
