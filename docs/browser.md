# Browser Storage, Encryption & Snapshots

`FirebirdBrowser` (and `openDatabase()` in `firebird-wasm/browser`) runs the compiled Firebird SQL engine inside a browser tab or Web Worker, with pluggable durability, per-page WebCrypto encryption, instant snapshots, and multi-tab leader election.

---

## 1. Storage Backends Compared

| Backend | How to Open | Durability | Where It Runs | Notes |
|---------|-------------|------------|---------------|-------|
| **Origin Private File System (`OPFS`)** | `openDatabase('opfs://mydb')` | Immediate block-level writes (`SyncAccessHandle`) | Web Worker | Fastest durable option — no `persist()` step and no full-image memory copy |
| **IndexedDB (`IndexedDBVFS`)** | `openDatabase('idb://mydb')` *(or `new FirebirdBrowser('mydb')`)* | Atomic changed-page commits (500 ms auto-debounce + on `close()`) | Main thread or Worker | Works in every browser context; stores only dirty 8 KiB pages |
| **In-Memory (`MEMFS`)** | `openDatabase('memory://scratch')` | Ephemeral (discarded on `close()`) | Anywhere (Browser, Worker, Edge, Node) | Zero storage overhead; ideal for tests and transient caches |

For IndexedDB databases, auto-persistence is enabled by default (`autoPersist: true`, `autoPersistDebounceMs: 500`). Call `await db.persist()` at critical checkpoints if you want an immediate flush before the debounce timer fires.

---

## 2. AES-256-GCM Encryption at Rest

Both `IndexedDBVFS` and `OPFSVFS` support transparent per-page **AES-256-GCM** encryption via the browser's native WebCrypto API (`crypto.subtle`):

```ts
import {
  FirebirdBrowser,
  deriveEncryptionKeyFromPassphrase,
} from 'firebird-wasm/browser';

const salt = crypto.getRandomValues(new Uint8Array(16));
const key = await deriveEncryptionKeyFromPassphrase('correct horse battery staple', salt);

const db = new FirebirdBrowser('idb://vault', {
  worker,
  encryptionKey: key, // CryptoKey or 32-byte Uint8Array
});
```

Each page is encrypted in an `"FBE1"` envelope with a fresh 96-bit IV and `(pageNumber, pageSize)` bound as Additional Authenticated Data (AAD), preventing page-swap or truncation tampering in browser storage.

---

## 3. Snapshots, Page Diffs & Database Branching

Take zero-copy page snapshots, export compact binary deltas (`FBDF\x01`), restore in place, or fork isolated branches in milliseconds:

```ts
const before = await db.snapshot('before-migration');
await db.exec('DELETE FROM items WHERE archived = TRUE');
const after = await db.snapshot('after-migration');

// Compact binary page delta between two snapshots:
const deltaBytes = await db.exportDiff(before, after);

// Roll back in place:
await db.restoreSnapshot(before.id);

// Or fork an isolated copy-on-write branch database:
const previewDb = await db.branch('preview-branch');
```

For full 3-way row-level branching and merging across named branches (`create`, `checkout`, `diffBranch`, `mergeBranch`), use `createBranchManager(db)` (or `npx firebird-wasm branch`).

---

## 4. Importing & Exporting `.fdb` Images

Export a live database (even an in-memory `memory://` instance) as bytes or a `ReadableStream` without doubling peak memory:

```ts
// Single Uint8Array:
const imageBytes = await db.dumpDataDir();

// Streaming backup (supports large 50–200 MB OPFS databases):
const stream = db.dumpDataStream();

// Restore into another database (or pass `loadDataDir` at construction to seed once):
await targetDb.loadDataStream(stream);
```

---

## 5. Multi-Tab Sharing (`multiTab: 'shared'`)

```ts
const db = new FirebirdBrowser('idb://shared-app', {
  multiTab: 'shared',
  worker: () => new Worker(new URL('./engine-worker.js', import.meta.url)),
});
```

- **`'exclusive'` (default):** Acquires a Web Lock and rejects concurrent tabs with `DatabaseLockedError` after `lockTimeoutMs` (default `5000` ms).
- **`'shared'`:** Elects one leader tab to host the WASM engine and proxies queries, transactions, and `live()` event notifications to follower tabs over `BroadcastChannel`, failing over automatically if the leader tab closes.

---

## 6. Custom JavaScript SQL Functions (`ENGINE JS`)

Extend Firebird SQL at runtime with JavaScript functions or selectable procedures:

```ts
await db.registerFunction(
  'SLUGIFY',
  { args: [{ name: 'TXT', type: 'VARCHAR(200)' }], returns: 'VARCHAR(200)' },
  (txt) => String(txt ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
);

const { rows } = await db.query("SELECT SLUGIFY('Hello Firebird WASM!') AS SLUG FROM RDB$DATABASE");
// [{ SLUG: 'hello-firebird-wasm-' }]
```
