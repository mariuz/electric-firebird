/**
 * Local-First Sync, Per-Column HLC CRDTs & Zero AST Subscriptions Example
 *
 * Run from repo root (or this folder):
 *   node examples/local-first-sync/index.mjs
 */

import {
  createHlcColumnCrdt,
  createZeroQuerySync,
  openDatabase,
  syncDatabases,
} from 'firebird-wasm/browser';

// 1. Open two isolated WASM databases and keep `TASKS` synchronized bidirectionally
const primary = await openDatabase('memory://demo-primary');
const replica = await openDatabase('memory://demo-replica');

await primary.execute(`
  CREATE TABLE TASKS (
    ID INT NOT NULL PRIMARY KEY,
    PROJECT VARCHAR(32) NOT NULL,
    TITLE VARCHAR(120) NOT NULL,
    ASSIGNEE VARCHAR(64) NOT NULL,
    PRIORITY INT NOT NULL
  )
`);
await primary.execute(
  "INSERT INTO TASKS VALUES (1, 'engine', 'Ship dual ESM+CJS build', 'unassigned', 2)",
);

const sync = await syncDatabases(primary, replica, {
  tables: ['TASKS'],
  direction: 'bidirectional',
});

console.log('1. Bootstrapped replica rows via syncDatabases():');
console.log('  ', (await replica.query('SELECT * FROM TASKS')).rows);

// 2. Concurrent offline edits to DISJOINT columns of Row #1 merge without conflict
const crdtA = await createHlcColumnCrdt(primary, { nodeId: 'laptop-tab' });
const crdtB = await createHlcColumnCrdt(replica, { nodeId: 'mobile-pwa' });

// Laptop renames TITLE while offline; Mobile assigns ASSIGNEE & bumps PRIORITY while offline
const patchFromA = await crdtA.applyLocalPatch('TASKS', 'ID', 1, {
  TITLE: 'Ship v0.30.0 dual ESM+CJS package',
});
const patchFromB = await crdtB.applyLocalPatch('TASKS', 'ID', 1, {
  ASSIGNEE: 'alice',
  PRIORITY: 5,
});

await crdtA.mergeRemoteMutation(patchFromB);
await crdtB.mergeRemoteMutation(patchFromA);

console.log('\n2. Converged Row #1 after offline disjoint-column HLC CRDT merge:');
console.log('   primary:', (await primary.query('SELECT * FROM TASKS WHERE ID = 1')).rows[0]);
console.log('   replica:', (await replica.query('SELECT * FROM TASKS WHERE ID = 1')).rows[0]);

// 3. Zero-style dynamic Query-Driven AST Sync with reference-counted TTL eviction
const zero = await createZeroQuerySync(replica, { defaultTtlMs: 500 });
const upstreamRows = [
  { ID: 10, PROJECT: 'docs', TITLE: 'Capability matrix', ASSIGNEE: 'bob', PRIORITY: 2 },
  { ID: 11, PROJECT: 'docs', TITLE: 'Benchmark report', ASSIGNEE: 'alice', PRIORITY: 5 },
];

const docsSub = await zero.subscribeQuery(
  {
    table: 'TASKS',
    pkColumn: 'ID',
    where: [{ column: 'PROJECT', op: '=', value: 'docs' }],
    ttlMs: 500,
  },
  async () => upstreamRows,
  { nowMs: 1_000 },
);
const highPrioSub = await zero.subscribeQuery(
  {
    table: 'TASKS',
    pkColumn: 'ID',
    where: [{ column: 'PRIORITY', op: '>=', value: 5 }],
    ttlMs: 60_000,
  },
  async () => upstreamRows.filter((r) => r.PRIORITY >= 5),
  { nowMs: 1_000 },
);

console.log('\n3. Hydrated Zero AST query (`PROJECT = docs`):', (await docsSub.getRows()).length, 'rows');

// Unmount `docsSub`; Row #10 expires while Row #11 stays pinned by `highPrioSub`!
await docsSub.unsubscribe(1_000);
const eviction = await zero.evictExpiredQueries(2_000);
console.log('   TTL Eviction report:', eviction);

await highPrioSub.unsubscribe(2_000);
await sync.stop();
await replica.close();
await primary.close();
