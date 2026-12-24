/**
 * worker-protocol.ts – the messages exchanged with the engine Worker.
 *
 * Shared by both ends so the request and response shapes cannot drift apart.
 * Every request carries an `id`; the reply quotes it, which is what lets
 * several calls be in flight at once.
 */

import type { Row, QueryResult, DatabaseInfo, SweepResult } from '../types';
import type { EngineHandle, BinaryResultPayload } from './engine-transport';
import type { EnginePipelineStepResponse } from '../pipeline';

/** Operations the Worker understands.  One per EngineTransport method. */
export type EngineOp =
  | 'init'
  | 'bindCancelBuffer'
  | 'loadIcuLocaleData'
  | 'createDatabase'
  | 'attachDatabase'
  | 'detachDatabase'
  | 'execute'
  | 'executeBatch'
  | 'query'
  | 'queryBinary'
  | 'cursorOpen'
  | 'cursorFetch'
  | 'cursorFetchBinary'
  | 'cursorClose'
  | 'blobCreate'
  | 'blobPutSegment'
  | 'blobOpenId'
  | 'blobOpenQuery'
  | 'blobGetSegment'
  | 'blobClose'
  | 'describe'
  | 'explain'
  | 'databaseInfo'
  | 'sweep'
  | 'setReplicaMode'
  | 'replicateChangelog'
  | 'prepare'
  | 'stmtClose'
  | 'stmtSetTimeout'
  | 'cancelOperation'
  | 'executeStmt'
  | 'executeBatchStmt'
  | 'queryStmt'
  | 'queryStmtBinary'
  | 'cursorOpenStmt'
  | 'pipeline'
  | 'setSharedReads'
  | 'startTransaction'
  | 'commit'
  | 'rollback'
  | 'mkdir'
  | 'exists'
  | 'readFile'
  | 'writeFile'
  | 'fileSize'
  | 'readFileChunk'
  | 'writeFileChunk'
  | 'unlink'
  | 'mountOpfs'
  | 'eventsSubscribe'
  | 'eventsPoll'
  | 'eventsCancel';

/** A call from the main thread to the Worker. */
export interface EngineRequest {
  id: number;
  op: EngineOp;
  args: unknown[];
}

/** The Worker's reply.  Exactly one of `result` / `error` is meaningful. */
export interface EngineResponse {
  id: number;
  ok: boolean;
  /** Present when `ok`. */
  result?:
    | EngineHandle
    | number
    | boolean
    | string
    | Uint8Array
    | { blobHandle: EngineHandle; blobId: Uint8Array }
    | BinaryResultPayload
    | EnginePipelineStepResponse[]
    | QueryResult<Row>
    | DatabaseInfo
    | SweepResult
    | null;
  /**
   * Present when not `ok`.  A string rather than an Error because structured
   * cloning drops the prototype and the stack is the Worker's, not the
   * caller's — the message is the part worth keeping.
   */
  error?: string;
}

/** Sent once when the Worker's own bootstrap fails, without a request to quote. */
export interface EngineFatal {
  id: -1;
  ok: false;
  error: string;
}
