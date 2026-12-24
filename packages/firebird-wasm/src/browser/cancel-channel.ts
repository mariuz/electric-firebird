/**
 * cancel-channel.ts – Lock-free `SharedArrayBuffer` (`Atomics`) out-of-band
 * query cancellation channel between `WorkerTransport` and `serveEngine` (`M42`).
 *
 * When a Web Worker executes a multi-step pipeline, cursor stream, or C++
 * engine call, `postMessage({ op: 'cancelOperation' })` sits behind queued
 * messages on the Worker's event loop. Writing a monotonic cancellation
 * sequence number into a 16-byte `SharedArrayBuffer` via `Atomics` makes
 * cancellation visible across threads immediately in shared memory.
 */

import type { EngineOp } from './worker-protocol';

/** Byte length of the shared `Int32Array(4)` control block (`16` bytes). */
export const CANCEL_CHANNEL_BYTES = 16;

const SLOT_SEQ = 0;
const SLOT_DB_HANDLE = 1;
const SLOT_OPTION = 2;
const SLOT_ACK_SEQ = 3;

const CANCELLABLE_EXECUTION_OPS: ReadonlySet<EngineOp> = new Set<EngineOp>([
  'execute',
  'executeBatch',
  'query',
  'queryBinary',
  'cursorOpen',
  'cursorFetch',
  'cursorFetchBinary',
  'executeStmt',
  'executeBatchStmt',
  'queryStmt',
  'queryStmtBinary',
  'cursorOpenStmt',
  'pipeline',
  'sweep',
]);

/** Return `true` when `op` is a SQL/engine execution call eligible for preemptive cancellation. */
export function isCancellableExecutionOp(op: EngineOp): boolean {
  return CANCELLABLE_EXECUTION_OPS.has(op);
}

/** Construct a standard `AbortError` instance. */
export function createWorkerCancelError(
  message = 'The operation was aborted',
): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export interface PendingCancelSignal {
  cancelled: boolean;
  seq: number;
  dbHandle: number;
  option: number;
}

/**
 * Lock-free `SharedArrayBuffer` cancellation channel shared between the main
 * thread (`WorkerTransport`) and the engine Worker (`serveEngine`).
 */
export class SharedCancelChannel {
  readonly buffer: SharedArrayBuffer;
  private readonly view: Int32Array;

  constructor(buffer?: SharedArrayBuffer) {
    if (buffer) {
      if (buffer.byteLength < CANCEL_CHANNEL_BYTES) {
        throw new RangeError(
          `SharedCancelChannel buffer must be at least ${CANCEL_CHANNEL_BYTES} bytes.`,
        );
      }
      this.buffer = buffer;
    } else {
      this.buffer = new SharedArrayBuffer(CANCEL_CHANNEL_BYTES);
    }
    this.view = new Int32Array(this.buffer, 0, 4);
  }

  /** Return `true` if `SharedArrayBuffer` and `Atomics` are available in this runtime. */
  static isSupported(): boolean {
    return (
      typeof SharedArrayBuffer === 'function' &&
      typeof Atomics === 'object' &&
      Atomics !== null &&
      typeof Atomics.store === 'function'
    );
  }

  /** Create a new channel when `SharedArrayBuffer` is supported, or `null` otherwise. */
  static createIfSupported(): SharedCancelChannel | null {
    if (!SharedCancelChannel.isSupported()) return null;
    try {
      return new SharedCancelChannel();
    } catch {
      return null;
    }
  }

  /**
   * Publish an out-of-band cancellation request for `dbHandle` (`0` = any attachment).
   * Returns the new monotonic sequence number (`>= 1`).
   */
  requestCancel(dbHandle = 0, option = 3): number {
    Atomics.store(this.view, SLOT_DB_HANDLE, dbHandle | 0);
    Atomics.store(this.view, SLOT_OPTION, option | 0);
    const nextSeq = Atomics.add(this.view, SLOT_SEQ, 1) + 1;
    Atomics.notify(this.view, SLOT_SEQ);
    return nextSeq;
  }

  /** Current published cancellation sequence number (`0` before any cancel). */
  currentSeq(): number {
    return Atomics.load(this.view, SLOT_SEQ);
  }

  /** Last sequence number acknowledged by the Worker (`0` initially). */
  acknowledgedSeq(): number {
    return Atomics.load(this.view, SLOT_ACK_SEQ);
  }

  /** Non-consuming check whether an unacknowledged cancellation applies to `targetDbHandle`. */
  hasPending(targetDbHandle = 0): boolean {
    const seq = Atomics.load(this.view, SLOT_SEQ);
    const ack = Atomics.load(this.view, SLOT_ACK_SEQ);
    if (seq <= ack) return false;
    const target = Atomics.load(this.view, SLOT_DB_HANDLE);
    return target === 0 || targetDbHandle === 0 || target === targetDbHandle;
  }

  /**
   * Atomically consume a pending cancellation signal matching `targetDbHandle`
   * (`0` matches any attachment).
   */
  consumePending(targetDbHandle = 0): PendingCancelSignal {
    const seq = Atomics.load(this.view, SLOT_SEQ);
    const ack = Atomics.load(this.view, SLOT_ACK_SEQ);
    if (seq <= ack) {
      return { cancelled: false, seq, dbHandle: 0, option: 0 };
    }
    const dbHandle = Atomics.load(this.view, SLOT_DB_HANDLE);
    const option = Atomics.load(this.view, SLOT_OPTION) || 3;
    if (dbHandle !== 0 && targetDbHandle !== 0 && dbHandle !== targetDbHandle) {
      return { cancelled: false, seq, dbHandle, option };
    }
    const prev = Atomics.compareExchange(this.view, SLOT_ACK_SEQ, ack, seq);
    if (prev !== ack) {
      return { cancelled: false, seq, dbHandle, option };
    }
    return { cancelled: true, seq, dbHandle, option };
  }

  /** Acknowledge all currently published signals without firing an error. */
  clearPending(): void {
    const seq = Atomics.load(this.view, SLOT_SEQ);
    Atomics.store(this.view, SLOT_ACK_SEQ, seq);
  }
}
