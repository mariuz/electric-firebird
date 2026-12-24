/**
 * m42-features.test.ts – Verification Suite for M42:
 *   Preemptive Statement Timeouts, Out-of-Band `SharedCancelChannel` (`SharedArrayBuffer` `Atomics`)
 *   & Zero-Loss `WorkerTransport` Respawn Recovery.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { itWithEngine } from './helpers/engine';
import {
  CANCEL_CHANNEL_BYTES,
  DirectTransport,
  FirebirdBrowser,
  SharedCancelChannel,
  WorkerTransport,
  serveEngine,
} from '../browser';
import type { EngineRequest, EngineResponse, EngineWorkerScope } from '../browser';

const pkgDir = path.resolve(__dirname, '../..');

function collectNonTestTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectNonTestTsFiles(full, acc);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Create an in-process simulated `Worker` pair wired to `serveEngine(scope, transport)`.
 * Supports `terminate()` so `WorkerTransport` respawn can be verified deterministically.
 */
function createLinkedMockWorker(options?: {
  stallOnSqlSubstring?: string;
}): {
  createWorker: () => Worker;
  createdCount: () => number;
  terminatedCount: () => number;
} {
  let created = 0;
  let terminated = 0;

  const createWorker = (): Worker => {
    created += 1;
    let isTerminated = false;
    const mainMsgListeners = new Set<(ev: MessageEvent<EngineResponse>) => void>();
    const workerMsgListeners = new Set<(ev: MessageEvent<EngineRequest>) => void>();

    const scope: EngineWorkerScope = {
      postMessage(msg: unknown) {
        if (isTerminated) return;
        const ev = { data: msg } as MessageEvent<EngineResponse>;
        queueMicrotask(() => {
          if (isTerminated) return;
          for (const fn of mainMsgListeners) fn(ev);
        });
      },
      addEventListener(_type, listener) {
        workerMsgListeners.add(listener);
      },
    };

    const baseTransport = new DirectTransport();
    const origQueryBinary = baseTransport.queryBinary?.bind(baseTransport);
    const origQuery = baseTransport.query.bind(baseTransport);

    if (options?.stallOnSqlSubstring) {
      const needle = options.stallOnSqlSubstring;
      baseTransport.queryBinary = async (dbH, txH, sql, params, bin) => {
        if (sql.includes(needle)) {
          return new Promise(() => {
            // Simulate a wedged synchronous query that only ends when the Worker is terminated
          });
        }
        return origQueryBinary!(dbH, txH, sql, params, bin);
      };
      baseTransport.query = async <T>(dbH: number, txH: number, sql: string, params?: unknown, rm?: 'object' | 'array', bin?: boolean) => {
        if (sql.includes(needle)) {
          return new Promise(() => {
            // Simulate wedged query
          });
        }
        return origQuery<T>(dbH, txH, sql, params as never, rm, bin);
      };
    }

    serveEngine(scope, baseTransport);

    const fakeWorker = {
      postMessage(msg: EngineRequest) {
        if (isTerminated) return;
        const ev = { data: msg } as MessageEvent<EngineRequest>;
        queueMicrotask(() => {
          if (isTerminated) return;
          for (const fn of workerMsgListeners) fn(ev);
        });
      },
      addEventListener(type: string, fn: unknown) {
        if (type === 'message') {
          mainMsgListeners.add(fn as (ev: MessageEvent<EngineResponse>) => void);
        }
      },
      removeEventListener(type: string, fn: unknown) {
        if (type === 'message') {
          mainMsgListeners.delete(fn as (ev: MessageEvent<EngineResponse>) => void);
        }
      },
      terminate() {
        if (!isTerminated) {
          isTerminated = true;
          terminated += 1;
          void baseTransport.dispose().catch(() => undefined);
        }
      },
    } as unknown as Worker;

    return fakeWorker;
  };

  return {
    createWorker,
    createdCount: () => created,
    terminatedCount: () => terminated,
  };
}

describe('M42: Out-of-Band SharedCancelChannel & Preemptive Worker Respawn Recovery', () => {
  it('M42 Item 1a: publishes and atomically consumes cancellation signals over SharedCancelChannel', () => {
    expect(SharedCancelChannel.isSupported()).toBe(true);
    const writer = new SharedCancelChannel();
    expect(writer.buffer.byteLength).toBe(CANCEL_CHANNEL_BYTES);

    const reader = new SharedCancelChannel(writer.buffer);
    expect(reader.hasPending()).toBe(false);

    const seq1 = writer.requestCancel(7, 3);
    expect(seq1).toBe(1);
    expect(reader.hasPending(7)).toBe(true);
    expect(reader.hasPending(99)).toBe(false);

    // Non-matching dbHandle does not consume the signal
    expect(reader.consumePending(99).cancelled).toBe(false);
    // Matching dbHandle consumes exactly once
    const consumed = reader.consumePending(7);
    expect(consumed).toEqual({ cancelled: true, seq: 1, dbHandle: 7, option: 3 });
    expect(reader.consumePending(7).cancelled).toBe(false);
    expect(writer.acknowledgedSeq()).toBe(1);
  });

  it('M42 Item 1b: aborts queued Worker operations via SharedCancelChannel before execution in serveEngine', async () => {
    const executedSteps: string[] = [];
    const mockScopeListeners = new Set<(ev: MessageEvent<EngineRequest>) => void>();
    const mainListeners = new Set<(ev: MessageEvent<EngineResponse>) => void>();

    const scope: EngineWorkerScope = {
      postMessage(msg: unknown) {
        const ev = { data: msg } as MessageEvent<EngineResponse>;
        for (const fn of mainListeners) fn(ev);
      },
      addEventListener(_t, fn) {
        mockScopeListeners.add(fn);
      },
    };

    const stubTransport = {
      async init() {},
      async execute(_db: number, _tx: number, sql: string) {
        executedSteps.push(sql);
        return 1;
      },
      async cancelOperation() {},
    } as unknown as DirectTransport;

    serveEngine(scope, stubTransport);

    const singleWorker = {
      postMessage(req: EngineRequest) {
        const ev = { data: req } as MessageEvent<EngineRequest>;
        for (const fn of mockScopeListeners) fn(ev);
      },
      addEventListener(type: string, fn: unknown) {
        if (type === 'message') mainListeners.add(fn as (ev: MessageEvent<EngineResponse>) => void);
      },
      removeEventListener(type: string, fn: unknown) {
        if (type === 'message') mainListeners.delete(fn as (ev: MessageEvent<EngineResponse>) => void);
      },
      terminate() {},
    } as unknown as Worker;

    const wt = new WorkerTransport(singleWorker);
    expect(wt.supportsRespawn).toBe(false);
    expect(wt.hasSharedCancelChannel).toBe(true);
    await wt.init();

    // Signal out-of-band cancel in SharedArrayBuffer before dispatching execute
    wt.getCancelChannel()!.requestCancel(1, 3);
    await expect(wt.execute(1, 0, 'DELETE FROM important_rows')).rejects.toThrow(
      /SharedCancelChannel/,
    );
    expect(executedSteps).toEqual([]);
    await wt.dispose();
  });

  itWithEngine(
    'M42 Item 2: preemptively terminates a wedged Worker on timeoutMs / AbortSignal and seamlessly restores committed memory:// state in a respawned Worker',
    async () => {
      const harness = createLinkedMockWorker({ stallOnSqlSubstring: 'RUNAWAY_STALL_QUERY' });
      const db = new FirebirdBrowser('memory://m42-respawn', {
        worker: harness.createWorker,
      });

      try {
        await db.exec(
          'CREATE TABLE items (id INT NOT NULL PRIMARY KEY, title VARCHAR(64) NOT NULL)',
        );
        await db.exec("INSERT INTO items VALUES (1, 'before-timeout')");
        await db.exec("INSERT INTO items VALUES (2, 'also-preserved')");
        expect(harness.createdCount()).toBe(1);
        expect(harness.terminatedCount()).toBe(0);

        // 1. Preemptive timeoutMs termination & respawn
        const t0 = performance.now();
        await expect(
          db.query('SELECT /* RUNAWAY_STALL_QUERY */ * FROM items', [], { timeoutMs: 45 }),
        ).rejects.toThrow(/timed out after 45ms/);
        expect(performance.now() - t0).toBeLessThan(1500);
        expect(harness.terminatedCount()).toBe(1);
        expect(harness.createdCount()).toBe(2);

        // Immediate follow-up query transparently reopens the checkpointed memory:// image on Worker #2!
        const afterTimeout = await db.query<{ ID: number; TITLE: string }>(
          'SELECT id, title FROM items ORDER BY id',
        );
        expect(afterTimeout.rows).toEqual([
          { ID: 1, TITLE: 'before-timeout' },
          { ID: 2, TITLE: 'also-preserved' },
        ]);

        // 2. Preemptive AbortController.abort() termination & respawn
        await db.exec("INSERT INTO items VALUES (3, 'before-abort-signal')");
        const ac = new AbortController();
        setTimeout(() => ac.abort('user-clicked-cancel'), 35);
        await expect(
          db.query('SELECT /* RUNAWAY_STALL_QUERY */ * FROM items', [], { signal: ac.signal }),
        ).rejects.toThrow(/user-clicked-cancel/);
        expect(harness.terminatedCount()).toBe(2);
        expect(harness.createdCount()).toBe(3);

        const afterAbort = await db.query<{ ID: number; TITLE: string }>(
          'SELECT id, title FROM items ORDER BY id',
        );
        expect(afterAbort.rows).toEqual([
          { ID: 1, TITLE: 'before-timeout' },
          { ID: 2, TITLE: 'also-preserved' },
          { ID: 3, TITLE: 'before-abort-signal' },
        ]);
      } finally {
        await db.close();
      }
    },
  );

  it('M42 Item 2b: keeps every non-test .ts file in packages/firebird-wasm/src strictly < 1,000 lines', () => {
    const srcDir = path.join(pkgDir, 'src');
    const offenders: string[] = [];
    for (const file of collectNonTestTsFiles(srcDir)) {
      const lineCount = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
      if (lineCount >= 1000) {
        offenders.push(`${path.relative(pkgDir, file)} (${lineCount} lines)`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
