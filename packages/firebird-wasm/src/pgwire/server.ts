/**
 * pgwire/server.ts – Node TCP, TLS (`SSLRequest`) & WebSocket PostgreSQL v3 Wire Protocol Server
 * (`createPgWireServer`) (`M32 Item 3` & `M35 Item 3`).
 */

import * as net from 'node:net';
import * as tls from 'node:tls';
import type { Duplex } from 'node:stream';
import {
  PG_SSL_REQUEST_CODE,
  createPgWireSession,
  type PgWireDatabase,
  type PgWireSessionOptions,
} from './protocol';
import {
  createPgWirePubSubHub,
  type PgWirePubSubHub,
} from './pubsub-replication';
import {
  createPgCancelRegistry,
  type PgCancelRegistry,
  type PgWirePoolerHandle,
} from './scram-pool';

export interface PgWireWebSocketLike {
  send(data: Uint8Array): void;
  close(): void;
  addEventListener?(
    type: 'message' | 'close',
    listener: (ev: { data?: unknown }) => void,
  ): void;
  on?(event: 'message' | 'close', listener: (data?: unknown) => void): void;
}

export interface CreatePgWireServerOptions extends PgWireSessionOptions {
  /** TCP bind port (`0` selects an ephemeral OS port). @default 5432 */
  readonly port?: number;
  /** TCP bind host. @default '127.0.0.1' */
  readonly host?: string;
  /** Optional TLS server options; when set, `SSLRequest` (`80877103`) replies `'S'` and upgrades via `node:tls`. */
  readonly tls?: tls.TlsOptions;
  /** Optional `PgBouncer`-style pooler multiplexing client sessions onto pooled backend connections. */
  readonly pooler?: PgWirePoolerHandle;
}

export interface PgWireServerHandle {
  readonly host: string;
  readonly port: number;
  readonly activeConnections: number;
  readonly pubSubHub: PgWirePubSubHub;
  readonly cancelRegistry: PgCancelRegistry;
  readonly tlsEnabled: boolean;
  /** Attach a binary WebSocket client speaking `pgwire` v3 frames. */
  attachWebSocket(ws: PgWireWebSocketLike): void;
  close(): Promise<void>;
}

/**
 * Start a PostgreSQL v3 wire protocol TCP/TLS server backed by `FirebirdDatabase` (`M32 Item 3` & `M35 Item 3`).
 */
export async function createPgWireServer(
  db: PgWireDatabase,
  options: CreatePgWireServerOptions = {},
): Promise<PgWireServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 5432;
  const sockets = new Set<Duplex>();
  const sharedHub = options.pubSubHub ?? createPgWirePubSubHub();
  const sharedCancel = options.cancelRegistry ?? createPgCancelRegistry();
  let pidSeq = options.backendPid ?? 5000;

  const bindSessionToStream = (stream: Duplex, rawSocket: net.Socket): void => {
    const clientDb = options.pooler ? options.pooler.createClientSessionDb() : null;
    const targetDb: PgWireDatabase = clientDb ?? db;
    const pid = ++pidSeq;
    const secretKey = ((pid * 2654435761) >>> 0) & 0x7fffffff;

    const session = createPgWireSession(targetDb, {
      ...options,
      pubSubHub: sharedHub,
      cancelRegistry: sharedCancel,
      backendPid: pid,
      secretKey,
      onAsyncFrame(frame) {
        if (!stream.destroyed) {
          stream.write(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength));
        }
      },
    });

    let queue = Promise.resolve();
    stream.on('data', (buf: Buffer) => {
      const chunk = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      queue = queue
        .then(async () => {
          const { response, closed } = await session.feed(chunk);
          if (response.byteLength > 0 && !stream.destroyed) {
            stream.write(Buffer.from(response.buffer, response.byteOffset, response.byteLength));
          }
          if (closed && !stream.destroyed) {
            stream.end();
          }
        })
        .catch(() => {
          if (!rawSocket.destroyed) rawSocket.destroy();
        });
    });

    const cleanup = () => {
      session.dispose();
      if (clientDb) {
        void clientDb.releaseClient();
      }
      sockets.delete(stream);
      sockets.delete(rawSocket);
    };
    stream.on('close', cleanup);
    stream.on('error', cleanup);
  };

  const server = net.createServer((rawSocket) => {
    sockets.add(rawSocket);
    rawSocket.setNoDelay(true);

    if (!options.tls) {
      bindSessionToStream(rawSocket, rawSocket);
      return;
    }

    // Peek first 8 bytes to detect `SSLRequest` (`80877103`) when TLS is configured
    let preBuf = Buffer.alloc(0);
    const onInitialData = (chunk: Buffer) => {
      preBuf = Buffer.concat([preBuf, chunk]);
      if (preBuf.byteLength < 8) return;
      rawSocket.removeListener('data', onInitialData);

      const len = preBuf.readInt32BE(0);
      const code = preBuf.readInt32BE(4);
      if (len === 8 && code === PG_SSL_REQUEST_CODE) {
        rawSocket.write(Buffer.from('S', 'ascii'));
        const leftover = preBuf.subarray(8);
        const tlsSocket = new tls.TLSSocket(rawSocket, {
          isServer: true,
          ...options.tls,
        });
        sockets.add(tlsSocket);
        bindSessionToStream(tlsSocket, rawSocket);
        if (leftover.byteLength > 0) {
          tlsSocket.unshift(leftover);
        }
      } else {
        bindSessionToStream(rawSocket, rawSocket);
        rawSocket.emit('data', preBuf);
      }
    };
    rawSocket.on('data', onInitialData);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

  return {
    host,
    port: boundPort,
    pubSubHub: sharedHub,
    cancelRegistry: sharedCancel,
    tlsEnabled: Boolean(options.tls),
    get activeConnections() {
      return sockets.size;
    },
    attachWebSocket(ws: PgWireWebSocketLike): void {
      const clientDb = options.pooler ? options.pooler.createClientSessionDb() : null;
      const pid = ++pidSeq;
      const secretKey = ((pid * 2654435761) >>> 0) & 0x7fffffff;
      const session = createPgWireSession(clientDb ?? db, {
        ...options,
        pubSubHub: sharedHub,
        cancelRegistry: sharedCancel,
        backendPid: pid,
        secretKey,
        onAsyncFrame(frame) {
          ws.send(frame);
        },
      });
      let queue = Promise.resolve();
      const onMsg = (raw: unknown) => {
        const payload =
          raw && typeof raw === 'object' && 'data' in raw ? (raw as { data: unknown }).data : raw;
        const bytes =
          payload instanceof Uint8Array
            ? payload
            : payload instanceof ArrayBuffer
              ? new Uint8Array(payload)
              : Buffer.isBuffer(payload)
                ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
                : null;
        if (!bytes) return;
        queue = queue.then(async () => {
          const { response, closed } = await session.feed(bytes);
          if (response.byteLength > 0) ws.send(response);
          if (closed) {
            if (clientDb) await clientDb.releaseClient();
            ws.close();
          }
        });
      };
      if (typeof ws.on === 'function') ws.on('message', onMsg);
      else if (typeof ws.addEventListener === 'function') ws.addEventListener('message', onMsg);
    },
    async close(): Promise<void> {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
