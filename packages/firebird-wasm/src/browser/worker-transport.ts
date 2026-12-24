/**
 * worker-transport.ts – reaches the engine running in a Web Worker.
 *
 * Browsers have to use this.  The build uses pthreads, Firebird blocks on
 * mutexes while opening a database, and a browser main thread is not allowed
 * to block, so calling the engine from a page deadlocks.  Inside a Worker
 * blocking is fine.
 *
 * The Worker also owns Emscripten's filesystem, which is why the filesystem
 * operations are part of the transport rather than being done by the caller.
 */

import type {
  Row,
  QueryResult,
  QueryDescription,
  DatabaseInfo,
  SweepResult,
  FieldInfo,
  QueryParams,
  RowMode,
  TransactionOptions,
} from '../types';
import type {
  EngineHandle,
  EngineTransport,
  BinaryResultPayload,
} from './engine-transport';
import {
  decodeBinaryResultPayload,
  encodeBinaryResultSet,
  isBinaryResultPayload,
} from './binary-result';
import {
  encodeWireParamRows,
  encodeWireParams,
  isWireParamRowsBuffer,
  isWireParamsBuffer,
} from './wire-params';
import type {
  EnginePipelineStepRequest,
  EnginePipelineStepResponse,
  EnginePipelineWireOptions,
} from '../pipeline';
import type { EngineOp, EngineRequest, EngineResponse } from './worker-protocol';
import {
  SharedCancelChannel,
  createWorkerCancelError,
  isCancellableExecutionOp,
} from './cancel-channel';

/** Options accepted by {@link WorkerTransport}. */
export interface WorkerTransportOptions {
  /**
   * How long to wait for a single call before rejecting, in milliseconds.
   *
   * Creating a database is slow — the engine writes the whole system
   * catalogue — so this is generous by default.  Without a timeout a Worker
   * that dies mid-call would leave the caller waiting forever.
   *
   * @default 120000
   */
  timeoutMs?: number;
  /**
   * Enable the 16-byte `SharedArrayBuffer` (`Atomics`) out-of-band cancellation
   * channel when `SharedArrayBuffer` is available (`M42`).
   * @default true
   */
  useSharedCancelChannel?: boolean;
  /**
   * Invoked synchronously whenever a wedged Worker is preemptively terminated
   * and replaced using the `() => Worker` factory during `cancelOperation()`.
   */
  onWorkerRespawned?: () => void;
}

const DEFAULT_TIMEOUT_MS = 120_000;

interface Pending {
  op: EngineOp;
  resolve: (value: never) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Forwards {@link EngineTransport} calls to a Worker over `postMessage`.
 *
 * When constructed with a Worker factory (`() => new Worker(...)`), calling
 * `cancelOperation()` while an execution op is wedged inside synchronous WASM
 * preemptively terminates the blocked Worker and spawns a fresh replacement.
 *
 * @example
 * ```ts
 * const db = new FirebirdBrowser('mydb', {
 *   worker: () => new Worker('/firebird-engine-worker.js'),
 * });
 * ```
 */
export class WorkerTransport implements EngineTransport {
  private worker: Worker;
  private readonly workerFactory: (() => Worker) | null;
  private readonly timeoutMs: number;
  private readonly onWorkerRespawned?: () => void;
  private readonly cancelChannel: SharedCancelChannel | null;
  private readonly pending = new Map<number, Pending>();
  private readonly shapes = new Map<number, readonly FieldInfo[]>();
  private nextId = 1;
  private failure: Error | null = null;
  private disposed = false;
  private respawns = 0;

  constructor(
    workerOrFactory: Worker | (() => Worker),
    options: WorkerTransportOptions = {},
  ) {
    this.workerFactory =
      typeof workerOrFactory === 'function' ? workerOrFactory : null;
    this.worker = this.workerFactory ? this.workerFactory() : (workerOrFactory as Worker);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onWorkerRespawned = options.onWorkerRespawned;
    this.cancelChannel =
      options.useSharedCancelChannel === false
        ? null
        : SharedCancelChannel.createIfSupported();

    this.worker.addEventListener('message', this.onMessage);
    this.worker.addEventListener('error', this.onError);
  }

  /** `true` when constructed with a `() => Worker` factory that enables preemptive termination & respawn (`M42`). */
  get supportsRespawn(): boolean {
    return this.workerFactory !== null;
  }

  /** `true` when an out-of-band `SharedArrayBuffer` (`Atomics`) cancel channel is active (`M42`). */
  get hasSharedCancelChannel(): boolean {
    return this.cancelChannel !== null;
  }

  /** Number of times this transport preemptively terminated and respawned its engine Worker (`M42`). */
  get respawnCount(): number {
    return this.respawns;
  }

  /** Underlying `SharedCancelChannel` (or `null` when `SharedArrayBuffer` is unavailable). */
  getCancelChannel(): SharedCancelChannel | null {
    return this.cancelChannel;
  }

  private readonly onMessage = (event: MessageEvent<EngineResponse>): void => {
    const data = event.data;

    // id -1 is the Worker reporting that its own bootstrap failed; there is no
    // request to answer, so fail everything outstanding and everything later.
    if (data.id === -1) {
      this.fail(new Error(data.error ?? 'engine worker failed to start'));
      return;
    }

    const entry = this.pending.get(data.id);
    if (!entry) return; // already timed out, or a stray reply

    this.pending.delete(data.id);
    clearTimeout(entry.timer);

    if (data.ok) {
      entry.resolve(data.result as never);
    } else {
      entry.reject(new Error(data.error ?? 'engine worker returned an error'));
    }
  };

  private readonly onError = (event: ErrorEvent): void => {
    this.fail(new Error(`engine worker error: ${event.message}`));
  };

  /** Reject everything outstanding and refuse further calls. */
  private fail(error: Error): void {
    this.failure = error;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private call<T>(op: EngineOp, ...args: unknown[]): Promise<T> {
    return this.callWithTransfer<T>([], op, ...args);
  }

  private callWithTransfer<T>(
    transfer: Transferable[],
    op: EngineOp,
    ...args: unknown[]
  ): Promise<T> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }

    const id = this.nextId++;
    const request: EngineRequest = { id, op, args };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`engine worker timed out after ${this.timeoutMs}ms: ${op}`));
      }, this.timeoutMs);

      this.pending.set(id, {
        op,
        resolve: resolve as (value: never) => void,
        reject,
        timer,
      });

      if (transfer.length > 0) {
        this.worker.postMessage(request, transfer);
      } else {
        this.worker.postMessage(request);
      }
    });
  }

  init(): Promise<void> {
    if (this.cancelChannel) {
      this.cancelChannel.clearPending();
      return this.call<void>('init', this.cancelChannel.buffer);
    }
    return this.call<void>('init');
  }

  /** Explicitly bind (or re-bind) the `SharedCancelChannel` buffer on the Worker (`M42`). */
  bindCancelChannel(): Promise<boolean> {
    if (!this.cancelChannel) return Promise.resolve(false);
    this.cancelChannel.clearPending();
    return this.call<boolean>('bindCancelBuffer', this.cancelChannel.buffer);
  }

  createDatabase(path: string): Promise<EngineHandle> {
    return this.call<EngineHandle>('createDatabase', path);
  }

  attachDatabase(path: string): Promise<EngineHandle> {
    return this.call<EngineHandle>('attachDatabase', path);
  }

  detachDatabase(dbHandle: EngineHandle): Promise<void> {
    return this.call<void>('detachDatabase', dbHandle);
  }

  private packParamsForTransfer(
    params: QueryParams | Uint8Array | undefined,
  ): { wire: QueryParams | Uint8Array; transfer: Transferable[] } {
    if (!params) return { wire: [], transfer: [] };
    if (isWireParamsBuffer(params)) {
      const copy = params.slice();
      return { wire: copy, transfer: [copy.buffer] };
    }
    if (params.length === 0) return { wire: [], transfer: [] };
    const wire = encodeWireParams(params);
    return { wire, transfer: [wire.buffer] };
  }

  private packRowsForTransfer(
    rows: QueryParams[] | Uint8Array,
  ): { wire: QueryParams[] | Uint8Array; transfer: Transferable[] } {
    if (isWireParamRowsBuffer(rows)) {
      const copy = rows.slice();
      return { wire: copy, transfer: [copy.buffer] };
    }
    if (rows.length === 0) return { wire: [], transfer: [] };
    const wire = encodeWireParamRows(rows);
    return { wire, transfer: [wire.buffer] };
  }

  execute(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    sql: string,
    params: QueryParams | Uint8Array = [],
  ): Promise<number> {
    const { wire, transfer } = this.packParamsForTransfer(params);
    return this.callWithTransfer<number>(transfer, 'execute', dbHandle, txHandle, sql, wire);
  }

  executeBatch(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    sql: string,
    rows: QueryParams[] | Uint8Array,
  ): Promise<number> {
    const { wire, transfer } = this.packRowsForTransfer(rows);
    return this.callWithTransfer<number>(transfer, 'executeBatch', dbHandle, txHandle, sql, wire);
  }

  private normalizeBinaryPayload(
    raw: BinaryResultPayload | QueryResult<unknown[]>,
  ): BinaryResultPayload {
    if (isBinaryResultPayload(raw)) {
      if (typeof raw.shapeId === 'number') {
        if (raw.shapeFields) {
          if (this.shapes.size >= 256) this.shapes.clear();
          this.shapes.set(raw.shapeId, raw.shapeFields);
          return raw;
        }
        const cached = this.shapes.get(raw.shapeId);
        return cached ? { ...raw, shapeFields: cached } : raw;
      }
      return raw;
    }
    return {
      binaryResult: encodeBinaryResultSet(raw, { rowMode: 'array' }),
    };
  }

  async query<T = Row>(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    sql: string,
    params: QueryParams | Uint8Array = [],
    rowMode: RowMode = 'object',
    binaryBlobs = false,
  ): Promise<QueryResult<T>> {
    // The Worker transfers the raw "FBR\x01" binary result ArrayBuffer across
    // postMessage and this thread decodes rows directly into `rowMode`.
    const { wire, transfer } = this.packParamsForTransfer(params);
    const raw = await this.callWithTransfer<BinaryResultPayload | QueryResult<T>>(
      transfer,
      'query',
      dbHandle,
      txHandle,
      sql,
      wire,
      rowMode,
      binaryBlobs,
    );
    return decodeBinaryResultPayload<T>(
      raw,
      rowMode,
      binaryBlobs,
      this.shapes,
    );
  }

  async queryBinary(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    sql: string,
    params: QueryParams | Uint8Array = [],
    binaryBlobs = false,
  ): Promise<BinaryResultPayload> {
    const { wire, transfer } = this.packParamsForTransfer(params);
    const raw = await this.callWithTransfer<BinaryResultPayload | QueryResult<unknown[]>>(
      transfer,
      'queryBinary',
      dbHandle,
      txHandle,
      sql,
      wire,
      binaryBlobs,
    );
    return this.normalizeBinaryPayload(raw);
  }

  cursorOpen(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    sql: string,
    params: QueryParams | Uint8Array = [],
  ): Promise<EngineHandle> {
    const { wire, transfer } = this.packParamsForTransfer(params);
    return this.callWithTransfer<EngineHandle>(
      transfer,
      'cursorOpen',
      dbHandle,
      txHandle,
      sql,
      wire,
    );
  }

  async cursorFetch<T = Row>(
    cursorHandle: EngineHandle,
    batchSize: number,
    rowMode: RowMode = 'object',
    binaryBlobs = false,
  ): Promise<QueryResult<T>> {
    const raw = await this.call<BinaryResultPayload | QueryResult<T>>(
      'cursorFetch',
      cursorHandle,
      batchSize,
      rowMode,
      binaryBlobs,
    );
    return decodeBinaryResultPayload<T>(
      raw,
      rowMode,
      binaryBlobs,
      this.shapes,
    );
  }

  async cursorFetchBinary(
    cursorHandle: EngineHandle,
    batchSize: number,
    binaryBlobs = false,
  ): Promise<BinaryResultPayload> {
    const raw = await this.call<BinaryResultPayload | QueryResult<unknown[]>>(
      'cursorFetchBinary',
      cursorHandle,
      batchSize,
      binaryBlobs,
    );
    return this.normalizeBinaryPayload(raw);
  }

  cursorClose(cursorHandle: EngineHandle): Promise<void> {
    return this.call<void>('cursorClose', cursorHandle);
  }

  blobCreate(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
  ): Promise<{ blobHandle: EngineHandle; blobId: Uint8Array }> {
    return this.call<{ blobHandle: EngineHandle; blobId: Uint8Array }>(
      'blobCreate',
      dbHandle,
      txHandle,
    );
  }

  blobPutSegment(blobHandle: EngineHandle, segment: Uint8Array): Promise<void> {
    return this.call<void>('blobPutSegment', blobHandle, segment);
  }

  blobOpenId(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    blobId: Uint8Array,
  ): Promise<EngineHandle> {
    return this.call<EngineHandle>('blobOpenId', dbHandle, txHandle, blobId);
  }

  blobOpenQuery(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    sql: string,
    params: QueryParams = [],
    colIndex = 0,
  ): Promise<EngineHandle> {
    return this.call<EngineHandle>(
      'blobOpenQuery',
      dbHandle,
      txHandle,
      sql,
      params,
      colIndex,
    );
  }

  blobGetSegment(
    blobHandle: EngineHandle,
    maxLength: number,
  ): Promise<Uint8Array | null> {
    return this.call<Uint8Array | null>(
      'blobGetSegment',
      blobHandle,
      maxLength,
    );
  }

  blobClose(blobHandle: EngineHandle, cancel = false): Promise<Uint8Array> {
    return this.call<Uint8Array>('blobClose', blobHandle, cancel);
  }

  setSharedReads(dbHandle: EngineHandle, on: boolean): Promise<void> {
    return this.call<void>('setSharedReads', dbHandle, on);
  }

  describe(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    sql: string,
  ): Promise<QueryDescription> {
    return this.call<QueryDescription>('describe', dbHandle, txHandle, sql);
  }

  explain(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    sql: string,
    detailed = false,
  ): Promise<string> {
    return this.call<string>('explain', dbHandle, txHandle, sql, detailed);
  }

  databaseInfo(dbHandle: EngineHandle): Promise<DatabaseInfo> {
    return this.call<DatabaseInfo>('databaseInfo', dbHandle);
  }

  sweep(dbHandle: EngineHandle): Promise<SweepResult> {
    return this.call<SweepResult>('sweep', dbHandle);
  }

  setReplicaMode(
    dbHandle: EngineHandle,
    mode: 0 | 1 | 2 | 'none' | 'read_only' | 'read_write',
  ): Promise<void> {
    return this.call<void>('setReplicaMode', dbHandle, mode);
  }

  replicateChangelog(
    dbHandle: EngineHandle,
    data: Uint8Array,
    transfer = false,
  ): Promise<number> {
    const canTransfer =
      transfer &&
      data.byteOffset === 0 &&
      data.byteLength === data.buffer.byteLength &&
      (typeof SharedArrayBuffer === 'undefined' ||
        !(data.buffer instanceof SharedArrayBuffer));
    return this.callWithTransfer<number>(
      canTransfer ? [data.buffer] : [],
      'replicateChangelog',
      dbHandle,
      data,
    );
  }

  prepare(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    sql: string,
  ): Promise<QueryDescription & { handle?: EngineHandle }> {
    return this.call<QueryDescription & { handle?: EngineHandle }>(
      'prepare',
      dbHandle,
      txHandle,
      sql,
    );
  }

  stmtClose(stmtHandle: EngineHandle): Promise<void> {
    return this.call<void>('stmtClose', stmtHandle);
  }

  stmtSetTimeout(stmtHandle: EngineHandle, timeoutMs: number): Promise<void> {
    return this.call<void>('stmtSetTimeout', stmtHandle, timeoutMs);
  }

  private hasInFlightExecutionOp(): boolean {
    for (const entry of this.pending.values()) {
      if (isCancellableExecutionOp(entry.op)) return true;
    }
    return false;
  }

  private respawnWorkerForCancellation(): void {
    if (!this.workerFactory || this.disposed) return;

    const oldWorker = this.worker;
    oldWorker.removeEventListener('message', this.onMessage);
    oldWorker.removeEventListener('error', this.onError);

    const abortErr = createWorkerCancelError(
      'Operation cancelled (preemptively terminated engine Worker)',
    );
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(abortErr);
    }
    this.pending.clear();
    this.shapes.clear();
    this.failure = null;
    this.cancelChannel?.clearPending();

    oldWorker.terminate();

    this.worker = this.workerFactory();
    this.worker.addEventListener('message', this.onMessage);
    this.worker.addEventListener('error', this.onError);
    this.respawns += 1;
    this.onWorkerRespawned?.();
  }

  async cancelOperation(dbHandle: EngineHandle, option = 3): Promise<void> {
    this.cancelChannel?.requestCancel(dbHandle, option);
    if (this.workerFactory && this.hasInFlightExecutionOp()) {
      this.respawnWorkerForCancellation();
      return;
    }
    await this.call<void>('cancelOperation', dbHandle, option);
  }

  executeStmt(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    stmtHandle: EngineHandle,
    params: QueryParams | Uint8Array = [],
  ): Promise<number> {
    const { wire, transfer } = this.packParamsForTransfer(params);
    return this.callWithTransfer<number>(
      transfer,
      'executeStmt',
      dbHandle,
      txHandle,
      stmtHandle,
      wire,
    );
  }

  executeBatchStmt(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    stmtHandle: EngineHandle,
    rows: QueryParams[] | Uint8Array,
  ): Promise<number> {
    const { wire, transfer } = this.packRowsForTransfer(rows);
    return this.callWithTransfer<number>(
      transfer,
      'executeBatchStmt',
      dbHandle,
      txHandle,
      stmtHandle,
      wire,
    );
  }

  async queryStmt<T = Row>(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    stmtHandle: EngineHandle,
    params: QueryParams | Uint8Array = [],
    rowMode: RowMode = 'object',
    binaryBlobs = false,
  ): Promise<QueryResult<T>> {
    const { wire, transfer } = this.packParamsForTransfer(params);
    const raw = await this.callWithTransfer<BinaryResultPayload | QueryResult<T>>(
      transfer,
      'queryStmt',
      dbHandle,
      txHandle,
      stmtHandle,
      wire,
      rowMode,
      binaryBlobs,
    );
    return decodeBinaryResultPayload<T>(
      raw,
      rowMode,
      binaryBlobs,
      this.shapes,
    );
  }

  async queryStmtBinary(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    stmtHandle: EngineHandle,
    params: QueryParams | Uint8Array = [],
    binaryBlobs = false,
  ): Promise<BinaryResultPayload> {
    const { wire, transfer } = this.packParamsForTransfer(params);
    const raw = await this.callWithTransfer<BinaryResultPayload | QueryResult<unknown[]>>(
      transfer,
      'queryStmtBinary',
      dbHandle,
      txHandle,
      stmtHandle,
      wire,
      binaryBlobs,
    );
    return this.normalizeBinaryPayload(raw);
  }

  cursorOpenStmt(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    stmtHandle: EngineHandle,
    params: QueryParams | Uint8Array = [],
  ): Promise<EngineHandle> {
    const { wire, transfer } = this.packParamsForTransfer(params);
    return this.callWithTransfer<EngineHandle>(
      transfer,
      'cursorOpenStmt',
      dbHandle,
      txHandle,
      stmtHandle,
      wire,
    );
  }

  async pipeline(
    dbHandle: EngineHandle,
    txHandle: EngineHandle,
    steps: readonly EnginePipelineStepRequest[],
    options: EnginePipelineWireOptions = {},
  ): Promise<EnginePipelineStepResponse[]> {
    const transfer: Transferable[] = [];
    const seen = new Set<ArrayBufferLike>();
    const packedSteps: EnginePipelineStepRequest[] = steps.map((s) => {
      if (s.op === 'executeBatch') {
        const p = this.packRowsForTransfer(s.rows);
        for (const t of p.transfer) {
          const buf = t as ArrayBuffer;
          if (!seen.has(buf)) {
            seen.add(buf);
            transfer.push(buf);
          }
        }
        return {
          op: 'executeBatch',
          sql: s.sql,
          ...(s.stmtHandle !== undefined ? { stmtHandle: s.stmtHandle } : {}),
          rows: p.wire,
        };
      }
      const p = this.packParamsForTransfer(s.params);
      for (const t of p.transfer) {
        const buf = t as ArrayBuffer;
        if (!seen.has(buf)) {
          seen.add(buf);
          transfer.push(buf);
        }
      }
      return s.op === 'execute'
        ? {
            op: 'execute',
            sql: s.sql,
            ...(s.stmtHandle !== undefined ? { stmtHandle: s.stmtHandle } : {}),
            params: p.wire,
          }
        : {
            op: 'queryBinary',
            sql: s.sql,
            ...(s.stmtHandle !== undefined ? { stmtHandle: s.stmtHandle } : {}),
            params: p.wire,
            binaryBlobs: s.binaryBlobs,
          };
    });

    const raw = await this.callWithTransfer<EnginePipelineStepResponse[]>(
      transfer,
      'pipeline',
      dbHandle,
      txHandle,
      packedSteps,
      options,
    );
    return raw.map((item) =>
      item.kind === 'binary'
        ? { kind: 'binary', payload: this.normalizeBinaryPayload(item.payload) }
        : item,
    );
  }

  loadIcuLocaleData(data: Uint8Array): Promise<void> {
    return this.call<void>('loadIcuLocaleData', data);
  }

  startTransaction(
    dbHandle: EngineHandle,
    options: TransactionOptions = {},
  ): Promise<EngineHandle> {
    // Plain data, so it survives structured cloning to the Worker as-is.
    return this.call<EngineHandle>('startTransaction', dbHandle, options);
  }

  commit(txHandle: EngineHandle): Promise<void> {
    return this.call<void>('commit', txHandle);
  }

  rollback(txHandle: EngineHandle): Promise<void> {
    return this.call<void>('rollback', txHandle);
  }

  mkdir(path: string): Promise<void> {
    return this.call<void>('mkdir', path);
  }

  exists(path: string): Promise<boolean> {
    return this.call<boolean>('exists', path);
  }

  readFile(path: string): Promise<Uint8Array> {
    return this.call<Uint8Array>('readFile', path);
  }

  writeFile(path: string, data: Uint8Array, transfer = false): Promise<void> {
    const canTransfer =
      transfer &&
      data.byteOffset === 0 &&
      data.byteLength === data.buffer.byteLength &&
      (typeof SharedArrayBuffer === 'undefined' ||
        !(data.buffer instanceof SharedArrayBuffer));
    return this.callWithTransfer<void>(
      canTransfer ? [data.buffer] : [],
      'writeFile',
      path,
      data,
    );
  }

  fileSize(path: string): Promise<number> {
    return this.call<number>('fileSize', path);
  }

  readFileChunk(
    path: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    return this.call<Uint8Array>('readFileChunk', path, offset, length);
  }

  writeFileChunk(
    path: string,
    data: Uint8Array,
    offset: number,
    truncate = false,
    transfer = false,
  ): Promise<void> {
    const canTransfer =
      transfer &&
      data.byteOffset === 0 &&
      data.byteLength === data.buffer.byteLength &&
      (typeof SharedArrayBuffer === 'undefined' ||
        !(data.buffer instanceof SharedArrayBuffer));
    return this.callWithTransfer<void>(
      canTransfer ? [data.buffer] : [],
      'writeFileChunk',
      path,
      data,
      offset,
      truncate,
    );
  }

  unlink(path: string): Promise<void> {
    return this.call<void>('unlink', path);
  }

  eventsSubscribe(dbHandle: EngineHandle, names: string[]): Promise<number> {
    return this.call<number>('eventsSubscribe', dbHandle, names);
  }

  eventsPoll(subscription: number): Promise<Record<string, number>> {
    return this.call<Record<string, number>>('eventsPoll', subscription);
  }

  eventsCancel(subscription: number): Promise<void> {
    return this.call<void>('eventsCancel', subscription);
  }

  mountOpfs(dbName: string): Promise<string> {
    // The mount happens on the far side; only the resulting path comes back.
    return this.call<string>('mountOpfs', dbName);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.worker.removeEventListener('message', this.onMessage);
    this.worker.removeEventListener('error', this.onError);
    this.fail(new Error('engine worker disposed'));
    this.shapes.clear();
    this.worker.terminate();
  }
}
