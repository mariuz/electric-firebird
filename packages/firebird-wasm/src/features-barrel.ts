/**
 * features-barrel.ts – Shared Browser & Node Universal Feature Barrel (`M26`–`M32`).
 *
 * Keeps `src/index.ts` and `src/browser/index.ts` strictly `< 1,000` lines while
 * ensuring 100% browser-safe exports (zero `node:*` runtime imports).
 */

export * from './rag-cache';
export * from './data-seeder';
export * from './mcp-server';
export * from './rag-ingester';
export * from './otel-metrics';
export * from './encrypted-backup';
export * from './job-queue';
export * from './knowledge-graph';
export * from './online-migrator';
export * from './workload-advisor';
export * from './timeseries';
export * from './spatial';
export * from './cdc-sink';
export * from './edge-gateway';
export * from './temporal-table';
export * from './event-store';
export * from './auto-api-gateway';
export * from './federation';
export * from './jsonb-gin';
export * from './trigram';
export * from './prisma';
export {
  WASM_SHAPE_CHANGES_TABLE,
  WASM_SHAPE_META_TABLE,
  computeElectricCursor,
  computeShapeEtag,
  createWasmShapeServer,
  type WasmShapeDatabase,
  type WasmShapeServer,
  type WasmShapeServerOptions,
} from './electric-server/wasm-shape-server';
export * from './tanstack-db';
export * from './ivm';
export * from './pgwire/protocol';
export * from './pgwire/copy-catalog';
export * from './electric-proxy';
export * from './age-graph';
export * from './crdt-doc';
export * from './parquet';
export * from './rls-policy';
export * from './distributed-tx';
export * from './pgwire/pubsub-replication';
export * from './iceberg';
export * from './ltree-range';
export * from './searchable-encryption';
export * from './typeorm';
export * from './electric-ingest';
export * from './cow-branch';
export * from './pgwire/scram-pool';
export * from './vector/sparse-colbert-pq';
export * from './olap-sketches';
export * from './sequelize';
export * from './electric-multishape-barrier';
export * from './delta-lake';
export * from './analytical-sql';
export * from './partition-manager';
export * from './agent-memory';
export * from './arrow-flight';
export * from './mikro-orm';
export * from './sync-buckets';
export * from './roaring-asof';
export * from './data-privacy';
export * from './vector/halfvec-diskann';
export * from './foreign-data-wrapper';
export * from './knex';
export * from './zero-hlc-sync';
export * from './zonemap-cep';
export * from './dbos-zanzibar';
export * from './vector/rabitq-graphrag';
export * from './pg-graphql';
export * from './replicache';
export {
  CANCEL_CHANNEL_BYTES,
  SharedCancelChannel,
  createWorkerCancelError,
  isCancellableExecutionOp,
  type PendingCancelSignal,
} from './browser/cancel-channel';
export {
  parseFirebirdGuidBytes,
  formatFirebirdGuidBytes,
  generateFirebirdGuidBytes,
  findBytesInHeaderPage,
  refreshOdsHeaderGuid,
  getDatabaseTemplateCacheStats,
  clearDatabaseTemplateCache,
  type DatabaseTemplateCacheStats,
} from './browser/template-cache';
