# API Reference

This page documents every public symbol exported by the `firebird-wasm` package.

---

## `firebird-wasm` (Node.js entry point)

```ts
import {
  openDatabase,
  FirebirdLite,
  FirebirdTransaction,
  FirebirdError,
  isFirebirdError,
  parseFirebirdError,
  toFirebirdError,
  syncDatabases,
} from 'firebird-wasm';
```

---

### `openDatabase(uri, options?)` & `FirebirdDatabase`

Isomorphic async factory exported from both `firebird-wasm` and `firebird-wasm/browser`. Parses storage scheme URIs (`memory://name`, `opfs://name`, `idb://name`, bare browser store names, or Node.js `.fdb` / `host:/path/to/db.fdb` paths) and returns an initialized `FirebirdDatabase` supporting `execute()` (`{ affectedRows, changes }`), `syncWith()`, and Explicit Resource Management (`await using db = await openDatabase(...)`):

```ts
function openDatabase(uri: string, options?: OpenDatabaseOptions): Promise<FirebirdDatabase>

interface UnifiedExecuteResult {
  affectedRows: number;
  changes: number;
}
```

```ts
await using db = await openDatabase('memory://app');
await db.execute('CREATE TABLE todos (id INT NOT NULL PRIMARY KEY, title VARCHAR(100))');
const { affectedRows } = await db.execute('INSERT INTO todos VALUES (?, ?)', [1, 'Ship M18']);
```

---

### `FirebirdLite`

A PGlite-style wrapper around the Firebird embedded engine for Node.js.

```ts
class FirebirdLite {
  constructor(dbPath: string, options?: FirebirdLiteOptions)

  exec(sql: string | SqlFragment, params?: QueryParams, options?: StatementExecutionOptions): Promise<void>
  execute(sql: string | SqlFragment, params?: QueryParams, options?: StatementExecutionOptions): Promise<UnifiedExecuteResult>
  execBatch(sql: string, rows: QueryParams[]): Promise<void>
  query<T extends Row = Row>(sql: SqlFragment, options?: QueryOptions): Promise<QueryResult<T>>
  query<T extends Row = Row>(
    sql: string,
    params?: QueryParams,
    options?: QueryOptions,
  ): Promise<QueryResult<T>>
  queryStream<T extends Row = Row>(
    sql: string | SqlFragment,
    params?: QueryParams | QueryStreamOptions,
    options?: QueryStreamOptions,
  ): AsyncIterableIterator<QueryResult<T>>
  prepare(sql: string | SqlFragment): Promise<PreparedStatement>
  transaction<T>(
    fn: (tx: FirebirdTransaction) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>
  describeQuery(sql: string | SqlFragment): Promise<QueryDescription>
  explain(sql: string | SqlFragment, options?: ExplainOptions): Promise<string>
  databaseInfo(): Promise<DatabaseInfo>
  sweep(): Promise<SweepResult>
  introspect(options?: IntrospectOptions): Promise<SchemaIntrospection>
  migrate(migrations: readonly Migration[], options?: MigrateOptions): Promise<MigrateResult>
  registerFunction(name: string, options: RegisterFunctionOptions, fn: JsFunctionHandler): Promise<RegisteredRoutine>
  unregisterFunction(name: string): Promise<void>
  registerProcedure(name: string, options: RegisterProcedureOptions, fn: JsProcedureHandler): Promise<RegisteredRoutine>
  unregisterProcedure(name: string): Promise<void>
  createBlobStream(options?: BlobStreamOptions): Promise<BlobWritableStream>
  openBlobStream(sqlOrHandle: string | SqlFragment | BlobHandle, params?: QueryParams | BlobStreamOptions, options?: BlobStreamOptions): Promise<ReadableStream<Uint8Array>>
  copyFromStream(tableName: string, stream: ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string>, options?: CopyFromOptions): Promise<CopyResult>
  copyToStream(tableOrQuery: string | SqlFragment, params?: QueryParams | CopyToOptions, options?: CopyToOptions): ReadableStream<Uint8Array>
  snapshot(options?: SnapshotOptions | string): Promise<DatabaseSnapshot>
  restoreSnapshot(snapshotOrId: DatabaseSnapshot | string): Promise<void>
  listSnapshots(): DatabaseSnapshotInfo[]
  deleteSnapshot(snapshotOrId: DatabaseSnapshot | string): boolean
  exportDiff(baseSnapshotOrId: SnapshotOrImageInput, targetSnapshotOrId?: SnapshotOrImageInput, options?: PageDiffOptions): Promise<Uint8Array>
  applyDiff(diffBytes: Uint8Array | ArrayBufferLike, options?: ApplyPageDiffOptions): Promise<void>
  dumpDataDir(): Promise<Uint8Array>
  dumpDataStream(options?: DataStreamOptions): ReadableStream<Uint8Array>
  loadDataStream(stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, options?: DataStreamOptions): Promise<void>
  onQuery(listener: QueryProfileListener): () => void
  monitorStats(): Promise<MonitorStats>
  resetMonitorStats(): void
  cancelOperation(): Promise<void>
  syncWith(peer: FirebirdDatabase | string | WebSocketLike, options?: SyncWithOptions): Promise<SyncHandle>
  [Symbol.asyncDispose](): Promise<void>
  close(): Promise<void>
}
```

#### `new FirebirdLite(dbPath, options?)`

Create a new database handle.  The connection is opened lazily on the first
call to `exec()`, `query()`, or `transaction()`.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `dbPath` | `string` | — | Database path.  For a Firebird server use `host:/path/to/db.fdb`.  For embedded mode use an absolute file path, e.g. `/tmp/my.fdb`. |
| `options.username` | `string` | `'SYSDBA'` | Firebird user name. |
| `options.password` | `string` | — | Firebird user password. |
| `options.libraryPath` | `string` | system default | Override the path to `libfbclient.so` / `fbclient.dll`. |
| `options.charset` | `string` | — | Character set for `NONE`-charset columns (passed as `charSetForNONE`). |
| `options.sharedReads` | `boolean` | `false` | Run `query()` calls that are a `SELECT` in one read-only transaction kept open across consecutive reads. See [shared reads](#reads-can-share-a-transaction-opt-in). |
| `options.statementCache` | `number` | `0` | Keep this many prepared statements by their SQL text. See below. |

If the database file does not exist it is created automatically.

**Kept statements (opt-in).** `statementCache: 64` keeps the connection's last
64 prepared statements by their SQL text, so a statement sent again skips the
prepare, a round trip to the server: against a local Firebird 3 server a
primary-key `SELECT` went from 1.3–2.1 to 1.0–1.1 ms, an `UPDATE` through
`exec()` from 2.2–2.3 to 1.6–1.9 ms (and the `SELECT` to 0.25–0.43 ms with
`sharedReads` too). Only `SELECT`, `INSERT`, `UPDATE`, `DELETE` and
`EXECUTE PROCEDURE` / `EXECUTE BLOCK` are kept; DDL run through this
connection empties the cache first, a statement whose execution fails is
dropped, and two concurrent calls with the same text never share one. It is
off by default, unlike the browser engine's, because a server has other
connections, and they feel what this one keeps: another connection's
`DROP TABLE` of a table a kept statement reads waits until the statement is
released, and a kept statement goes on running a procedure's old body after
another connection alters it. Turn it on where this process is the only one
changing the schema while it runs.

#### `db.exec(sql, params?)`

Execute a DDL or DML statement in its own auto-committed transaction.  Returns
`Promise<void>`.

```ts
await db.exec('CREATE TABLE items (id INTEGER, name VARCHAR(100))');
await db.exec("INSERT INTO items VALUES (1, 'hello')");
await db.exec(sql`INSERT INTO items VALUES (${2}, ${'world'})`);
```

#### `db.execBatch(sql, rows)`

Execute one DML statement once per row of parameters, prepared once, in a
single transaction: either every row is applied or none is.  Returns
`Promise<void>`.

```ts
await db.execBatch('INSERT INTO items VALUES (?, ?)', [
  [1, 'hello'],
  [2, 'world'],
]);
```

`sql` is a single statement, not a script, and each row is a `QueryParams`
array of the statement's arity.  A failing row rejects with the engine's error
and the row's index.  In the browser the whole batch crosses to the engine in
one call and runs as one request inside it (Firebird's `IBatch`), which is
what makes it faster than a loop of `exec()`: 5,000 rows of
five columns take 45 ms as a batch against 130 ms as one statement per row
inside one transaction and 300 ms with a transaction each.

On Node the driver has no `IBatch` to call, so `FirebirdLite` packs the rows
into `EXECUTE BLOCK`s of up to 200 rows, each repeating the statement with its
parameters declared as the types the driver binds: one round trip per block
instead of one per row. Against a local Firebird 3 server, three columns went
from 152–174 to 18–35 µs a row. A `BLOB` value still costs a round trip of its
own, so rows with one gain less (504–585 to 245–319 µs with a text blob among
ten columns). It applies to `INSERT`, `UPDATE`, `DELETE` and
`EXECUTE PROCEDURE` without `RETURNING`; anything else, or a parameter with no
type to declare, runs one execute per row as before. A block that will not
prepare (a statement touching several tables uses more of the engine's 256
contexts per row) is halved until it does, and a block that fails runs its
rows one by one, so the error is the failing row's own.

#### `db.query<T>(sql, params?, options?)`

Execute a (parameterised) SQL statement and return the result.

```ts
const result = await db.query<{ ID: number; NAME: string }>(
  'SELECT id, name FROM items WHERE id = ?',
  [1],
);
// result.rows  → [{ ID: 1, NAME: 'hello' }]
// result.fields → [{ name: 'ID' }, { name: 'NAME' }]
```

Row keys are column names (or aliases) as Firebird reports them: an unquoted
name folds to upper case (`SELECT name` gives `NAME`), a quoted alias keeps
its case (`SELECT name AS "name"` gives `name`).

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `sql` | `string \| SqlFragment` | — | SQL statement, or a [`` sql`…` ``](#the-sql-template-tag) fragment. |
| `params` | `QueryParams` | `[]` | Positional bind parameters (`?` placeholders). |
| `options.rowMode` | `'object' \| 'array'` | `'object'` | Shape of each row — see [`rowMode`](#rowmode). |
| `options.isolationLevel` | `IsolationLevel` | engine default | Transaction isolation. |
| `options.readOnly` | `boolean` | `false` | Open a read-only transaction. |

Returns `Promise<QueryResult<T>>`.

Given a fragment, `options` moves into the second slot — the fragment already
carries its parameters, so there is nothing for that argument to hold:

```ts
await db.query(sql`SELECT * FROM items WHERE id = ${1}`, { readOnly: true });
```

Passing both a fragment and parameters throws, rather than binding values that
could not reach a placeholder.  So does passing a non-array where parameters
belong — `query('… WHERE id = ?', 5)` reads as though it binds `5`, and taking
it for options instead would run the statement with none.

#### `db.transaction(fn, options?)`

Run an async callback inside an explicit transaction.  The transaction is
committed on success and rolled back if `fn` throws.

```ts
await db.transaction(async (tx) => {
  await tx.exec('INSERT INTO items VALUES (?, ?)', [2, 'world']);
  const { rows } = await tx.query('SELECT COUNT(*) AS CNT FROM items');
  console.log(rows[0].CNT); // 2
});
```

Returns `Promise<T>` where `T` is the return value of `fn`.

#### `db.close()`

Disconnect from the database and release all resources.  Subsequent calls are
a no-op.  Returns `Promise<void>`.

---

### `FirebirdTransaction`

A handle to an active transaction, passed to the callback of
`FirebirdLite.transaction()`.

```ts
class FirebirdTransaction {
  exec(sql: string | SqlFragment, params?: QueryParams): Promise<void>
  execBatch(sql: string, rows: QueryParams[]): Promise<void>
  query<T extends Row = Row>(
    sql: string | SqlFragment,
    params?: QueryParams,
  ): Promise<QueryResult<T>>
}
```

#### `tx.exec(sql, params?)`

Execute a DDL or DML statement inside the active transaction.

#### `tx.execBatch(sql, rows)`

As `db.execBatch()`, inside the active transaction: the rows are committed or
rolled back with the rest of its work.

#### `tx.query<T>(sql, params?)`

Execute a SELECT statement inside the active transaction and return rows.

---

## `describeQuery(sql)`

What a statement *is*, without running it.

```ts
const shape = await db.describeQuery('SELECT id, name FROM items WHERE id = ?');
// shape.params        → [{ name: '', type: 496, typeName: 'INTEGER', … }]
// shape.fields        → [{ name: 'ID', … }, { name: 'NAME', … }]
// shape.statementType → 'SELECT'
// shape.hasResultSet  → true
```

```ts
interface QueryDescription {
  params: FieldInfo[]       // one per `?`, in positional order
  fields: FieldInfo[]       // one per result column, in positional order
  statementType: StatementKind   // 'SELECT' | 'INSERT' | 'DDL' | …
  hasResultSet: boolean
}
```

The statement is prepared and dropped, so **nothing runs** — describing an
`INSERT` inserts nothing and describing a `CREATE TABLE` creates none.
Preparing is not free (the engine parses and plans), but it is the only way to
learn a shape, and the alternative — running the statement to see what comes
back — is not one.

A `` sql`…` `` fragment is accepted; only its text decides the shape, so its
values are ignored.

Parameters are positional in Firebird and have no names, so `ParamInfo.name` is
the empty string.  They are described by type and position on **both**
`FirebirdBrowser` and `FirebirdLite`.

`statementType` is `'UNKNOWN'` for a code this library has no name for — a
future Firebird may add one, and that is no reason to fail a description that
is otherwise complete.

---

## `rowMode`

Each row is an object keyed by column name by default (upper case unless
quoted, as above).  `'array'`
gives the values in column order instead:

```ts
const { rows, fields } = await db.query('SELECT id, name FROM items', [], {
  rowMode: 'array',
});
// rows   → [[1, 'alpha'], [2, 'beta']]
// fields → [{ name: 'ID', … }, { name: 'NAME', … }]
```

Names are in `fields` either way, so nothing is lost — `row.NAME` becomes
`row[1]`.

Available per query on both backends, and on `tx.query()` inside a transaction.
The return type follows the mode: with `rowMode: 'array'` written literally in
the options, `rows` is typed `unknown[][]`.

**When it is worth it.** Less often for speed than you would expect: 1.11× on
10,000 rows, because the generated row constructor already reduced object
building to a tenth of a decode that `JSON.parse` dominates.  The real reason
is column-name collision:

```sql
SELECT a.id, b.id FROM a JOIN b …
```

Two columns, and in object mode one `ID` key — the second value wins and the
first is unreachable.  Positional rows keep both, and `fields` reports `ID`
twice so you can tell which is which.

---

## The `sql` template tag

Exported from **both** entry points.  Builds a `SqlFragment` — statement text
plus the values bound to it — which `query()` and `exec()` accept anywhere a
string works, on either backend and inside transactions.

```ts
import { sql } from 'firebird-wasm';          // or 'firebird-wasm/browser'

await db.query(sql`SELECT * FROM items WHERE id = ${id} AND name = ${name}`);
// → 'SELECT * FROM items WHERE id = ? AND name = ?', params [id, name]
```

Every `${…}` becomes a `?` and its value is bound.  A value is therefore never
parsed as SQL, whatever it contains — which is the entire safety property, and
it does not depend on escaping anything.

Fragments nest, which is what makes conditional SQL bearable:

```ts
const active = onlyActive ? sql`AND active = ${true}` : sql``;
await db.query(sql`SELECT * FROM items WHERE owner = ${user} ${active}`);
```

Both `sql` and `params` are readable on a fragment, so a query can be logged
before it runs.

### What cannot be a parameter

Table names, column names and syntax are not values, and no amount of binding
will make them work.  Three named helpers produce text, so the unsafe one is
visible at the call site:

#### `sql.identifier(name)`

Quote a table or column name.  Any `"` in the name is doubled, so the quoting
cannot be ended.

```ts
await db.query(sql`SELECT * FROM ${sql.identifier('ITEMS')} WHERE id = ${id}`);
```

> **Firebird folds unquoted names to upper case, and quoting turns that off.**
> `CREATE TABLE items` stores `ITEMS`, so `sql.identifier('items')` produces
> `"items"` and will not find it.  Pass the name in its stored case — usually
> upper.  This does not upper-case for you, because names created *with* quotes
> keep whatever case they were given, and mangling those would break a name
> that was previously correct.

#### `sql.join(values, separator?)`

Expand a list into placeholders.  One placeholder binds one value, so
`WHERE id IN ${ids}` cannot work.

```ts
await db.query(sql`SELECT * FROM items WHERE id IN (${sql.join(ids)})`);
// → 'SELECT * FROM items WHERE id IN (?, ?, ?)'
```

Elements may themselves be fragments, which is how conditions compose:

```ts
sql`WHERE ${sql.join(conditions, ' AND ')}`
```

The parentheses above are the caller's — `join` cannot know whether it is
filling an `IN` list or an `AND` chain.  An **empty list throws**: `IN ()` is a
syntax error and an empty `AND` chain is an empty `WHERE`, so guard the case
with the condition you mean (`1 = 0` to match nothing, `1 = 1` for no filter).

#### `sql.unsafe(text)`

Splice text in literally, escaping nothing.  For syntax that is neither a value
nor an identifier:

```ts
const dir = ascending ? sql.unsafe('ASC') : sql.unsafe('DESC');
await db.query(sql`SELECT * FROM items ORDER BY name ${dir}`);
```

Anything reaching this from outside the program is an injection.  The name is
the warning.

### `SqlFragment`

```ts
class SqlFragment {
  readonly sql: string        // text, with a ? per bound value
  readonly params: QueryParams
}
```

`isSqlFragment(value)` tests for one.  `toStatement(sql, params?)` reduces
either calling convention to `{ sql, params }`, for code running statements
itself, and throws on anything that is neither.

> A fragment **does not survive `structuredClone` or `JSON`** — the brand is a
> symbol, and neither carries symbols.  One posted from a Worker arrives as a
> plain `{ sql, params }` object, which is structurally a fragment but not one;
> passing it to `query()` throws rather than sending `[object Object]` as the
> statement.  Send the text and values, and rebuild on the receiving side.

---

## `firebird-wasm/browser` (Browser entry point)

```ts
import { FirebirdBrowser, FirebirdBrowserTransaction } from 'firebird-wasm/browser';
```

---

### `FirebirdBrowser`

A browser-compatible Firebird database backed by the WASM engine and an
IndexedDB-based virtual filesystem.

```ts
class FirebirdBrowser {
  constructor(dbName: string, options?: FirebirdBrowserOptions)

  readonly isLeader: boolean
  exec(sql: string | SqlFragment, params?: QueryParams, options?: StatementExecutionOptions): Promise<ExecResult[]>
  execBatch(sql: string, rows: QueryParams[]): Promise<ExecResult>
  query<T extends Row = Row>(sql: SqlFragment, options?: QueryOptions): Promise<QueryResult<T>>
  query<T extends Row = Row>(
    sql: string,
    params?: QueryParams,
    options?: QueryOptions,
  ): Promise<QueryResult<T>>
  queryStream<T extends Row = Row>(
    sql: string | SqlFragment,
    params?: QueryParams | QueryStreamOptions,
    options?: QueryStreamOptions,
  ): AsyncIterableIterator<QueryResult<T>>
  prepare(sql: string | SqlFragment): Promise<PreparedStatement>
  transaction<T>(
    fn: (tx: FirebirdBrowserTransaction) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>
  listen(names: string | string[], onEvent: (counts: Record<string, number>) => void, options?: ListenOptions): Promise<EventSubscription>
  notify(name: string): Promise<void>
  live<T extends Row = Row>(sql: string | SqlFragment, onChange: (rows: T[]) => void): Promise<LiveQuery<T>>
  live<T extends Row = Row>(sql: string | SqlFragment, options: LiveQueryOptions, onChange: (rows: T[]) => void): Promise<LiveQuery<T>>
  describeQuery(sql: string | SqlFragment): Promise<QueryDescription>
  explain(sql: string | SqlFragment, options?: ExplainOptions): Promise<string>
  databaseInfo(): Promise<DatabaseInfo>
  sweep(): Promise<SweepResult>
  introspect(options?: IntrospectOptions): Promise<SchemaIntrospection>
  migrate(migrations: readonly Migration[], options?: MigrateOptions): Promise<MigrateResult>
  registerFunction(name: string, options: RegisterFunctionOptions, fn: JsFunctionHandler): Promise<RegisteredRoutine>
  unregisterFunction(name: string): Promise<void>
  registerProcedure(name: string, options: RegisterProcedureOptions, fn: JsProcedureHandler): Promise<RegisteredRoutine>
  unregisterProcedure(name: string): Promise<void>
  createBlobStream(options?: BlobStreamOptions): Promise<BlobWritableStream>
  openBlobStream(sqlOrHandle: string | SqlFragment | BlobHandle, params?: QueryParams | BlobStreamOptions, options?: BlobStreamOptions): Promise<ReadableStream<Uint8Array>>
  copyFromStream(tableName: string, stream: ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string>, options?: CopyFromOptions): Promise<CopyResult>
  copyToStream(tableOrQuery: string | SqlFragment, params?: QueryParams | CopyToOptions, options?: CopyToOptions): ReadableStream<Uint8Array>
  snapshot(options?: SnapshotOptions | string): Promise<DatabaseSnapshot>
  restoreSnapshot(snapshotOrId: DatabaseSnapshot | string): Promise<void>
  listSnapshots(): DatabaseSnapshotInfo[]
  deleteSnapshot(snapshotOrId: DatabaseSnapshot | string): boolean
  exportDiff(baseSnapshotOrId: SnapshotOrImageInput, targetSnapshotOrId?: SnapshotOrImageInput, options?: PageDiffOptions): Promise<Uint8Array>
  applyDiff(diffBytes: Uint8Array | ArrayBufferLike, options?: ApplyPageDiffOptions): Promise<void>
  branch(branchDbName: string, options?: BranchOptions): Promise<FirebirdBrowser>
  dumpDataDir(): Promise<Uint8Array>
  dumpDataStream(options?: DataStreamOptions): ReadableStream<Uint8Array>
  loadDataStream(stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, options?: DataStreamOptions): Promise<void>
  loadIcuLocaleData(data: Uint8Array | ArrayBufferLike): Promise<void>
  setReplicaMode(mode: 'none' | 'read_only' | 'read_write'): Promise<void>
  applyChangelog(segmentBytes: Uint8Array): Promise<boolean>
  execute(sql: string | SqlFragment, params?: QueryParams, options?: StatementExecutionOptions): Promise<UnifiedExecuteResult>
  onQuery(listener: QueryProfileListener): () => void
  monitorStats(): Promise<MonitorStats>
  resetMonitorStats(): void
  cancelOperation(): Promise<void>
  syncWith(peer: FirebirdDatabase | string | WebSocketLike, options?: SyncWithOptions): Promise<SyncHandle>
  [Symbol.asyncDispose](): Promise<void>
  persist(): Promise<void>
  close(): Promise<void>
}
```

**Prepared statements are kept.** The engine keeps each database's last 64
prepared statements by their SQL text, so a statement sent again (the same
text, any parameters, any transaction) skips the prepare. DDL is never kept and
empties the cache before it runs; a failed statement is dropped; closing frees
them. Write a statement that varies with its values as one text with `?`
placeholders (or the `sql` tag) so it is kept once rather than once per value.
DDL the bridge does not run itself (inside `EXECUTE STATEMENT`, a procedure,
another attachment) empties the cache too: the engine counts committed
metadata changes, and the cache is emptied when the count has moved
(`mod._fb_metadata_commits()` reads it; reads and writes never move it).
`mod._fb_statement_cache(size)` on the module sets the size (0 turns it off)
and empties the caches.

#### Reads can share a transaction (opt-in)

`new FirebirdBrowser(name, { sharedReads: true })` (and `new FirebirdLite(path,
{ sharedReads: true })` on Node) runs each `query()` outside `transaction()`
that is a `SELECT` in a READ COMMITTED read-only transaction kept open, instead
of starting and committing one per call. Every statement still reads everything
committed before it starts. It halves a cheap query: in the browser engine a
primary-key `SELECT` went from 44–45 to 20–22 µs, on Node against a local
Firebird 3 server from 1.4–1.8 to 0.9–1.0 ms.

Two things differ, which is why it is off by default:

- A `SELECT` that writes (a selectable procedure that updates a table) fails
  there and is run again in its own transaction; its text is remembered, so
  later calls go there directly. Whatever it did outside transaction control
  before the failed write (a sequence, `RDB$SET_CONTEXT`) happens twice on that
  first call.
- Rows a `SELECT` leaves in an `ON COMMIT DELETE ROWS` temporary table stay
  until the shared transaction ends, not until the call does.

When it ends: the browser engine ends it at DDL, on closing, and when turned
off. The Node backend cannot see DDL coming (`exec()` does not prepare), and an
open transaction that has read a table makes `DROP TABLE` fail there with
"object in use", so it ends the shared transaction before anything other than a
shared read runs: a run of reads keeps it, a write between two reads costs what
it always did. A `query()` that passes `isolationLevel` or `readOnly` keeps a
transaction of its own on both.

On the module, the switch is `mod._fb_read_transaction(dbHandle, 1)`, per
database; it returns the previous setting, or -1 for an unknown handle. A
custom `EngineTransport` supports `sharedReads` by implementing the optional
`setSharedReads(dbHandle, on)`.

#### `new FirebirdBrowser(dbName, options?)`

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `dbName` | `string` | — | Logical database name.  Used as the IndexedDB store name and virtual FS filename. |
| `options.wasmBinary` | `ArrayBuffer \| string` | — | WASM binary or URL to `firebird-embedded.wasm`. |
| `options.locateFile` | `(filename: string) => string` | — | Emscripten `locateFile` callback for resolving WASM artefacts. |
| `options.vfs.pageSize` | `number` | `8192` | Firebird page size in bytes. Must match the database. |
| `options.vfs.prefix` | `string` | `'firebird_'` | IndexedDB database name prefix. |
| `options.types` | [`TypeOptions`](#typeoptions) | `{}` | How values convert on the way in and out. All off by default. |
| `options.sharedReads` | `boolean` | `false` | Run `query()` calls outside `transaction()` that are a `SELECT` in one read-only transaction kept open. See [shared reads](#reads-can-share-a-transaction-opt-in). |

#### `db.listen(names, onEvent, options?)` / `db.notify(name)`

The event pair, without a query attached.

```ts
const sub = await db.listen('items_changed', (counts) => {
  console.log(`fired ${counts['items_changed']} times`);
});

await db.notify('items_changed');   // post without writing a trigger
await sub.unsubscribe();
```

`names` may be one name or several; the handler receives **only the names that
fired**, each with a count.  Firebird reports counts rather than individual
events, so two posts in quick succession arrive as one call with a count of 2 —
a listener is told *that* something happened and *how often*, not replayed a
queue.

`notify()` binds the name rather than interpolating it, and posts through an
`EXECUTE BLOCK`.  Delivery is after the posting transaction commits.

> A trigger is still the better place for anything tied to data changing:
> `POST_EVENT` in an `AFTER INSERT` fires however the row arrived, including
> from another connection, while `notify()` fires only where it is called.

| Option | Type | Default | Description |
|---|---|---|---|
| `pollIntervalMs` | `number` | `250` | How often to ask whether anything fired. |
| `onError` | `(e: Error) => void` | `console.error` | A poll or handler threw.  Polling continues. |

Closing the database unsubscribes every listener on it.

#### `db.live(sql, onChange)` / `db.live(sql, options, onChange)`

Re-run a query whenever referenced tables change or named events fire.

```ts
// Zero-config: referenced user tables are extracted from `sql` and idempotent
// `FB_LIVE$<hash>` triggers are installed automatically once per table:
const live = await db.live(
  'SELECT id, name FROM items ORDER BY id',
  (rows) => render(rows),
);

// Or supply explicit `POST_EVENT` names (e.g. from custom triggers or `db.notify()`):
const customLive = await db.live(
  'SELECT id, name FROM items ORDER BY id',
  { events: ['items_changed'] },
  (rows) => render(rows),
);

live.rows;              // the latest rows
await live.refresh();   // re-run now, without waiting for an event
await live.unsubscribe();
```

`onChange` is called **once immediately** with the current rows, so it is the
only place results need handling — there is no separate initial value to treat
differently.

Firebird delivers events **after the posting transaction commits**, so a
refresh only ever sees data that survived.

| Option | Type | Default | Description |
|---|---|---|---|
| `events` | `string[]` | auto-inferred | Event names to watch. When omitted, `extractReferencedTables()` detects user tables read by `sql` and installs `FB_LIVE$<hash>` triggers automatically. |
| `params` | `QueryParams` | `[]` | Parameters for the statement. |
| `pollIntervalMs` | `number` | `250` | How often to ask whether anything fired. |
| `onError` | `(e: Error) => void` | `console.error` | A refresh failed.  Polling continues. |

`live()` is built on [`listen()`](#dblistennames-onevent-options--dbnotifyname):
the subscription, the polling, cross-tab `BroadcastChannel` fan-out, and the
teardown are the same machinery, with a query re-run on top.

Closing the database unsubscribes every live query on it.

#### `db.dumpDataDir()`

The database as bytes, ready to store, send, or hand back to `loadDataDir`.

```ts
const bytes = await db.dumpDataDir();
const url = URL.createObjectURL(new Blob([bytes]));   // to download it
```

Read from the **live** database rather than from IndexedDB, which matters
twice: writes not yet persisted are included, and a `memory://` database has no
stored copy to read at all.  It is the image `persist()` writes, taken the same
way.

Returns `Uint8Array` rather than a `Blob` — a `Blob` is one constructor away
and exists only in a browser, while this class also runs in Node against a
direct transport.

#### `loadDataDir` (constructor option)

Initial contents for a database that does not exist yet:

```ts
const db = new FirebirdBrowser('mydb', { loadDataDir: bytes });
```

**A stored database always wins.**  An application passes this option on every
load, so a seed that replaced what was there would reset the user's data to the
snapshot on every page reload.  Seeding and restoring are different operations,
and only one of them is safe to do unconditionally.

To load a snapshot regardless of what is stored, open it as ephemeral:

```ts
const inspect = new FirebirdBrowser('memory://', { loadDataDir: bytes });
```

An empty `Uint8Array` throws rather than writing an empty file the engine would
later reject as corrupt.

#### OPFS storage — `opfs://`

A name beginning with `opfs://` puts the database in the Origin Private File
System, and the engine writes to it directly:

```ts
const db = new FirebirdBrowser('opfs://mydb', {
  worker: new Worker('/firebird-engine-worker.js'),
});
```

This is a different shape from the IndexedDB path rather than a different
store.  There, the database lives in memory and the whole image is copied out
on each persist.  Here, Firebird's own page reads and writes go through a
custom Emscripten filesystem backed by `FileSystemSyncAccessHandle`, so:

- **`persist()` is a no-op** — the bytes were written when the engine wrote
  them.  `autoPersist` schedules nothing.
- **The database is not bounded by memory**, because it is never held as one
  image.
- **No cross-tab Web Lock is taken.**  OPFS refuses a second sync access handle
  on the same file itself, so the platform enforces what the lock approximated.

**A Worker is required.**  `FileSystemSyncAccessHandle` exists only in a
Worker, and a filesystem callback cannot await, so there is no main-thread
fallback.  Without one the constructor's first operation throws and names the
reason — a browser has to run the engine in a Worker anyway.

Files live under `firebird/<name>.fdb` in the origin's private directory.  They
are invisible to the user's filesystem and cleared when site data is cleared.

#### Ephemeral databases — `memory://`

A name beginning with `memory://` opens a database that is never stored:

```ts
const db = new FirebirdBrowser('memory://');          // anonymous
const scratch = new FirebirdBrowser('memory://tests'); // labelled
```

The engine has always run from memory — IndexedDB is the durability copy — so
this removes that copy rather than adding a mode.  Concretely: no IndexedDB
store is opened (not even an empty one), no cross-tab lock is taken,
`persist()` is a no-op, `autoPersist` schedules nothing, and the file is
discarded from the engine's filesystem on `close()`.

The label after the prefix is for readability only.  **Two instances of one
name are two databases**, not one shared between them — every instance in a
page shares a single WASM filesystem, and a shared path would silently join two
callers who each believe they own their database.

`persist()` is a no-op rather than an error, so code that persists periodically
works unchanged against either kind of database.

> There is no equivalent on the Node backend, and it is not an oversight:
> Firebird has no in-memory engine, so an "ephemeral" database there would be a
> temporary file with a different failure surface.  Use a path in the system
> temporary directory and delete it.

#### `db.persist()`

Flush the in-memory Emscripten FS to IndexedDB.  Call this periodically or
before the page unloads to avoid data loss.

```ts
window.addEventListener('beforeunload', () => db.persist());
```

---

### `FirebirdBrowserTransaction`

Returned by `FirebirdBrowser.transaction()`.  Mirrors `FirebirdTransaction`.

```ts
class FirebirdBrowserTransaction {
  exec(sql: string | SqlFragment, params?: QueryParams): Promise<ExecResult>
  execBatch(sql: string, rows: QueryParams[]): Promise<ExecResult>
  query<T extends Row = Row>(
    sql: string | SqlFragment,
    params?: QueryParams,
  ): Promise<QueryResult<T>>
}
```

---

### `IndexedDBVFS`

Low-level IndexedDB virtual filesystem.  Normally you do not need to use this
directly — `FirebirdBrowser` manages it automatically.

```ts
class IndexedDBVFS {
  constructor(options?: IndexedDBVFSOptions)

  open(dbName: string): Promise<void>
  close(): Promise<void>

  readPage(pageNumber: number): Promise<ArrayBuffer>
  writePage(pageNumber: number, data: ArrayBuffer): Promise<void>
  getMetadata(): Promise<VFSMetadata>
  exportDatabase(): Promise<Uint8Array>
  importDatabase(data: Uint8Array): Promise<void>
  sync(): Promise<void>
  clear(): Promise<void>
  destroy(): Promise<void>

  syncWithEmscriptenFS(
    direction: 'persist' | 'populate',
    readFile: (path: string) => Uint8Array,
    writeFile: (path: string, data: Uint8Array) => void,
    dbPath: string,
  ): Promise<void>
}
```

---

### `loadFirebirdWasm(options?)`

Load and initialise the Firebird Embedded WASM module.  The result is cached —
subsequent calls return the same instance — and kept until
`disposeFirebirdWasm(mod)`: whoever calls this owns the module.
`FirebirdBrowser` does not need it: its transport counts the databases that
use a module, and closing the last one disposes it.

Both the Node.js and browser entry points export this function:

```ts
// From the browser entry point (most common usage)
import { loadFirebirdWasm, allocString } from 'firebird-wasm/browser';

// Also available from the main entry point
import { loadFirebirdWasm, allocString } from 'firebird-wasm';

const mod = await loadFirebirdWasm();
mod._fb_init();
const ptr = allocString(mod, '/data/test.fdb');
const handle = mod._fb_create_database(ptr);
mod._free(ptr);
// …
await disposeFirebirdWasm(mod);
```

### `disposeFirebirdWasm(mod)`

End a module and let it go: every database is detached (what is open is
rolled back), the engine is shut down (`fb_shutdown`), the threaded build's
workers are terminated, and the module leaves the cache, so its memory can be
collected.  Anything still holding the module must not use it afterwards
(`_fb_init` fails); the next `loadFirebirdWasm()` loads a new one.
Idempotent.

Measured in Node, ten load/dispose cycles each: the build without threads
levels off at about 200 MB of RSS, the threaded one at about 300 MB.  Before
0.9.0 a module could not be let go, and the threaded build's worker pool alone
held about 400 MB.

### `allocString(mod, str)`

Allocate a null-terminated UTF-8 string on the WASM heap.  The caller must
call `mod._free(ptr)` to avoid a memory leak.

---

## Types

### `FirebirdError`, `parseFirebirdError`, `toFirebirdError`, `isFirebirdError`

Structured error subclass emitted across both Node.js (`FirebirdLite`) and Browser WASM (`FirebirdBrowser`) backends with parsed ISC status metadata:

```ts
class FirebirdError extends Error {
  readonly gdscode?: number;        // e.g. 335544665
  readonly sqlcode?: number;        // e.g. -803
  readonly sqlState?: string;       // 5-char SQLSTATE, e.g. '23000', '42S02', '40001'
  readonly symbol?: string;         // e.g. 'unique_key_violation', 'table_unknown'
  readonly table?: string;          // Extracted table/relation identifier when present
  readonly column?: string;         // Extracted column/field identifier when present
  readonly constraint?: string;     // Extracted PK/FK/UNIQUE/CHECK constraint name when present
  readonly sql?: string;            // Triggering SQL text when supplied
  readonly hint?: string;           // Actionable remediation hint
}

function parseFirebirdError(errorOrMessage: unknown, sql?: string): FirebirdErrorDetails
function toFirebirdError(err: unknown): FirebirdError
function isFirebirdError(err: unknown): err is FirebirdError
```

### `FirebirdLiteOptions`

```ts
interface FirebirdLiteOptions {
  libraryPath?: string;
  charset?: string;
  username?: string;
  password?: string;
  sharedReads?: boolean;
  statementCache?: number;
}
```

### `QueryResult<T>`

```ts
interface QueryResult<T = Row> {
  rows: T[];
  fields: FieldInfo[];
  affectedRows?: number;
}
```

### `FieldInfo`

```ts
interface FieldInfo {
  /** Column name or alias: upper case unless it was quoted. */
  name: string;
}
```

### `Row`

```ts
type Row = Record<string, unknown>;
```

### `QueryParams`

```ts
type QueryParams = unknown[];
```

**How a value crosses to the engine (browser).**  Every parameter travels as
its SQL text, and the engine converts the text to the parameter's declared
type, so a `string`, `boolean`, `Date` or `bigint` binds to whatever column it
meets.  A `number` or a `bigint` within `INT64` also carries its binary form
beside the text, and the engine uses that form where it is the exact one:
a double for a `DOUBLE PRECISION` or `FLOAT` destination, an `INT64` for a
whole-number destination (`SMALLINT`, `INTEGER`, `BIGINT`).  That matters
because Firebird's own text-to-double conversion is off by one ulp for about
one value in six; `0.1` bound this way comes back as `0.1`, bit for bit.  A
`NUMERIC`/`DECIMAL`, `VARCHAR` or date destination still takes the text, so
`1.1` into a `NUMERIC(18,2)` is `1.10`, not a rounded double.  The Node backend
binds through the native driver, which has always been typed.

#### `tx.rollback()`

Roll the transaction back and stop. The enclosing `transaction()` will not
commit afterwards, and the callback's return value is still returned — rolling
back deliberately is not a failure.

```ts
const outcome = await db.transaction(async (tx) => {
  await tx.exec('UPDATE ledger SET amount = ? WHERE id = ?', [999, 1]);

  if (!looksRight(await tx.query('SELECT * FROM ledger'))) {
    await tx.rollback();
    return 'abandoned';
  }
  return 'applied';
});
```

Use this rather than throwing an error you do not mean: throwing also rolls
back, but it propagates to the caller. Statements issued after a rollback throw
`Transaction has already been rolled back` rather than running outside any
transaction the caller believes in, and `tx.isFinished` reports the state.

Available on both backends.

### `IsolationLevel`

```ts
type IsolationLevel =
  | 'READ_COMMITTED'        // Latest committed version, visible during transaction
  | 'SNAPSHOT'              // Point-in-time view from transaction start (Firebird default)
  | 'SNAPSHOT_TABLE_STABILITY'; // Shared table locks (mapped to Firebird CONSISTENCY)
```

### `TransactionOptions`

```ts
interface TransactionOptions {
  isolationLevel?: IsolationLevel;
  readOnly?: boolean;
}
```

### `FirebirdBrowserOptions`

```ts
interface FirebirdBrowserOptions {
  vfs?: IndexedDBVFSOptions;
  encryptionKey?: PageEncryptionKey;
  crossTabLive?: boolean;
  wasmBinary?: ArrayBuffer | string;
  locateFile?: (filename: string) => string;
  threads?: boolean | 'auto';
  worker?: Worker | (() => Worker);
  transport?: EngineTransport;
  autoPersist?: boolean;
  autoPersistDebounceMs?: number;
  onPersistError?: (error: Error) => void;
  multiTab?: 'exclusive' | 'shared' | 'allow-unsafe';
  sharedReads?: boolean;
  lockTimeoutMs?: number;
  types?: TypeOptions;
  loadDataDir?: Uint8Array;
  loadDataStream?:
    | ReadableStream<Uint8Array>
    | AsyncIterable<Uint8Array>
    | (() =>
        | ReadableStream<Uint8Array>
        | AsyncIterable<Uint8Array>
        | Promise<ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>>);
  icuLocaleData?:
    | Uint8Array
    | ArrayBuffer
    | ArrayBufferLike
    | (() => Uint8Array | ArrayBufferLike | Promise<Uint8Array | ArrayBufferLike>);
}
```

### `TypeOptions`

How values convert on the way out of a result set and on the way into a
parameter.  Everything defaults to **off**: the values Firebird returns are
already correct, just awkward, and a database library that changes what `rows`
contains without being asked is not one to trust.

```ts
interface TypeOptions {
  bigint?: boolean                      // BIGINT      → bigint
  dates?: boolean                       // DATE, TIMESTAMP → Date (UTC, 1 ms)
  binary?: boolean                      // binary BLOB → Uint8Array
  parsers?: Record<number, Parser>      // by Firebird SQL type code
  serializers?: Serializer[]            // by inspecting the value
}

type Parser = (value: unknown, field: FieldInfo) => unknown
type Serializer = (value: unknown) => string | null | undefined
```

Browser backend only.  The Node backend's native driver returns real JavaScript
types already and does not report column type codes — `FieldInfo` there carries
only `name` — so there is nothing for a parser to key on.

#### `binary`

Binary `BLOB` values, and `BINARY` / `VARBINARY` (`OCTETS`) values, as
`Uint8Array` rather than base64.

```ts
new FirebirdBrowser('mydb', { worker, types: { binary: true } });
```

The bytes travel **beside** the JSON rather than inside it: the result carries
a `{"$blob": N}` reference and the engine publishes the bytes in one side
buffer, which the library copies out of the WASM heap once and slices per
value.  Base64 costs 33% inflation on the wire, a longer `JSON.parse`, an
`atob` and a per-byte loop — measured at **11.3 ms against 1.8 ms** on 500 rows
of 4 KB, with 2.61 MB of JSON becoming 1.96 MB across both channels.

Across a Worker the buffers are **transferred** rather than structured-cloned,
which a base64 string could never be.

Text BLOBs are unaffected — the engine already returns those as strings — and
a caller who does not set this still gets base64, byte for byte as before.

#### `parsers`

Convert incoming values, keyed by the type code `FieldInfo.type` reports
(`firebirdTypeName()` names them; the list is in `field-types.ts`).

```ts
const SQL_TIMESTAMP = 510;

new FirebirdBrowser('mydb', {
  worker,
  types: { parsers: { [SQL_TIMESTAMP]: (v) => Temporal.PlainDateTime.from(v as string) } },
});
```

A parser **replaces** the built-in conversion for its type rather than running
alongside it, so this is also how `bigint` or `dates` is overridden — useful
for `TIMESTAMP`, where `dates` truncates the 100 µs Firebird stores and a
parser can keep it.

Parsers are **never called for `null`**.  One that had to guard every value
would be all guard, and the alternative — every parser crashing on the first
nullable column — is worse.

The type code alone does not always identify a type: `NUMERIC` and `BIGINT`
share `SQL_INT64` (580) and differ by `scale`; BLOBs differ by `subType`.  Both
reach the parser on `field`, so a parser registered for a shared code has to
check — exactly as the built-in conversions do.

A code may be registered with or without the nullable flag in its low bit —
`580` and `581` name the same type, and both forms are published.  Registering
**both** throws, since one could only ever be dead.

A parser that throws is not caught: the query rejects rather than returning
half-converted rows.  The error names the column, the type code and the value,
and keeps the original as its `cause`.

#### `serializers`

Convert outgoing parameters.  Each is offered the value and returns `undefined`
to decline, a string to bind that text, or `null` to bind SQL NULL.

```ts
new FirebirdBrowser('mydb', {
  worker,
  types: { serializers: [(v) => (v instanceof Decimal ? v.toFixed() : undefined)] },
});
```

A list rather than a map keyed by type, because **there is no type to key on**:
parameters carry no declared type on the way out.  Every value crosses as text
and Firebird converts it to whatever the column actually is, which is what lets
one path serve integers, dates and strings alike.  So a serializer is chosen by
looking at the value.

They are consulted **before** the built-in encoder, so they also override how a
`Date` or a `number` is rendered, and — like parsers — are never called for
`null` or `undefined`, which are already SQL NULL.

Serializers run before the parameters reach the engine rather than inside the
encoder, because with a Worker transport the encoder is on the far side of
`postMessage` and a function cannot be structured-cloned.

### `IndexedDBVFSOptions`

```ts
interface IndexedDBVFSOptions {
  pageSize?: number;                 // default: 8192
  prefix?: string;                   // default: 'firebird_'
  encryptionKey?: PageEncryptionKey; // AES-128/256-GCM CryptoKey or raw 16/32-byte key
  indexedDB?: IDBFactory;
}
```

### `VFSMetadata`

```ts
interface VFSMetadata {
  pageSize: number;
  pageCount: number;
  encrypted?: boolean;
}
```

### `FirebirdWasmModule`

The typed interface for the Emscripten-compiled Firebird module (returned by
`loadFirebirdWasm()`).

```ts
interface FirebirdWasmModule {
  _fb_init(): number;
  _fb_create_database(pathPtr: number): FbHandle;
  _fb_attach_database(pathPtr: number): FbHandle;
  _fb_detach_database(handle: FbHandle): number;
  _fb_execute(handle: FbHandle, sqlPtr: number): number;
  _fb_query(handle: FbHandle, sqlPtr: number): number;
  _fb_free_result(resultPtr: number): void;
  _fb_start_transaction(handle: FbHandle): FbHandle;
  _fb_commit(txHandle: FbHandle): number;
  _fb_rollback(txHandle: FbHandle): number;
  _malloc(size: number): number;
  _free(ptr: number): void;
  UTF8ToString(ptr: number, maxLength?: number): string;
  stringToUTF8(str: string, outPtr: number, maxBytesToWrite: number): void;
  lengthBytesUTF8(str: string): number;
  FS: EmscriptenFS;
  MEMFS: unknown;
}
```

### `WasmLoadOptions`

```ts
interface WasmLoadOptions {
  wasmBinary?: ArrayBuffer | string;
  locateFile?: (filename: string) => string;
}
```

### `FbHandle`

```ts
type FbHandle = number; // opaque integer pointer
```


---

## Advanced Database Operations (`FirebirdBrowser` & `FirebirdLite`)

### `db.prepare(sql)` — Reusable Prepared Statements

Prepare a SQL statement once and execute or stream it repeatedly without
re-preparing:

```ts
const stmt = await db.prepare('INSERT INTO items (id, name) VALUES (?, ?)');
try {
  await stmt.exec([1, 'alpha']);
  await stmt.exec([2, 'beta']);
} finally {
  await stmt.close(); // or use `await using stmt = await db.prepare(...)`
}
```

| Member | Type | Description |
|--------|------|-------------|
| `stmt.sql` | `string` | SQL text of the prepared statement |
| `stmt.fields` | `FieldInfo[]` | Output column metadata |
| `stmt.params` | `FieldInfo[]` | Input `?` parameter metadata, in positional order |
| `stmt.statementType` | `StatementKind` | `'SELECT'`, `'INSERT'`, `'UPDATE'`, etc. |
| `stmt.hasResultSet` | `boolean` | Whether executing returns rows |
| `stmt.closed` | `boolean` | Whether `close()` has been called |
| `stmt.exec(params?, options?)` | `Promise<{ affectedRows: number }>` | Execute without materialising rows |
| `stmt.execBatch(rows)` | `Promise<{ affectedRows: number }>` | Execute once per row in an atomic batch |
| `stmt.query<T>(params?, options?)` | `Promise<QueryResult<T>>` | Execute and return all rows |
| `stmt.queryStream<T>(params?, options?)` | `AsyncIterableIterator<QueryResult<T>>` | Stream rows in cursor batches (default `batchSize: 500`) |
| `stmt.setTimeout?(timeoutMs)` | `Promise<void>` | Set per-statement execution timeout (ms, `0` to clear) |
| `stmt.close()` | `Promise<void>` | Free the prepared statement handle (also supports `[Symbol.asyncDispose]`) |

---

### `db.queryStream<T>(sql, params?, options?)` — Cursor Streaming

Stream large result sets in configurable batches (`batchSize`, default `500`)
without loading the entire table into memory. Breaking out of `for await`
early closes the cursor and finishes the transaction immediately:

```ts
for await (const batch of db.queryStream('SELECT * FROM events', [], { batchSize: 500 })) {
  for (const row of batch.rows) {
    processRow(row);
  }
}
```

---

### `db.createBlobStream(options?)` & `db.openBlobStream(sqlOrHandle, params?, options?)`

Stream large binary or text BLOBs in segments (`segmentSize`, default `32768`,
max `65535` on write) without holding the full buffer in memory:

```ts
// Write a BLOB from chunks (or via `await readable.pipeTo(blobStream)`):
const blobStream = await db.createBlobStream({ segmentSize: 32768 });
await blobStream.writeChunk(new Uint8Array([1, 2, 3, 4]));
const handle = await blobStream.finish();
await db.exec('INSERT INTO files (id, payload) VALUES (?, ?)', [1, handle]);

// Read a BLOB as a Web ReadableStream<Uint8Array> (by BlobHandle or SELECT query):
const stream = await db.openBlobStream('SELECT payload FROM files WHERE id = ?', [1]);
```

---

### `db.copyFromStream(tableName, stream, options?)` & `db.copyToStream(tableOrQuery, params?, options?)`

Bulk-ingest or export CSV / JSONL (`'csv' | 'jsonl' | 'ndjson'`) streams with
bounded-memory batching (`batchSize`, default `500`) and optional `'gzip'`
compression:

```ts
// Bulk import CSV:
const { rowsCopied, batches, columns } = await db.copyFromStream('items', csvStream, {
  format: 'csv',
  header: true,
  batchSize: 500,
});

// Bulk export JSONL as a ReadableStream<Uint8Array>:
const jsonlStream = db.copyToStream(
  'SELECT id, name FROM items WHERE id > ? ORDER BY id',
  [0],
  { format: 'jsonl' },
);
await jsonlStream.pipeTo(writableStream);
```

---

### `tx.savepoint(fn)` / `tx.savepoint(name, fn)`

Run a callback inside a nested SQL `SAVEPOINT` within an active transaction
(`FirebirdBrowserTransaction` or `FirebirdTransaction`). Released when `fn`
resolves; rolled back with `ROLLBACK TO SAVEPOINT` if `fn` throws or calls
`sp.rollback()`, leaving earlier transaction work intact:

```ts
await db.transaction(async (tx) => {
  await tx.exec("INSERT INTO items VALUES (1, 'kept')");

  await tx.savepoint(async (sp) => {
    await sp.exec("INSERT INTO items VALUES (2, 'discarded')");
    await sp.rollback();
  });
});
```

---

### Statement Cancellation & Timeouts (`AbortSignal`, `timeoutMs`, `db.cancelOperation()`)

Pass `signal` (`AbortSignal`) or `timeoutMs` (`number`, requires threaded WASM
build or Node server) in `StatementExecutionOptions` to `exec()`, `query()`,
`queryStream()`, or `PreparedStatement`, or call `db.cancelOperation()`:

```ts
const controller = new AbortController();
setTimeout(() => controller.abort(), 1000);

await db.query('SELECT * FROM heavy_view', [], {
  signal: controller.signal,
  timeoutMs: 2000,
});
```

---

### Schema, Plans, Diagnostics & Maintenance (`explain`, `databaseInfo`, `sweep`, `introspect`, `migrate`, `diffSchema`)

- **`db.explain(sql, { detailed?: boolean })`**: Returns `Promise<string>` —
  either the compact `PLAN (...)` string (default) or Firebird 5/6's multi-line
  explained plan tree (`detailed: true`), without executing the query.
- **`db.databaseInfo()`**: Returns `Promise<DatabaseInfo>` (`pageSize`,
  `allocatedPages`, `databaseSizeBytes`, `odsVersion`, `oldestTransaction`,
  `oldestActive`, `oldestSnapshot`, `nextTransaction`, `transactionGap`,
  `currentMemory`, `maxMemory`, `pageBuffers`, `reads`, `writes`, `fetches`,
  `marks`).
- **`db.sweep()`**: Runs garbage collection and returns `Promise<SweepResult>`
  (`before`, `after`, `tablesScanned`, `oitAdvanced`, `gapReduced`,
  `durationMs`).
- **`db.introspect(options?)`**: Queries `RDB$*` catalogs and returns a
  `SchemaIntrospection` (`tables`, `views`, `columns`, `primaryKeys`,
  `foreignKeys`, `indexes`, `sequences`, `triggers`).
- **`db.migrate(migrations, options?)`**: Applies (or reverts with
  `direction: 'down'`) versioned SQL migrations transactionally and records
  applied versions in `FB_MIGRATIONS$`.
- **`diffSchema(sourceA, sourceB)` & `generateMigration(sourceA, sourceB, options?)`**
  (exported from `firebird-wasm` and `firebird-wasm/browser`): Compares two live
  databases, `SchemaIntrospection` objects, or SQL DDL scripts and emits forward
  (`upSql`) and rollback (`downSql`) Firebird migration DDL.

---

### `db.registerFunction(name, options, fn)` & `db.registerProcedure(name, options, fn)`

Register a JavaScript scalar function or selectable stored procedure (`ENGINE JS`)
on the database connection. Returns a `RegisteredRoutine` handle (`unregister()` /
`await using`):

```ts
// Scalar UDR function:
await db.registerFunction(
  'REVERSE_STR',
  { args: [{ name: 'VAL', type: 'VARCHAR(200)' }], returns: 'VARCHAR(200)' },
  (val) => (val == null ? null : String(val).split('').reverse().join('')),
);

// Selectable UDR procedure yielding multiple rows:
await db.registerProcedure(
  'GEN_SERIES',
  {
    args: [
      { name: 'START_N', type: 'INTEGER' },
      { name: 'STOP_N', type: 'INTEGER' },
    ],
    returns: [{ name: 'N', type: 'INTEGER' }],
  },
  function* (start, stop) {
    for (let n = Number(start); n <= Number(stop); n++) {
      yield { N: n };
    }
  },
);
```

---

### Copy-on-Write Snapshots, Branching & Binary Page Diffs

```ts
const snap1 = await db.snapshot('checkpoint-1'); // DatabaseSnapshot
await db.exec("INSERT INTO items VALUES (99, 'delta')");
const snap2 = await db.snapshot('checkpoint-2');

// Export & apply compact binary page deltas (`FBDF\x01` + CRC32):
const diffBytes = await db.exportDiff(snap1, snap2);
await otherDb.applyDiff(diffBytes);

// List, restore in-place, or fork an isolated FirebirdBrowser branch:
const list = db.listSnapshots();                 // DatabaseSnapshotInfo[]
await db.restoreSnapshot(snap1.id);              // restore in-place
const forkedDb = await db.branch('experiment');  // independent FirebirdBrowser
db.deleteSnapshot(snap1.id);
```

---

### Query Observability (`db.onQuery(listener)`, `db.monitorStats()`, `db.resetMonitorStats()`)

```ts
const unsub = db.onQuery((event) => {
  console.log(event.kind, event.sql, `${event.durationMs.toFixed(2)}ms`, event.cacheHit, event.rowCount);
});

const stats = await db.monitorStats();
// {
//   totalQueries, totalExecs, totalErrors,
//   totalDurationMs, avgDurationMs, maxDurationMs, slowestSql,
//   prepareCacheHits, prepareCacheMisses, prepareCacheHitRate,
//   io, transactions, activeStatements, recentQueries
// }
```

---

### `OPFSVFS` & WebCrypto Page Encryption (`firebird-wasm/browser`)

Encrypt 8 KiB database pages at rest (`"FBE1"` envelope with 96-bit IV, 128-bit
GCM tag, and `(pageNumber, pageSize)` AAD) across `FirebirdBrowser`,
`IndexedDBVFS`, and `OPFSVFS`:

```ts
import {
  FirebirdBrowser,
  OPFSVFS,
  deriveEncryptionKeyFromPassphrase,
  generateEncryptionKey,
} from 'firebird-wasm/browser';

const salt = crypto.getRandomValues(new Uint8Array(16));
const key = await deriveEncryptionKeyFromPassphrase('my-passphrase', salt);
// or: const key = await generateEncryptionKey();

const db = new FirebirdBrowser('mydb', { worker, encryptionKey: key });
const vfs = new OPFSVFS({ encryptionKey: key });
```

---

## Subpath Modules

### `firebird-wasm/vector`

Float32 / Int8 vector encoding, persistent multi-layer HNSW ANN graph index
(`HnswIndex`, `createVectorIndex` backed by `FB_VECTOR_INDEX$`), SQL UDR
registration (`COSINE_DISTANCE`, `L2_DISTANCE`, `DOT_PRODUCT`, `VECTOR_DIMS`,
`VECTOR_NORM`), and top-$k$ `vectorSearch`:

```ts
import {
  encodeVector,
  registerVectorFunctions,
  createVectorIndex,
  vectorSearch,
} from 'firebird-wasm/vector';

await registerVectorFunctions(db);
await db.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY, title VARCHAR(100), embedding VARBINARY(12))');
await db.exec('INSERT INTO docs VALUES (?, ?, ?)', [1, 'Firebird WASM', encodeVector([1, 0, 0])]);

const index = await createVectorIndex(db, {
  table: 'docs',
  keyColumn: 'id',
  vectorColumn: 'embedding',
  dimensions: 3,
  metric: 'cosine',
});

const matches = await vectorSearch(db, {
  table: 'docs',
  column: 'embedding',
  query: [1, 0, 0],
  metric: 'cosine',
  index,
  limit: 5,
});
```

### `firebird-wasm/fts`

Unicode tokenization, diacritic folding, Porter stemming (`tokenizeText`,
`stemWord`), snippet highlighting (`highlightSnippet`), persistent Okapi BM25
inverted index (`Bm25Index`, `createFtsIndex`), SQL UDRs
(`registerFtsFunctions`: `FTS_TOKENIZE`, `FTS_STEM`, `FTS_BM25`,
`FTS_HIGHLIGHT`), and Reciprocal Rank Fusion (`reciprocalRankFusion`,
`hybridSearch`) combining BM25 keyword search with `vectorSearch`:

```ts
import { createFtsIndex, registerFtsFunctions, hybridSearch } from 'firebird-wasm/fts';

await registerFtsFunctions(db);
const fts = await createFtsIndex(db, {
  table: 'docs',
  keyColumn: 'id',
  textColumns: ['title'],
});

const results = await hybridSearch(db, {
  ftsIndex: fts,
  queryText: 'firebird wasm',
  vectorOptions: { table: 'docs', column: 'embedding', query: [1, 0, 0] },
  limit: 10,
});
```

### `firebird-wasm/kysely` & `firebird-wasm/drizzle`

```ts
import { FirebirdDialect, createKysely, generateKyselyTypes } from 'firebird-wasm/kysely';
import { drizzle, firebirdTable, generateDrizzleSchema } from 'firebird-wasm/drizzle';

const kyselyDb = createKysely<Database>(db);
const drizzleDb = drizzle(db);

const kyselyDts = await generateKyselyTypes(db);
const drizzleTs = await generateDrizzleSchema(db);
```

### `firebird-wasm/react`, `firebird-wasm/vue`, `firebird-wasm/svelte`, `firebird-wasm/solid`

Reactive query and live-query hooks/stores across all four UI frameworks:

- `firebird-wasm/react`: `FirebirdProvider`, `useFirebird`, `useQuery`, `useLiveQuery`
- `firebird-wasm/vue`: `FIREBIRD`, `provideFirebird`, `useFirebird`, `useQuery`, `useLiveQuery`
- `firebird-wasm/svelte`: `FIREBIRD_CONTEXT_KEY`, `configureSveltePrimitives`, `setFirebirdContext`, `getFirebirdContext`, `useFirebird`, `createQuery`, `createLiveQuery`
- `firebird-wasm/solid`: `FIREBIRD_SOLID_KEY`, `configureSolidPrimitives`, `setFirebirdContext`, `useFirebird`, `createQuery`, `createLiveQuery`

### `firebird-wasm/tanstack` & `firebird-wasm/rxdb`

- `firebird-wasm/tanstack`: `createFirebirdQueryOptions`, `connectFirebirdQueryClient` (bridges `POST_EVENT` / `db.live()` into TanStack `QueryClient`), `createWriteQueueMutationOptions`, and `createFirebirdCollection` (TanStack DB local-first collection).
- `firebird-wasm/rxdb`: `getRxStorageFirebird` (RxDB `RxStorage` engine backed by `FB_RXDB_<COLLECTION>$` tables, Mango selector queries via `matchesMangoSelector`, checkpoints, reactive `changeStream()`, and optional `WriteQueue` sync bridge).

### `firebird-wasm/repl`

- `defineFirebirdRepl`: Registers the `<firebird-repl>` custom element with interactive SQL execution (`SET TERM` PSQL support), `repl.inspectArrow(sql?)`, `repl.syncHandle`, and a 6-tab Inspector sidebar (`Schema`, `Migrations`, `Profiler`, `Plan` flamegraph/tree explorer, `Replication` topology/DLQ inspector, and `Arrow / Sync` columnar vector & live sync inspector).
- `parseQueryPlan` & `computeTableIoBreakdown`: Parse Firebird `PLAN (...)` / detailed explain output into typed operator trees (`ParsedQueryPlan`) and per-table page I/O breakdowns.

### `firebird-wasm/electric` & `firebird-wasm/electric-server`

- `firebird-wasm/electric`: `syncShapeToTable`, `syncShapesToTables`, `syncShapes` (relational FK-ordered multi-shape sync), `createWriteQueue` (durable `FB_WRITE_QUEUE$` offline write queue with `onConflict` resolution), `tableFromSchema`.
- `firebird-wasm/electric-server`: `createShapeServer` (with `where` join pushdown, `replica=full` old-row tracking, and `applyWrite` optimistic mutation endpoint).

### `firebird-wasm/replication`

Logical, journal-based (`FB_REPL_JOURNAL$`), and native Firebird C++ engine (`RDB$PUBLICATIONS`, `replication.conf`, `"FBCHANGELOG\0"`, `IReplicator`) replication: `syncDatabases` (`mode: 'logical' | 'native' | 'auto'`), `syncWithPeer` (`db.syncWith`), `replicateDatabases`, `createPublication`, `createSubscription` (`tableSchemas` + `onApplyError: 'dlq'`), `createWebRtcReplicationPeer`, `createResilientWebSocketPeer`, `createHttpReplicationHandler`, `createHttpReplicationClient` (`retry` + `fetchSnapshotResumable`), `createReplicationMesh`, `createReplicationHub`, `installReplicationTriggers`, `bootstrapReplica`, `publishAllTables`, `syncCatalog`, `createHlc`, `createCrdtConflictResolver`, `promoteReplica`, `encodeEncryptedJournalSegment`, `asOfLsn`, `rewindToLsn`, `createReplicationDlq`, `createPiiMaskingTransformer`, `exportJournalArchive`, `applyJournalArchive`, `compactJournal`, `applyRetentionPolicy`, `createReplicationMetricsCollector`, `checkReplicationSchemaCompatibility`, `enableEnginePublication`, `readWasmChangelogSegments`, `decodeFbChangelogOperations`, `fbChangelogToLogicalEntries`, `logicalEntriesToFbChangelogSegment`, `flushDatabaseFbChangelogSegment`, `introspectJrdTableSchemas`, `createWasmChangelogPoller`, and `applyFbChangelogSegmentToDatabase`. See the full [Database Replication Guide](./replication.md).

### `db.queryColumnar()` & `db.queryArrow()` — Zero-Copy Columnar Vectors & Apache Arrow IPC

Decode `"FBR\x01"` binary query payloads directly into typed columnar vectors (`Int32Array`, `Float64Array`, `BigInt64Array`, bit-packed `BoolColumnVector`, and Arrow-offset `Utf8ColumnVector` / `BytesColumnVector`) or standard **Apache Arrow IPC V5** streams without allocating per-row JS objects:

```ts
import { decodeArrowIpc } from 'firebird-wasm';

const col = await db.queryColumnar('SELECT id, score, label FROM metrics');
const ids = col.getColumn('ID'); // Int32ColumnVector (`data: Int32Array`, `validity: Uint8Array`)

const arrowBytes = await db.queryArrow(
  'SELECT id, score, label FROM metrics',
  [],
  { metadata: { source: 'firebird-wasm' } },
);
const roundTripped = decodeArrowIpc(arrowBytes);
```

### Standard Schema v1 Validation (`schema`) & `createTypedSql<DB>(db?)`

Validate and transform query rows (and replicated rows) with any [Standard Schema v1](https://standardschema.dev) validator (`zod`, `valibot`, `arktype`, or built-in `createRowSchema`), and build compile-time schema-checked SQL fragments via `createTypedSql<DB>()`:

```ts
import { createRowSchema, createTypedSql, sql } from 'firebird-wasm';

const UserSchema = createRowSchema<{ id: number; handle: string }>({
  id: 'number',
  handle: (_v, row) => `@${String(row.USERNAME)}`,
});

const tsql = createTypedSql<{ USERS: { ID: number; USERNAME: string } }>(db);
const { rows } = await db.query(
  tsql.selectFrom('USERS', ['ID', 'USERNAME'], sql`ORDER BY "ID"`).withSchema(UserSchema),
);
```

### `firebird-wasm/cli` (`npx firebird-wasm`)

Zero-dependency developer CLI (`bin`: `firebird-wasm`, programmatic `runCli(argv, io)` from `firebird-wasm/cli`) supporting:

- `npx firebird-wasm query <uri> "<sql>" [--format table|json|csv|jsonl]`
- `npx firebird-wasm repl [uri]`
- `npx firebird-wasm codegen <uri> [--kysely | --drizzle] [--out <file>]`
- `npx firebird-wasm migrate <uri> --dir <dir> [--down] [--target <version>]`
- `npx firebird-wasm dump <uri> --out <file> [--gzip]` & `restore <uri> --in <file> [--gzip]`
- `npx firebird-wasm inspect-changelog <segment-file> [--json]`
- `npx firebird-wasm sync <source-uri> <target-uri> [--mode auto|native|logical] [--bootstrap binary-image|page-diff|arrow-ipc|logical] [--json]`
- `npx firebird-wasm wal-ship <source-uri> (--dir <dir> | --url <url>) [--checkpoint] [--prune] [--key <passphrase>]`
- `npx firebird-wasm pitr-restore <target-uri> (--dir <dir> | --url <url>) [--lsn <n> | --timestamp <iso>] [--key <passphrase>]`
- `npx firebird-wasm serve-sync [uri] [--port <port>] [--host <host>] [--api-key <token>] [--jwt-secret <key>] [--jwt-tenant-claim <claim>] [--tenant-column <col>] [--shared-tables <a,b>] [--cors] [--duration-ms <ms>] [--json]`
- `npx firebird-wasm bench [uri] [--rows <n>] [--json]`

### `db.pipeline()` & `"FBP\x01"` / `"FBP\x02"` Binary Parameter Wire Frames

Batch heterogeneous `execute`, `execBatch`, `query`, `queryColumnar`, and `queryArrow` steps in a single Worker round-trip (`{ transaction: true }` wraps the batch atomically), using compact binary parameter frames (`encodeWireParams` / `encodeWireParamRows`):

```ts
const [inserted, batched, rowsRes, colRes, arrowBytes] = await db.pipeline(
  [
    { kind: 'execute', sql: 'INSERT INTO metrics (id, val) VALUES (?, ?)', params: [1, 10.5] },
    { kind: 'execBatch', sql: 'INSERT INTO metrics (id, val) VALUES (?, ?)', rows: [[2, 20.0], [3, 30.25]] },
    { kind: 'query', sql: 'SELECT id, val FROM metrics ORDER BY id' },
    { kind: 'queryColumnar', sql: 'SELECT id, val FROM metrics ORDER BY id' },
    { kind: 'queryArrow', sql: 'SELECT id, val FROM metrics ORDER BY id' },
  ],
  { transaction: true },
);
```

### `db.liveIncremental()` & `db.liveColumnar()` — Keyed Delta & Columnar Live Queries

- `db.liveIncremental<T>(sql, params?, { key, table? })`: Emits `{ rows, deltas }` (`'insert' | 'update' | 'delete'`) with structural row-reference sharing (`prevRow === nextRow` for unchanged rows) and supports direct $O(k)$ replication log patching via `handle.applyChanges(entries)`.
- `db.liveColumnar(sql, params?, options?)`: Reactive `ColumnarQueryResult` subscription backed by `"FBR\x01"` typed-array vectors.
- Framework hooks in `firebird-wasm/react`, `/vue`, `/svelte`, and `/solid`: `useSyncStatus` / `createSyncStatus`, `useColumnarQuery` / `createColumnarQuery`, and `useLiveIncrementalQuery` / `createLiveIncrementalQuery`.

### `db.queryColumnarStream()`, `db.queryArrowStream()` & `db.preparePipeline()`

- `db.queryColumnarStream(sql, params?, { batchSize? })`: Bounded-memory `AsyncIterable<ColumnarQueryResult>` decoding WASM `"FBR\x01"` cursor chunks directly into typed arrays.
- `db.queryArrowStream(sql, params?, { batchSize?, metadata? })`: Web Streams `ReadableStream<Uint8Array>` emitting an Apache Arrow IPC V5 `Schema` message, chunked `RecordBatch` frames, and EOS marker (`decodeArrowIpcBatches` / `decodeArrowIpc`).
- `db.preparePipeline(templates)`: Pre-compiles multi-statement `stmtHandle`s once so repeated `prep.run(stepInputs, { transaction? })` calls send zero SQL text across Worker boundaries.

### `db.table<T>(name, { primaryKey?, schema?, cacheStatements? })` — Typed CRUD, Cached Prepared Statements & Arrow Ingestion

Zero-boilerplate repository on `FirebirdDatabase`, `FirebirdTransactionClient`, and `ReplicaRouter`:
- `get(key)`, `findOne(opts?)`, `findMany(opts?)`, `findPage({ where, orderBy, limit, cursor })`, `count(where?)`, `exists(keyOrWhere)`
- `insert(row)`, `insertMany(rows)` (`IBatch`), `insertArrow(source, opts?)`, `upsert(row)` / `upsertMany(rows)` / `upsertArrow(source, opts?)` (`UPDATE OR INSERT ... MATCHING`), `update(key, patch)`, `updateWhere`, `delete`, `deleteWhere`, and `liveIncremental()`
- `cacheStatements?: boolean | number` (default `16`): Bounded LRU cache of pre-compiled `PreparedStatement` handles (`cachedStatementCount`, `await table.close()`, `[Symbol.asyncDispose]()`).

### `db.loadArrowIpc(tableName, source, options?)` — Zero-Copy Apache Arrow IPC Ingestion

Packs decoded Apache Arrow IPC V5 `RecordBatch` vectors (`Uint8Array`, `ArrayBuffer`, `ColumnarQueryResult`, `ReadableStream<Uint8Array>`, or `AsyncIterable<Uint8Array>`) directly into `"FBP\x02"` binary wire batches (`IBatch`) without intermediate JS row objects or UTF-8 string decoding:
- Options: `{ createTable?: boolean, upsertMatching?: string | string[], columns?: string[], batchSize?: number, transaction?: boolean }`
- `<firebird-repl>`: `await repl.exportArrow(sql?)`, `await repl.importArrow(tableName, source, options?)`, plus toolbar `Export .arrow` / `Import .arrow` buttons.

### `createOptimisticMutationStore(db, options?)` & Framework Table Hooks

Local-first optimistic mutations with pre-image capture, crash-safe durable `FB_OPTIMISTIC_OUTBOX$` persistence (`{ persist: true }`, `await store.hydrate()`), field-level offline rebase (`await store.rebase(remoteEntries)`), manual `revert(id)` / `revertAll()`, `flush()`, and automatic inverse-row rollback on remote rejection (`syncHandle` or custom `remoteSync`):
- `useTable<T>(db, tableName, options?)` / `useOptimisticMutation(store)` in `firebird-wasm/react` & `firebird-wasm/vue`
- `createTable<T>(db, tableName, options?)` / `createOptimisticMutation(store)` in `firebird-wasm/svelte` & `firebird-wasm/solid`
- `<firebird-repl>`: `repl.optimisticStore = store`, `repl.editableTable = { table, primaryKey }`, `await repl.inspectOutbox()`, `await repl.editCell(...)`, and toolbar `Outbox` inspector.

### `db.registerVirtualTable(name, provider, options?)` — Declarative Virtual Tables & `/arrow` Federation

Mounts Apache Arrow IPC V5 buffers/streams, remote `serve-sync` `GET /arrow?sql=...` or JSON/JSONL/CSV HTTP URLs, inline CSV/JSONL text, or async JS iterables as SQL-queryable Firebird relations (`SELECT ... JOIN`, `GROUP BY`, indexes, CTEs):
- Returns `VirtualTableHandle` (`tableName`, `fields`, `rowCount`, `isStale()`, `ensureFresh()`, `refresh()`, `drop()`, `[Symbol.asyncDispose]()`).

### `db.createMaterializedView(name, selectSql, options?)` & `db.listMaterializedViews()`

Creates persistent, indexed Firebird materialized views tracked in `"FB_MATVIEWS$"` across `FirebirdBrowser`, `FirebirdLite`, and `ReplicaRouter`:
- Options: `{ primaryKey?, indexes?, refreshStrategy?: 'manual' | 'on-commit' | 'interval', watchTables?, intervalMs?, replaceExisting? }`
- Supports both `'full'` (`DELETE` + zero-copy Arrow / `IBatch` re-populate) and keyed `'diff'` refresh (`await mv.refresh({ mode: 'diff' | 'full' })` returning `{ mode, rowCount, inserted, updated, deleted, durationMs }`), `mv.query()`, `mv.liveIncremental()`, `mv.dispose()`, and `mv.drop()`.

### Streaming CSV / NDJSON <-> Apache Arrow IPC V5 Converters & CLI `export-arrow` / `import-arrow`

- Bounded-memory Web Streams transcoders (`batchSize` chunking without buffering full datasets in RAM): `ndjsonToArrowStream(src, opts?)`, `csvToArrowStream(src, opts?)`, `arrowToNdjsonStream(src, opts?)`, `arrowToCsvStream(src, opts?)`.
- CLI: `npx firebird-wasm export-arrow <uri> "<sql>" --out <file.arrow> [--gzip] [--json]` and `npx firebird-wasm import-arrow <uri> <table> --in <file.arrow> [--gzip] [--create-table] [--pk <col>] [--upsert] [--json]`.

### `createUndoRedoManager(db, options?)` & Framework Hooks (`useUndoRedo` / `createUndoRedo`)

Local-first per-user Undo / Redo stack with grouped action checkpoints (`await manager.run(label, fn)`), selective inverse row `undo()` / `redo()` (leaving concurrent background replication rows untouched), cross-tab `BroadcastChannel` synchronization (`broadcastChannel` on both `OptimisticMutationStore` and `UndoRedoManager`), `<firebird-repl>` `Undo` / `Redo` toolbar buttons (`repl.undoRedoManager = manager`), and reactive framework bindings (`useUndoRedo` in React/Vue; `createUndoRedo` in Svelte/Solid).

### Real-Time SSE Sync (`createSseReplicationHub` / `createSseReplicationClient`), Column-Level E2EE (`createColumnEncryptionTransformer`), Quantized Auto-Synced Hybrid Search & `syncDatabaseSchema()`

- **SSE Live Fanout (`GET /events`)**: `createSseReplicationHub({ publication, tenantGuard?, jwtResolver?, heartbeatIntervalMs? })`, `createSseReplicationClient({ baseUrl, authToken?, sinceLsn?, subscription?, onEntries? })`, and `syncWithPeer(db, url, { liveSse: true })` for zero-polling HTTP push with `Last-Event-ID` catch-up and per-subscriber tenant/RLS filtering.
- **Client-Side Column-Level E2EE**: `createColumnEncryptionTransformer({ columns, keys, activeKid })` (`encrypt`, `decrypt`, `rotateKey(newKid, newKey)`, `encryptRow`, `decryptRow`, `ColumnEncryptionError`) wrapping sensitive columns in `'enc:v1:<kid>:<base64>'` WebCrypto AES-256-GCM envelopes bound to `(tableName, primaryKey, columnName)` AAD while keeping routing/tenant columns cleartext on untrusted relays.
- **Auto-Synced Quantized Hybrid Vector + BM25 Search**: `createVectorIndex(db, { table, column, quantization?: 'none' | 'int8' | 'binary', autoSync?: boolean, persist?: boolean })`, `createFtsIndex(db, { table, columns, autoSync?: boolean, persist?: boolean })`, `asReplicationIndexHook()`, `quantizeVectorInt8()`, `dequantizeVectorInt8()`, `quantizeVectorBinary()`, `hammingDistance()`, and `hybridSearch()` with parameterized SQL `where` metadata pushdown.
- **Declarative Schema Diff & Push**: `syncDatabaseSchema(desiredSourceOrDdlSql, targetDb, { dryRun?, allowDestructive? })` (`DestructiveSchemaSyncError`, `introspectSqlScript`), CLI `npx firebird-wasm schema-diff <from> <to> [--sql | --json]` & `npx firebird-wasm schema-push <target> --from <uriOrSqlFile> [--dry-run] [--allow-destructive] [--json]`, and `<firebird-repl>` `searchIndexes()`, `previewSchemaDiff()`, & `applySchemaPush()`.

### Collaborative Presence (`createPresenceRoom`), Tamper-Evident Audit Chains (`createAuditLog`), Semantic RAG Cache (`createSemanticCache` / `packRagContext`) & PII Anonymizer / Seeder (`anonymizeDatabase` / `seedDatabase`)

- **Real-Time Collaborative Presence & Framework Hooks**: `createPresenceRoom({ roomId?, peerId, initialState?, ttlMs?, heartbeatIntervalMs?, broadcastChannel?, websocket?, httpSse? })` and `createPresenceHub()` over `BroadcastChannel`, WebSocket (`presence_update` / `presence_leave`), and HTTP/SSE (`GET /presence`, `POST /presence`, `event: presence`, isolated per tenant/JWT), plus `usePresence` (`firebird-wasm/react`, `firebird-wasm/vue`), `createPresence` (`firebird-wasm/svelte`, `firebird-wasm/solid`), and `<firebird-repl>` `repl.presenceRoom`.
- **Tamper-Evident Cryptographic Audit Log (`FB_AUDIT_LOG$`)**: `createAuditLog(db, { tables?, actorResolver?, signKey?, verifyKey?, signAlgorithm?: 'HMAC' | 'ES256' | 'EdDSA' })` (`record`, `wrapTable`, `asReplicationHook`, `recordEntries`, `verifyChain`, `merkleRoot`), `verifyAuditChain()`, `computeAuditEntryHash()`, `computeAuditMerkleRoot()`, `<firebird-repl>` `await repl.verifyAuditChain()`, and CLI `npx firebird-wasm verify-audit <uri> [--sign-key <secret>] [--json]`.
- **Persistent Semantic Query Cache, MMR Reranking & RAG Context Packer**: `createSemanticCache(db, { similarityThreshold?, ttlMs?, maxEntries?, quantization?: 'none' | 'int8' | 'binary', namespace? })` (`FB_SEMANTIC_CACHE$`), `mmrRerank(candidates, { diversityLambda?, limit? })` (plus `diversityLambda` on `vectorSearch` & `hybridSearch`), and `packRagContext(hits, { tokenBudget, dedupeOverlap?, formatCitation? })`.
- **Deterministic PII Anonymizer & FK-Aware Seeder**: `anonymizeDatabase(sourceDb, targetDbOrInPlace, { rules, seed? })` (`'email'`, `'full-name'`, `'phone'`, `'uuid'`, `'ip'`, `'redact'`, `'hash'`, `'number-jitter'`, `'null'`, or custom callback), `seedDatabase(db, { tables?, rowsPerTable?, seed?, overrides?, truncateFirst? })` (`sortTablesByForeignKeys`), and CLI `npx firebird-wasm anonymize` / `npx firebird-wasm seed`.

### Model Context Protocol (`createFirebirdMcpServer`), Incremental RAG Ingester (`chunkDocument` / `createRagIngester`), OpenTelemetry `/metrics` (`createOtelInstrumentation`) & Encrypted `.fbkp` Backups (`createEncryptedBackup`)

- **Guarded MCP Server & Agent Tooling**: `createFirebirdMcpServer(db, { allowWrites?, maxRows?, queryTimeoutMs?, audit?, auditActor?, apiKey? })` exposing JSON-RPC 2.0 `list_tables`, `describe_table`, `read_query` (strictly read-only `SELECT`/`WITH`), opt-in `write_query` (with `FB_AUDIT_LOG$` attestation), `explain_query`, and `hybrid_search` tools, `firebird://schema` / `firebird://table/{name}/sample` / `firebird://audit/head` resources, `firebird_sql_assistant` prompt, Web Fetch `fetchHandler`, `serveStdio()`, `<firebird-repl>` `repl.mcpTools()`, and CLI `npx firebird-wasm mcp [uri] [--allow-writes] [--audit] [--port <n>]`.
- **Markdown/Code-Aware Document Chunker & Incremental RAG Ingester**: `chunkDocument(text, { maxTokens?, overlapTokens?, charsPerToken?, strategy?: 'markdown' | 'recursive' | 'sentence' })` (`sha256HexSync`, heading breadcrumbs, 1-based line/char offsets) and `createRagIngester(db, { table?, embed, chunkOptions?, quantization?, persistIndexes?, semanticCache? })` (`ingestDocument`, `ingestMany`, `deleteDocument`, `askContext`) skipping unchanged chunks via SHA-256 diffing and maintaining `int8`/binary HNSW + BM25 indexes.
- **OpenTelemetry Tracing, W3C `traceparent` & Prometheus `/metrics`**: `createOtelInstrumentation({ db?, replicator?, tracer?, meter?, dbNamespace?, redactParams? })` (`recordQueryEvent`, `withSpan`, `getRecordedSpans`, `exportPrometheus`), `parseTraceparent()`, `generateTraceparent()`, `formatPrometheusMetrics()`, `<firebird-repl>` `await repl.prometheusMetrics()`, and HTTP `GET /metrics` + W3C `traceparent` propagation on `createHttpReplicationHandler` & `npx firebird-wasm serve-sync`.
- **Authenticated Encrypted `.fbkp` Backup Archives**: `createEncryptedBackup(dbOrBytes, { key, baseImage?, baseBackupId?, compress?, chunkSize?, pbkdf2Iterations?, includeAuditAttestation? })`, `verifyBackupArchive(archiveBytes, { key? })`, `restoreEncryptedBackup(archiveBytes, targetDb, { key, baseImage?, verifyAuditAfterRestore? })`, `isEncryptedBackupArchive()`, and CLI `npx firebird-wasm backup <uri> --out <file.fbkp> --key <pass>` / `npx firebird-wasm verify-backup <file.fbkp> [--key <pass>] [--restore-to <uri>]`.
- **Durable Transactional Job Queue, Cron Scheduler & Checkpointed Workflows (`M28 Item 1`)**: `createJobQueue(db, { defaultLeaseMs?, defaultMaxAttempts?, backoffBaseMs? })` (`enqueue`, `claimNext`, `complete`, `fail`, `extendLease`, `schedule`, `tickSchedules`, `processBatch`, `startWorker`, crash-safe `runWorkflow(workflowId, async (step) => step.run(key, fn))`, `stats`, `listDlq`), `parseCronExpression()`, `nextCronRunAfter()`, `<firebird-repl>` `jobQueueStats()`, and CLI `npx firebird-wasm worker <uri> [--queue <name>] [--max-jobs <n>]`.
- **Property Graph & Knowledge-GraphRAG Engine (`M28 Item 2`)**: `createKnowledgeGraph(db, { nodesTable?, edgesTable? })` (`upsertNode`, `upsertEdge`, `upsertSubgraph`, cycle-safe Firebird `WITH RECURSIVE` `neighbors`, weighted `shortestPath`, `pageRank`, Cypher-lite `compileGraphPatternSql()` & `matchPattern()`), `graphRagSearch(db, { query, queryVector?, embed?, maxHops?, tokenBudget? })`, and MCP `graph_search` (`enableGraphRag: true`).
- **Zero-Downtime Online Schema Migrations (`M28 Item 3`)**: `createOnlineMigrator(db, { id, table, primaryKey?, rules })` (`expand` installing bidirectional Firebird PSQL dual-write triggers `FB_OMIG_TRG$<TABLE>`, throttled keyset `backfill`, `verifyParity`, `contract`, `rollback`, `runAll`) over `renameColumn` / `transformColumn` / `computeColumn`, and CLI `npx firebird-wasm migrate-online <uri> --plan <fileOrJson> [--drop-source]`.
- **Adaptive Workload & Index Advisor (`M28 Item 4` & `Item 5`)**: `createWorkloadAdvisor(db, { captureLiveQueries?, maxTrackedQueries? })` (`recordSql`, `analyze`, `applyRecommendations`) combining `db.onQuery()`, `db.explain()` / `parseQueryPlan()`, and `RDB$INDICES` catalog inspection (`MISSING_FILTER_INDEX`, `UNINDEXED_FOREIGN_KEY`, `REDUNDANT_PREFIX_INDEX`, `INACTIVE_OR_STALE_INDEX`), MCP `advise_workload` (`enableAdvisor: true`), `<firebird-repl>` `adviseWorkload()`, and CLI `npx firebird-wasm advise <uri> [--sql <queries>] [--apply]`.
- **Time-Series Hypertable Policies, Gap-Filling & LTTB Downsampling (`M29 Item 1`)**: `createTimeSeriesStore(db)` (`FB_TS_POLICIES$`, `bucketQuery` with `'none' | 'null' | 'zero' | 'locf' | 'linear'` gap-filling, `downsampleQuery`, `registerPolicy`, incremental `refreshRollup`, sliding-window `applyRetention`), `parseBucketIntervalMs()`, `floorToBucket()`, `fillTimeGaps()`, peak-preserving `lttbDownsample()`, `registerTimeSeriesFunctions(db)` (`TS_BUCKET`), and `<firebird-repl>` `timeSeriesPolicies()`.
- **2D Spatial R-Tree Index, GeoJSON / WKT & Geodesic Search (`M29 Item 2`)**: `createSpatialIndex(db, { table, column, keyColumn?, persist?, autoSync? })` (`FB_SPATIAL_INDEX$`, `bboxSearch`, Haversine `knnSearch`, `withinRadius`, `asReplicationIndexHook`), `RTreeIndex`, `parseGeoGeometry()`, `toGeoJson()`, `toWkt()`, `haversineDistanceMeters()`, hole-aware `pointInPolygon()`, `polygonAreaSqMeters()`, `registerSpatialFunctions(db)` (`ST_DISTANCE_M`, `ST_DWITHIN`, `ST_CONTAINS`, `ST_INTERSECTS`, `ST_AREA_M2`, `ST_ASGEOJSON`), and `<firebird-repl>` `spatialIndexes()`.
- **CloudEvents v1.0 CDC & Signed Webhook Sink (`M29 Item 3`)**: `createChangeStreamSink(db, { sinkId, sink, tables?, batchSize?, maxRetries? })` (`FB_CDC_OFFSETS$`, `FB_CDC_DLQ$`, `flushOnce`, `rewind`, `listDlq`, `start`), `toCloudEvent()`, `createHttpWebhookSink({ url, secret?, format?: 'cloudevents-json' | 'cloudevents-ndjson' | 'arrow-ipc' })`, `signWebhookPayload()`, `verifyWebhookSignature()`, and CLI `npx firebird-wasm cdc-sink <uri> --webhook <url> [--secret <hmacKey>] [--sink-id <id>] [--format ...]`.
- **WinterCG Edge SQL Gateway & Key-Value Page VFS (`M29 Item 4`)**: `createEdgeSqlGateway(db, { apiKey?, jwtSecret?, jwksProvider?, readOnly?, allowDdl?, allowedTables?, maxRows?, cacheMaxAgeSec? })` exposing WinterCG `fetch(Request): Promise<Response>` (`GET /health`, `POST /query` with `ETag` `304 Not Modified` & `format: 'arrow'`, atomic `POST /batch`), plus `KeyValuePageVFS(store, { pageSize?, pagesPerChunk? })` coalescing Firebird pages onto async KV stores (Cloudflare Durable Objects, Deno KV).
- **System-Versioned Bitemporal History Tables (`M30 Item 1`)**: `createTemporalTable(db, { table, primaryKey?, historyTable?, initialNowMs? })` (`FB_THIST$<TABLE>`, `FB_TEMPORAL_META$`, PSQL `FB_TTRG$<TABLE>`, `enable`, `disable`, `setSystemTime`, `queryAsOf`, `queryBetween`, `diffRowHistory`, `revertRowAsOf`, `pruneHistoryBefore`), `rewriteTemporalSql()` (`FOR SYSTEM_TIME AS OF <ts>` / `BETWEEN <a> AND <b>`), `listTemporalTables(db)`, and `<firebird-repl>` `temporalTables()`.
- **Append-Only Event Sourcing Store, Snapshots & CQRS Projections (`M30 Item 2`)**: `createEventStore(db, { upcasters?, autoProject? })` (`FB_EVENT_STORE$`, `FB_EVENT_SNAPSHOTS$`, `FB_EVENT_PROJECTIONS$`, `appendToStream` with `expectedVersion` & `ConcurrencyConflictError`, `readStream`, `readAll`, `loadAggregate` with `snapshotEvery`, `registerProjection`, `runProjections`, `rebuildProjection`, `listProjections`), `fetchPersistedEventProjections(db)`, `<firebird-repl>` `eventProjections()`, and CLI `npx firebird-wasm projections [uri] [--json]`.
- **Zero-Code Introspected GraphQL & RESTful JSON Gateway (`M30 Item 3`)**: `createAutoApiGateway(db, { apiKey?, jwtSecret?, jwksProvider?, readOnly?, allowedTables?, maxLimit? })` serving `POST /graphql` (with DataLoader-style batched `WHERE col IN (...)` FK resolution without $N+1$ queries, `where` filters, and `insert`/`update`/`delete` mutations), `GET /graphql/sdl`, `/rest/<table>[/<id>]`, JWT `rls` enforcement, `GET /openapi.json` (OpenAPI 3.1), and CLI `npx firebird-wasm serve-api [uri] [--port <n>] [--openapi] [--sdl]`.
- **Multi-Database `ATTACH` Cross-DB SQL Federation & Sharded Scatter-Gather (`M30 Item 4`)**: `createDatabaseFederation(primaryDb)` (`attach(alias, dbOrUri)`, `detach(alias)`, `ATTACH '<uri>' AS <alias>` / `DETACH <alias>`, cross-DB `JOIN` / `GROUP BY`), plus `createShardedPool(shards, { shardKeyColumn, strategy?: 'hash' | 'range' })` (`fnv1aHash32`, `shardForKey`, `dbForKey`, `insert`, `execAll`, scatter-gather `query` with global `COUNT`/`SUM`/`MIN`/`MAX`/`AVG` + `ORDER BY` + `FIRST`, and live `rebalanceTable`).
- **CDN-Cacheable Electric `/v1/shape` Server, SSE, Subsets, Subqueries & Auto-DDL (`M31 Items 1–3`)**: `createWasmShapeServer(db, { tables, snapshotPageRows?, maxChunkRows?, liveTimeoutMs? })` (`Cache-Control: public, max-age=604800, immutable`, `ETag` `304`, `computeElectricCursor()`, `live_sse=true`, `DELETE /v1/shape`, `subset__where`/`subset__limit`/`subset__order_by` + `POST` subset snapshots, `IN (SELECT ...)` `move_in`/`move_out`, and exact `replica=full` `old_value`), plus `syncShapeToTable(..., { syncMode?: 'full' | 'progressive' | 'on-demand', autoCreateTable?, initialSubset? })` (`sync.requestSubset()`, `ensureTableFromElectricSchema()`).
- **Postgres `JSONB` GIN Index, `pg_trgm` Fuzzy Trigram Search & Prisma Driver Adapter (`M31 Items 4–5`)**: `createJsonGinIndex(db, { table, column, keyColumn?, autoSync? })` (`FB_JSON_GIN$`, `contains`, `hasKey`, `pathEquals`) + `registerJsonbFunctions(db)` (`JSON_VALUE`, `JSON_QUERY`, `JSON_CONTAINS`, `JSON_HAS_KEY`, `JSON_SET`, `JSON_STRIP_NULLS`, `JSON_TYPEOF`), `createTrigramIndex(db, { table, column, threshold?, autoSync? })` (`FB_TRGM_INDEX$`) + `registerTrigramFunctions(db)` (`SIMILARITY`, `WORD_SIMILARITY`, `LEVENSHTEIN`), `createFirebirdPrismaAdapter(db)` (`firebird-wasm/prisma`), monotonic `uuidv7()` / `ulid()` (`registerIdFunctions`), and `<firebird-repl>` `jsonGinIndexes()` & `trigramIndexes()`.
- **TanStack DB Collections, Algebraic `Z-Set` IVM, `pgwire` v3 Server, Electric Auth Proxy & `AGE` Property Graph (`M32 Items 1–5`)**: `createFirebirdCollection(db, opts)` + `electricFirebirdCollectionOptions(db, opts)` + `createLiveDifferentialView(opts)` (`firebird-wasm/tanstack-db`), `createIncrementalView(db, opts)` + `ZSet` (`FB_IVM_VIEWS$` `O(Δ)` incremental joins & `GROUP BY`), `createPgWireServer(db, opts)` + `createPgWireSession(db, opts)` (`firebird-wasm/pgwire`, CLI `serve-pgwire`), `createElectricProxy(upstream, opts)` + `createShapeWebhookSink(db, opts)` + `verifyShapeWebhookSignature()` (`FB_WEBHOOK_OUTBOX$`), `createGraphStore(db, opts)` (`FB_AGE_GRAPHS$` Cypher `*min..max` matching, Dijkstra `shortestPath`, `pageRank`, `connectedComponents`), and `<firebird-repl>` `incrementalViews()` & `graphs()`.
- **Collaborative `RGA` / `OR-Map` CRDTs, Apache Parquet `PAR1`, `pgwire` `COPY`, Declarative SQL `RLS` & Distributed `2PC` / Saga (`M33 Items 1–5`)**: `createCollaborativeDoc(db, opts)` + `createInMemoryCrdtDoc()` + `createRichCrdtConflictResolver()` (`FB_CRDT_DOCS$`), `writeParquet(rows, opts)` / `readParquet(bytes, opts)` / `exportParquet()` / `loadParquet()` / `createParquetVirtualTableProvider()` (`firebird-wasm/parquet`, CLI `export-parquet` & `import-parquet`), `pgwire` v3 `COPY FROM STDIN` / `COPY TO STDOUT` (`PGCOPY` binary, CSV, TSV) + `pg_catalog` introspection, `createRlsPolicyEngine(db)` (`FB_RLS_POLICIES$`, `setSessionContext`, `createPolicy`, `rewriteSelectSql`), `createTwoPhaseCommitCoordinator(db)` (`FB_2PC_TX$`, `createDatabaseParticipant`, `recoverPending`) + `executeSaga()`, and `<firebird-repl>` `rlsPolicies()` & `crdtDocs()`.
- **Apache Iceberg v2 Lakehouse, `pgwire` `LISTEN`/`NOTIFY` + `pgoutput`, `ltree` / Range Exclusion, Blind-Index E2EE & Pool / TypeORM (`M34 Items 1–5`)**: `createIcebergTable(opts)` (`FB_ICEBERG_TABLES$`, `appendRows`, `overwritePartition`, `evolveSchema`, `readSnapshot`, `expireSnapshots`, CLI `export-iceberg`), `pgwire` `LISTEN` / `NOTIFY` (`createPgWirePubSubHub`) + `START_REPLICATION ... LOGICAL pgoutput` (`decodePgOutputXLogData`), `createLtreeIndex(db, opts)` + `registerLtreeFunctions(db)` (`FB_LTREE_INDEX$`) + `createRangeExclusionIndex(db, opts)` (`FB_EXCLUSION_INDEX$`), `createSearchableEncryption(db, opts)` (`FB_BLIND_INDEX$`, `wrapDekWithKek` / `unwrapDekWithKek`), `createConnectionPool(factory, opts)` + `createFirebirdTypeOrmDriver(source)` (`firebird-wasm/typeorm`), and `<firebird-repl>` `icebergTables()` & `ltreeIndexes()`.
- **Electric Write-Path Ingest & Custom Mutators, Copy-on-Write Branching & 3-Way Merge, `pgwire` `SCRAM-SHA-256` / TLS / `PgBouncer` Pooler, `SPARSEVEC` / `ColBERT` / `PQ` Vectors & OLAP Sketches / Sequelize (`M35 Items 1–5`)**: `createElectricIngestServer(db, opts)` + `defineMutator()` + `createIngestWriteSender()` (`FB_MUTATION_LEDGER$`), `createCowPageStore(opts)` + `createBranchManager(db, opts)` (`FB_BRANCHES$`, `diffBranch`, `mergeBranch`, CLI `branch`), `createScramVerifier()` + `createScramSha256ClientExchange()` + `createPgCancelRegistry()` + `createPgWirePooler(pool, opts)` + `node:tls` `SSLRequest`, `parseSparseVec()` / `createSparseVectorIndex()` + `colbertMaxSim()` / `createColbertLateInteractionIndex()` + `trainPqCodebook()` / `encodePqVector()` / `adcDistance()` / `createPqVectorIndex(db, opts)` (`FB_VECTOR_PQ$`), `createHyperLogLog()` / `createCountMinSketch()` / `createTDigest()` / `createSketchStore(db)` + `registerSketchFunctions(db)` (`FB_SKETCHES$`), `createFirebirdSequelizeDialect(source)` (`firebird-wasm/sequelize`), and `<firebird-repl>` `branches()` & `sketches()`.
- **Atomic Multi-Shape Transaction Barriers, Delta Lake + DuckDB Analytical SQL, `pg_partman` Partitioning, Bi-Temporal Agentic Memory & Arrow Flight / MikroORM (`M36 Items 1–5`)**: `createAtomicMultiShapeSync(db, opts)` + `topologicalSortTablesByFk()` (`FB_SHAPE_BARRIERS$`), `createDeltaLakeTable(opts)` (`FB_DELTA_TABLES$`, `_delta_log`, `createCheckpoint`, `vacuum`, `readVersion`, CLI `export-delta`) + `rewriteAnalyticalSql()` / `executeAnalyticalSql()` (`QUALIFY`, `PIVOT`, `UNPIVOT`, `GROUP BY ALL`, `SELECT * EXCLUDE`), `createPartitionManager(db)` + `rewritePartitionedSelect()` (`FB_PARTITIONS$`), `createAgentMemoryStore(db)` (`FB_AGENT_MEMORY$`, `FB_AGENT_CHECKPOINTS$`), `createArrowFlightServer(db, opts)` + `createArrowFlightClient()`, `createFirebirdMikroOrmDriver(source)` (`firebird-wasm/mikro-orm`), and `<firebird-repl>` `deltaTables()` & `partitions()`.
- **Parameterized Merkle Sync Buckets, Roaring Bitmaps + `ASOF JOIN`, Dynamic Data Masking / Differential Privacy, `HALFVEC` / `DiskANN` & SQL/MED FDW / Knex.js (`M37 Items 1–5`)**: `defineSyncBucket()` + `buildBucketMerkleTree()` + `diffMerkleTrees()` + `createSyncBucketEngine(db, opts)` (`FB_SYNC_BUCKETS$`), `createRoaringBitmap()` + `createRoaringBitmapStore(db)` + `registerRoaringFunctions(db)` (`FB_ROARING_BITMAPS$`) + `rewriteAsofJoinSql()` / `executeAsofJoin()` / `executePositionalJoin()`, `createDataPrivacyEngine(db, opts)` + `fpeTokenize()` / `fpeDetokenize()` (`FB_MASKING_POLICIES$`, `FB_PRIVACY_BUDGET$`), `encodeHalfVec()` / `decodeHalfVec()` / `halfVecCosineDistance()` + `createMatryoshkaIndex()` + `createDiskAnnIndex(db, opts)` (`FB_DISKANN_INDEX$`), `createForeignDataWrapper(db, opts)` (`FB_FDW_SERVERS$`, `FB_FDW_TABLES$`), `createFirebirdKnexClient(source)` (`firebird-wasm/knex`), and `<firebird-repl>` `foreignTables()` & `maskingPolicies()`.
- **`Zero`-Style Query-Driven AST Sync & `HLC` Per-Column CRDTs, Zone Maps + Split-Block Bloom / `MATCH_RECOGNIZE`, `DBOS` Durable Workflows & `Zanzibar` ReBAC, `BITVEC`/`RaBitQ` + `GraphRAG` & `pg_graphql` / `Replicache` (`M38 Items 1–5`)**: `createZeroQuerySync(db, opts)` + `createHlcColumnCrdt(db, opts)` (`FB_QUERY_SUBSCRIPTIONS$`, `FB_HLC_META$`), `createZoneMapIndex(db, opts)` + `SplitBlockBloomFilter` (`FB_ZONEMAP_INDEX$`) + `executeMatchRecognize(db, opts)` + `rewriteGroupingSetsSql(sql)`, `createDurableWorkflowEngine(db, opts)` (`FB_DBOS_WORKFLOWS$`, `FB_DBOS_STEPS$`) + `createZanzibarEngine(db, opts)` (`FB_ZANZIBAR_TUPLES$`), `encodeBitVec()` / `decodeBitVec()` / `bitVecHammingDistance()` / `bitVecJaccardDistance()` + `createRaBitQIndex(db, opts)` (`FB_RABITQ_INDEX$`) + `createGraphRagEngine(db, opts)` (`FB_GRAPH_COMMUNITIES$`), `createGraphqlEngine(db)` (`FB_GRAPHQL_META$`), `createFirebirdReplicacheAdapter(db, opts)` (`firebird-wasm/replicache`), and `<firebird-repl>` `workflows()` & `zanzibarTuples()`.
