# Roadmap & PGlite gap analysis

electric-firebird's stated goal is "Firebird embedded in WASM, similar to
[PGlite](https://pglite.dev) for PostgreSQL".  This document audits how far
that goal actually is, compares the API surface against PGlite feature by
feature, and proposes a staged roadmap.

Last reviewed: 2026-12-25 (`v1.1.0` tagged & released).

---

## 1. Where the project actually stands

The engine submodule tracks **Firebird `master` (6.0.0)**; it was previously
pinned to a 5.0.3 commit.

### What changed in this pass

The C API used to be a stub — every function in
[`wasm/fb_wasm_api.cpp`](../packages/firebird-wasm/wasm/fb_wasm_api.cpp) was a
`TODO` that ignored its arguments, `fb_create_database()` returned a null
handle, and `fb_query()` returned a constant `{"columns":[],"rows":[]}`.  It is
now a real implementation written against Firebird's **public OO API**
(`IMaster`, `IProvider`, `IAttachment`, `ITransaction`, `IStatement`,
`IResultSet`, `IMessageMetadata`), which is the interface Firebird supports for
embedding — so the bridge needs **no changes to the Firebird source tree**:

| Export | Now |
|--------|-----|
| `fb_init` | acquires `IMaster`/`IUtil`, registers the statically linked engine with the plugin manager, resolves an `IProvider` |
| `fb_create_database` / `fb_attach_database` | real `IProvider` calls with a DPB (UTF8, dialect 3, 8 KiB pages) |
| `fb_execute(db, tx, sql)` | `IAttachment::execute` — **takes a transaction handle**; 0 means "run in your own, committed on success" |
| `fb_query(db, tx, sql)` | `prepare` → `openCursor` → `fetchNext`, decoding every column by its real Firebird type |
| `fb_start_transaction` / `fb_commit` / `fb_rollback` | real `ITransaction` calls; a failed commit rolls back so the handle is never left in limbo |
| `fb_last_error` | **new** — the engine's own message, via `IUtil::formatStatus` |
| `fb_detach_database` | rolls back anything still open, then detaches |

### What is verified, and what is not

Being precise about this matters, because the previous roadmap's ticks were
not:

- ✅ `fb_wasm_api.cpp` compiles clean (`-Wall -Wextra`) against the Firebird
  master headers, and exports all 11 entry points.
- ✅ All three WASM patches apply cleanly to master again (two did not — see
  below), and `build.sh` now fails loudly instead of skipping them.
- ✅ The TypeScript layer, its 30 browser tests, and the type definitions match
  the new ABI.
- ✅ **The WASM artifact builds.**  `firebird-embedded.wasm` (8.2 MB) +
  `firebird-embedded.js` (90 KB), linked with zero undefined and zero
  duplicate symbols.  Emscripten is vendored at `third_party/emsdk`.
- ✅ **The engine initialises in the browser.**  `_fb_init()` returns 0 against
  the real artifact: `IMaster` acquired, the statically linked engine
  registered with the plugin manager, an `IProvider` resolved.
- ✅ **The metadata layer is real code, not stubs.**  `build.sh` builds
  `gpre_boot` and preprocesses all 14 `.epp` sources under `src/jrd` and
  `src/dsql`; `fb_wasm_stubs.cpp` shrank from 1934 to 172 lines.
- ✅ **`_fb_create_database()` and full SQL execution work.**  Previously
  trapped with WASM's `function signature mismatch` (fixed below);
  `wasm.spec.ts` and `browser-engine.spec.ts` now drive full create → insert →
  select round-trips against the real engine.

### Also found during this review

| # | Issue | Status |
|---|-------|--------|
| 1 | `FirebirdBrowser.query(sql, params)` accepted `params` and **silently discarded them**, so the same code returned different results on Node and in the browser. | **Fixed** — parameters now bind through `fb_query_params` / `fb_execute_params` against the statement's declared metadata. |
| 2 | `FirebirdBrowserTransaction.exec/query` passed `dbHandle`, never `txHandle`, so statements did not run in the transaction they appeared to belong to and `rollback()` could not undo them. | **Fixed** — `fb_execute`/`fb_query` take a transaction handle and the TS layer threads it through. Covered by a test. |
| 3 | `persist()` rewrote the **whole** database, one IndexedDB transaction per page. | **Fixed.** One transaction for the whole import, and only changed pages are written. An interrupted persist now rolls back instead of leaving a half-written database. |
| 4 | Two tabs on the same origin both open `firebird_<name>` and both persist whole images. | **Fixed** — a Web Lock per database refuses the second tab (`multiTab: 'exclusive'`) or shares one leader engine over `BroadcastChannel` (`multiTab: 'shared'`). |
| 5 | JSON is the result ABI. | **Fixed.** Values are decoded by real type: BLOBs read (text as string, binary as base64 or `Uint8Array` over the side channel with `types: { binary: true }`), `NUMERIC`/`DECFLOAT`/`INT128` as exact decimal strings, `BIGINT` as a string once it exceeds `Number.MAX_SAFE_INTEGER`, dates as ISO-8601, and `FieldInfo` carries `name`, `type`, `typeName`, `subType`, `scale`, `length`, and `nullable`. |
| 6 | `loadFirebirdWasm()` caches one module in a module-level variable with no way to dispose it. | **Fixed** in 0.9.0 — `disposeFirebirdWasm()`, and the last `close()` of a transport's databases disposes the module. |
| 7 | Jest config sets `testPathIgnorePatterns: ["/src/browser/"]`, and there were no browser tests. | **Fixed** — 30 Playwright tests, see §5. |
| 8 | `e2e` resolved WASM artifact paths one directory too high (`../../../packages/...` from `e2e/server`). | **Fixed.** The WASM suite would have skipped and the server 404'd *even after a successful build*. |
| 9 | `build.sh` applied patches with `\|\| echo "(already applied or not applicable – skipping)"`. Patch 0002 was structurally corrupt (bad hunk headers) and 0003 had drifted, so **neither had ever been applied** to the tree being compiled. | **Fixed** — both regenerated against master, and the loop now distinguishes "already applied" from "does not apply" and exits non-zero on the latter. |
| 10 | `wasm.spec.ts` asserted `_fb_init()` returns 0 and that `_fb_query()` yields `columns`/`rows` arrays — both of which the *stub* satisfied by construction, so it could not tell a working engine from a stub. | **Fixed** — it now drives a create → insert → select round-trip and asserts the actual rows. |

### The create-database trap — root cause found and fixed

`_fb_create_database()` used to abort with WASM's `null function or function
signature mismatch`.  **Cause: `autoconfig.h` described the 64-bit host, not
the 32-bit target, and Firebird's memory pool sized its allocator header from
that.**

`autoconfig.h` is produced by a native x86-64 configure, so it recorded
`SIZEOF_VOID_P 8` and `SIZEOF_SIZE_T 8`.  The artifact targets wasm32, where
both are 4.  `build.sh` already knew this class of problem existed — it patched
`SIZEOF_LONG` 8 → 4 — but stopped there.

That is not cosmetic.  `common/classes/alloc.cpp` sizes its allocator header:

```cpp
#elif (SIZEOF_VOID_P == 4)
    FB_UINT64 dummyAlign;      // padding so MemHeader is 16 bytes
#endif
```

With the host's 8, the padding is omitted and `MemHeader` is 8 bytes instead of
16.  Every pool allocation then came back 8 bytes off a 16-byte boundary
(`ALLOC_ALIGNMENT` is 16) and the block arithmetic wrote past the ends of live
blocks.  One of those writes landed on `JProvider::pluginConfig`, whose vtable
pointer the engine then dereferenced.

A standalone probe (`wasm/fb_pool_probe.cpp`, `-DFB_WASM_POOL_PROBE=ON`)
allocates 16 blocks from the default pool with no engine involved:

| | before fix | after fix |
|---|---|---|
| Misaligned returns | 16 of 16 (all `ptr % 16 == 8`) | 0 |
| Blocks clobbered while live | 7 | 0 |
| Total problems | 23 | 0 |

Two further porting defects surfaced immediately behind it, both fixed:

- **C++ exceptions were disabled.**  Firebird signals every error by throwing
  (`Arg::Gds(...).raise()`) and catches internally to build status vectors.
  Emscripten disables exception support by default, so the first `throw`
  aborted at `___cxa_throw` — the engine could not report an error at all.
  Built with `-fwasm-exceptions` (native WASM EH: smaller and faster than the
  JS emulation, supported by all browsers since ~2022).
- **`PTHREAD_PROCESS_SHARED` is unsupported.**  Firebird requests it when
  setting up the shared memory its lock manager uses for inter-process access,
  and treats failure as fatal.  A single-process WASM instance has no second
  process to coordinate with, so `pthread_mutexattr_setpshared` and
  `pthread_condattr_setpshared` are overridden to succeed.  A macro cannot be
  used here (unlike `pthread_rwlockattr_setkind_np`) because `<pthread.h>`
  declares these and the macro would mangle the declaration.

With those three fixed, `fb_create_database()` no longer traps and reports
errors properly through `fb_last_error()`.  The next barrier is real:

```
fb_create_database: operating system directive pthread_create failed
-Not supported
```

Fixed by building with `-pthread` (Emscripten implements pthreads over Web
Workers and SharedArrayBuffer) plus `PTHREAD_POOL_SIZE=8`, so a thread is never
created on demand while its creator blocks waiting for it.

Two browser consequences to design around, neither affecting Node:
SharedArrayBuffer requires cross-origin isolation (COOP/COEP headers, which
`e2e/server/wasm-server.ts` can set), and a browser main thread cannot block on
a mutex — so in a browser the engine has to run inside a Worker.  That is
already on the roadmap as M4.

### The engine runs

`fb_create_database()` works, and so does a full round-trip through the C API:

```
fb_init          -> 0
create_database  -> 1
exec             -> 0  | CREATE TABLE items (id INTEGER, name VARCHAR(32))
exec             -> 0  | INSERT INTO items VALUES (1, 'alpha')
exec             -> 0  | INSERT INTO items VALUES (2, 'beta')
ROWS: {"columns":[{"name":"ID","type":496,"subType":0,"scale":0,"length":4,"nullable":true},{"name":"NAME","type":448,"subType":0,"scale":0,"length":128,"nullable":true}],"rows":[[1,"alpha"],[2,"beta"]]}
detach           -> 0
db file bytes    -> 2367488
```

Firebird creates a real database in Emscripten's filesystem, executes DDL and
DML, and returns rows decoded by the typed value mapping.

Getting here took seven porting fixes, in this order:

| # | Fix | Symptom |
|---|-----|---------|
| 1 | `SIZEOF_VOID_P`/`SIZEOF_SIZE_T` patched for wasm32 | pool handed out misaligned, overlapping blocks; corrupted `JProvider` |
| 2 | `-fwasm-exceptions` | first `throw` aborted at `___cxa_throw` |
| 3 | `pthread_mutexattr_setpshared` overridden | `PTHREAD_PROCESS_SHARED` unsupported, treated as fatal |
| 4 | `-pthread` + worker pool | `pthread_create failed` |
| 5 | Real libcds thread attachment | `INI_init` read the relation vector out of bounds |
| 6 | Real `sem_timedwait` | `sem_wait() failed -Operation timed out` |
| 7 | Builtin-only character sets (patch 0004) | `CHARACTER SET "SYSTEM"."SJIS_0208" is not installed` |
| — | `STACK_SIZE=8MB` | stack overflow during creation |

Two of these — 5 and 6 — were stubs whose stated reasoning had quietly
expired.  `ThreadData::init()` skipped attaching to the hazard-pointer GC that
the metadata cache depends on; `sem_timedwait` refused to wait because the
build "is single-threaded", which stopped being true at fix 4.  A stub written
for one set of constraints becomes a bug when the constraints change, and it
keeps working just well enough to hide where the real failure is.  Worth
re-reading the remaining stubs in that light.

Fix 7 is a deliberate trade-off, not a workaround.  Creating a database
instantiates every entry of `IntlManager::defaultCharSets` (see `ini.epp`),
but only the eight sets in `INTL_builtin_lookup_charset` are compiled into the
engine; the rest live in the separately loaded `fbintl` module, and Emscripten
has no dlopen.  Linking `src/intl` statically would be 29 files of mostly
codepage tables added to an artifact a browser must download, for encodings a
web app is unlikely to need.  Databases created by this build therefore define
only the builtin character sets — UTF8 among them.

### It runs in the browser too

The engine executes the same round-trip inside a Web Worker in Chromium,
asserted by Playwright against the real rows — `wasm.spec.ts`, "runs a full
create → insert → select round-trip inside a Worker".

A Worker is not a testing convenience, it is the only workable browser
configuration: `-pthread` means Firebird blocks on mutexes while opening a
database, and a browser main thread may not block, so a main-thread harness
deadlocks.  The main-thread engine tests were removed rather than left skipped
— they described a configuration that cannot work.  Two things follow from
this and are already in place:

- The test server sets COOP/COEP, because Emscripten's pthreads need
  SharedArrayBuffer, which browsers only expose to cross-origin isolated
  pages.  The Worker test asserts `crossOriginIsolated` explicitly, so a
  regression there fails on its own terms instead of as a confusing
  instantiation error.
- The Emscripten module needs `locateFile` inside a Worker: `importScripts()`
  leaves the worker's own URL as the base, so the runtime would fetch
  `firebird-embedded.wasm` from the site root and try to instantiate a JSON
  404 body.

### The public API drives the real engine

`FirebirdBrowser` now reaches the engine through an `EngineTransport`, with two
implementations:

- `DirectTransport` calls the WASM exports in the current thread.  Node uses
  it, the Worker uses it internally, a browser page can use it directly on the
  default single-threaded build (`firebird-embedded-st`), and the stub-ABI
  tests use it.
- `WorkerTransport` forwards over `postMessage` to a Worker built from
  `browser/worker-entry`.  Required for the threaded build (`threads: true`,
  which blocks on mutexes) and for `opfs://` databases (`FileSystemSyncAccessHandle`
  is Worker-only), and recommended whenever keeping the UI thread free matters.

The Worker owns Emscripten's filesystem, which is why filesystem access is part
of the transport rather than something the caller does — persistence copies the
database image between that filesystem and IndexedDB, and only the Worker can
read it.

Five tests exercise the public API against the real engine
(`browser-engine.spec.ts`): a `CREATE TABLE`/`INSERT`/`SELECT` round-trip,
transaction commit, transaction rollback actually undoing a write, Firebird's
own diagnostic reaching the caller for invalid SQL, and — the one that matters
for a browser database — **data surviving a page reload** via IndexedDB, read
back on a fresh WASM instance with an empty filesystem.

The 30 stub-ABI tests kept passing through the refactor unchanged, which is
what makes them worth having: they pin marshalling, pointer ownership and
error handling independently of whether an artifact exists.

### Parameterised queries

`query(sql, params)` and `exec(sql, params)` bind `?` placeholders on both
backends, closing the gap that made the browser build refuse parameters.

Two decisions shape the implementation:

- **Parameters cross as one packed binary buffer**, not JSON — a count, then
  per parameter a null flag, a length and UTF-8 bytes.  The C side needs no
  parser and there is no escaping to get wrong.  Every length is checked
  against the remaining bytes, because this data crosses the JS/WASM boundary
  and a malformed buffer must produce an error rather than an out-of-bounds
  read.
- **Values are sent as text and converted by the engine.**  The statement's
  own input metadata is used unchanged and each value is passed through
  `IUtil::convert` from VARCHAR to the declared type — the same conversion a
  SQL string literal gets.  One code path therefore serves integers, decimals,
  booleans and dates, and the rules are Firebird's rather than a
  reimplementation of them.

  The first attempt instead rebuilt the input metadata as all-VARCHAR with
  `IMetadataBuilder`, which many drivers do.  The engine rejected the result
  with a bare "internal error".  Bisecting with an empty parameter list showed
  `prepare` + `IStatement::execute` was fine, so the fault was the fabricated
  message.  Describing the message is the engine's business; converting the
  values is ours.

Consequences worth knowing:

- `null` and `undefined` both bind SQL NULL — JavaScript uses them
  interchangeably for "absent", and accepting only one would be a trap.
- Binary parameters (`Uint8Array`, `ArrayBuffer`) go as their own bytes,
  marked as bytes, into a `BLOB` or an `OCTETS` column; any other column
  refuses them rather than reading bytes as text.
- A parameter-count mismatch is reported against the prepared statement
  ("expects 1 parameter but 2 were supplied") instead of surfacing as an
  obscure engine failure.

### What is still open

Typed results, multi-statement `exec()`, `affectedRows`, `tx.rollback()`,
multi-tab safety and live queries have all landed since this list was
written; what remains:

- ~~Live queries (§M4).~~ Done in 0.3.0: `db.listen`, `db.notify` and
  `db.live`, on `POST_EVENT`, once event delivery under Emscripten was fixed.
- ~~Two tabs cannot *share* a database.~~ Done: `multiTab: 'shared'` elects one
  tab to run the engine and serves the rest over a `BroadcastChannel`. The
  default is still `'exclusive'`, so sharing is opt-in.
- ~~A typed *binary* result encoding, so exact numerics need not travel as
  strings at all.~~ Done without replacing the JSON wire format (see M2 and
  [plans/typed-results.md](./plans/typed-results.md)): generated row
  constructors, opt-in `types:` conversions, and a binary side-channel for
  BLOBs (`types: { binary: true }`). (Parameters already go the other way in
  binary where it is exact; see M2.)
- ~~A build without `SharedArrayBuffer`.~~ Built: `firebird-embedded-st`
  runs with no COOP/COEP headers, the demo and `firebird-quake2` run it on
  GitHub Pages, 0.8.0 ships it beside the threaded build, and it is now the
  default (M6).
- ~~`loadFirebirdWasm()` caches one module process-wide with no way to
  dispose it.~~ Disposed in 0.9.0: `disposeFirebirdWasm()`, and closing a
  transport's last database disposes its module.
- ~~Only the built-in character sets are compiled in, and the UNICODE collations~~
  ~~do not work.~~ `UNICODE`, `UNICODE_CI` and `UNICODE_CI_AI` collations now work by default (`FB_WASM_ICU_COLLATION=ON`, §6); the 48 extra legacy character sets remain opt-in (`-DFB_WASM_FULL_INTL=ON`).

- ~~ElectricSQL sync (§M5)~~ — the project's namesake. Done: shapes sync in
  from Postgres through Electric and from a Firebird server through
  `firebird-wasm/electric-server`, and writes go back through
  `createWriteQueue`.

### Persistence is atomic and incremental

`importDatabase()` used one IndexedDB transaction *per page*, after a `clear()`.
For a 2.3 MB database that is roughly 289 transactions, and it is not atomic:
a tab closed midway leaves some pages new and some old, which is a corrupt
database with no way back.

It now runs as a single transaction, which IndexedDB guarantees is
all-or-nothing, and writes only pages whose bytes actually changed — comparing
against what is stored rather than an in-memory copy, so the comparison is
exact and costs no memory proportional to the database.  The common case, a
few dirty pages in a large database, goes from O(database) to O(changes).

Three tests pin the behaviour, and they measure rather than assume:

- write counting instruments `IDBObjectStore.prototype.put`, so it observes
  what reaches IndexedDB.  Re-importing an identical image performs one write
  (the metadata record); changing one page of three performs two.
- shrinking an image removes the pages past the new end.
- aborting the transaction partway — standing in for a tab closing
  mid-persist — leaves the *previous* image completely intact, with no page of
  the failed write visible.

### Writes persist without being asked

`persist()` used to run only on `close()` and when called explicitly, so
closing a tab — the usual way to leave a page — lost everything written that
session.  It now runs automatically after writes, debounced (500 ms by
default) so a burst of statements costs one persist.

`autoPersist` defaults to **on**: silently losing committed data is a worse
default than the cost of writing it.  `autoPersist: false` restores the old
behaviour.

The flush also hooks `visibilitychange` → hidden and `pagehide`.
`visibilitychange` is the one to rely on — it fires when a mobile browser
backgrounds an app, where `beforeunload` and `unload` frequently do not fire
at all.  Neither event can await an async write, so that path is best-effort;
that is precisely why writes are *also* persisted on a debounce rather than
only at the end.

Two details that would otherwise bite:

- Persists are serialised.  Two overlapping runs both read the image and write
  the same store, and the later one finishing first would roll the database
  back to an older state.  A write arriving mid-persist sets a flag so another
  persist follows, since the image already written does not contain it.
- Background persists have no caller to reject into.  Failures go to
  `onPersistError` (default `console.error`) rather than becoming unhandled
  rejections, because a silent failure here *is* data loss.

`close()` cancels the pending timer, detaches the listeners and waits for any
persist already running, so nothing can write after the engine has gone.

### exec() runs scripts

`exec()` takes a script and returns one result per statement, which is what
makes it usable for migrations.  Each statement runs in its own transaction,
so a failure part-way leaves earlier statements committed — the same as
`isql`.

Splitting is the whole problem.  Cutting on `;` corrupts scripts rather than
merely failing them, so the splitter tracks string literals (including `''`
escapes), quoted identifiers, line and block comments, and `SET TERM`.

`SET TERM` matters more than it looks: it is how Firebird lets a PSQL body
contain its own semicolons, so a splitter that ignores it cuts every stored
procedure and trigger in half — which is most of what a real migration
contains.  A test creates a procedure through `exec()` and then calls it, so
the body is proven to have survived rather than merely looking intact.

Parameters are rejected for a multi-statement script.  It is not that binding
would be hard; it is that there is no way to say which statement a value
belongs to, and guessing would be worse than refusing.

`exec()` returning an array is a change from the single `ExecResult` added a
commit earlier.  It matches PGlite, where `.exec()` is the script runner and
`.query()` is the parameterised one; callers that ignore the return value are
unaffected.

### Result columns are described

`FieldInfo` used to carry only `name`, which left a real ambiguity: a
`NUMERIC(10,2)` arrives as the string `"20.25"` — deliberately, to keep it
exact — and that is indistinguishable from a `VARCHAR` containing digits.  The
engine knew the difference and threw it away.

Each column now reports `type`, `typeName`, `subType`, `scale`, `length` and
`nullable`.

`typeName` is not just a lookup table.  Firebird stores `NUMERIC` and `DECIMAL`
as scaled `SMALLINT`/`INTEGER`/`BIGINT`/`INT128`, so the raw type code for a
`NUMERIC(10,2)` says BIGINT.  Reporting `NUMERIC` when the scale is non-zero is
what actually tells a caller that `"20.25"` is an exact number rather than
text.  The engine test asserts exactly that distinction: `PRICE` is `NUMERIC`
with scale −2, while a `BIGINT` past 2^53 — which also arrives as a string —
is `BIGINT` with scale 0.

The fields on `FieldInfo` are optional because the Node.js native driver does
not expose them; the WASM backend fills them in.

### It is on npm

`firebird-wasm@0.1.0` is published, and `v0.1.0` is tagged on GitHub with the
engine attached as a release asset.

```bash
npm install firebird-wasm
```

The package ships the compiled engine, so nobody has to run Emscripten to try
it: 66 files, 3.1 MB packed, 9.0 MB unpacked, almost all of it
`firebird-embedded.wasm`.

Two things about the packaging are worth recording, because both would have
shipped broken.

Without a `files` field npm walks the package directory, and the first
`npm pack --dry-run` measured **13,545 files and 458 MB** — the entire Firebird
source submodule and every build tree. It is now restricted to `dist`, the
README and the licence.

More subtly, `npm run build` compiles TypeScript but does *not* produce
`firebird-embedded.wasm`, which comes from a separate hour-long Emscripten
build. Publishing after a plain build yields a package that installs perfectly
and then 404s the engine in every consumer's browser, with no signal at publish
time. `scripts/check-publish.mjs` runs from `prepublishOnly` and refuses that,
and it prints the build order — which is not the obvious one, since `clean`
deletes `dist` and so must run *before* `build:wasm`.

The native driver moved to `optionalDependencies` in the same pass. It was a
hard dependency, so anyone installing this for the *browser* engine was made to
install a native module needing Firebird's client library. `npm install
firebird-wasm --omit=optional` now pulls four packages, builds nothing, and the
browser entry point works.

Verified against the real registry rather than a local tarball: installed into
an empty project, created a database, and read back `NUMERIC(10,2)` as the
exact string `"20.25"`. The published shasum matches the tarball that was
tested before release.

### Live queries: what was blocking them

**Solved, and shipped in 0.3.0** (`db.listen`, `db.notify`, `db.live`): the
engine now delivers every event, not only the first. What follows is kept as
the record of how the fault was narrowed down.

Attempted, and stopped at a specific engine-side wall.  The work is on the
`events-wip` branch (`fedbd8e`) rather than `main`, because the C API is
complete and correct and still cannot fire.

The intended design is unchanged and still right: Firebird posts events with
`POST_EVENT` from a trigger, delivered **after the posting transaction
commits**, so a subscriber only ever hears about data that survived.  A C API
of `fb_events_subscribe` / `fb_events_poll` / `fb_events_cancel` sits over
`IAttachment::queEvents`, with the callback doing the least work that is
correct on an engine thread — copy counts under a mutex, set a flag — and the
poll doing the re-arming, because re-arming from inside the callback means
calling into the engine from the engine's own callback thread.

What was measured, in order:

| Step | Result |
|------|--------|
| Event manager initialisation | **Works.** Creates its shared-memory region in MEMFS (`fb_event_0100…`, 64 KB) |
| `queEvents` registration | **Works.** The hand-built event block is accepted; layout verified byte by byte |
| Watcher thread start | **Works.** `EventManager::watcher_thread` starts |
| First delivery | **Works.** One loop iteration, `PRB_pending` seen, `deliver()` called, callback invoked |
| Every delivery after the first | **Never happens.** The watcher never iterates again |

The watcher is stuck inside `SharedMemoryBase::eventWait`, whose internal loop
exits only when the event counter changes.  The counter never changes, so
`eventPost` is not reaching the watcher's event after the first delivery.

Shared memory itself is not the problem: the watcher observed `PRB_pending`
set by a different thread, so the mapping is genuinely shared.  That narrows
the fault to the wakeup path rather than to Emscripten's `mmap`.

Two findings worth keeping even if the approach changes:

- **The baseline count is 1, not 0.**  An event that had never been posted
  reported a count of 1 on the first delivery.  Any implementation must treat
  the first delivery as a baseline and subtract it; reading it as a real event
  — which an earlier revision of this code did — reports a phantom event per
  subscription at startup.
- **Bounding the indefinite wait does not help.**  `eventWait` calls
  `pthread_cond_wait` with no timeout, which looks exactly like the
  `sem_timedwait` problem fix 6 solved during the port.  Giving it a 50 ms
  timeout instead changes nothing, because `eventWait` loops internally on the
  same condition: the timeout spins there rather than returning to the
  watcher.  Reverted.

#### To pick this up again *(Resolved in 0.3.0 — historical notes kept for porting context)*

> **Resolved in 0.3.0:** Live queries (`db.live()`), `listen()` / `notify()`, and zero-config `FB_LIVE$` trigger wiring all shipped (see §3 Gap 1 and M7). The notes below record the investigation right before the `fb_events_poll` / poster wake-up fix landed.

1. **The one open question (at the time):** why did `eventPost` not advance the counter that
   `eventWait` blocks on?  Everything above it is in place.  Start in
   `src/common/isc_sync.cpp` — `eventPost`, `eventClear` and `event_blocked` —
   and instrument the poster, not the waiter; the waiter's behaviour is
   already understood.

   **The pthread primitive is not the fault — do not spend a rebuild
   re-testing it.**  A standalone Emscripten program reproducing the exact
   shape of these four functions — a process-shared mutex and condvar, a
   waiter looping on `count < value`, a poster incrementing and broadcasting —
   wakes correctly **five times out of five posts**.  Two things fell out of
   writing it:

   - `pthread_mutexattr_setpshared` and `pthread_condattr_setpshared` really do
     return `ENOTSUP` (138) under Emscripten, which is why
     `fb_wasm_stubs.cpp` overrides both to return success.  That stub is load-
     bearing: without it `eventInit` returns `FB_FAILURE` before ever calling
     `pthread_mutex_init`, and `src/jrd/event.cpp:612` raises on that failure.
   - With the stub in place the attributes are simply default ones, and default
     condvars wake repeatedly.  So the fault is above the primitive, in the
     event manager's own protocol — the watcher loop, the event block, or which
     `event_t` the poster reaches — not in Emscripten's threading.
2. **The feedback loop is slow.**  Each hypothesis costs an incremental
   rebuild of the engine, a few minutes with a warm build tree and about an
   hour without one.  Batch the diagnostics: print from the poster and the
   waiter in one build rather than one question per rebuild.
3. **The JavaScript layer is unwritten but unblocked.**  Once delivery works,
   what remains is a Worker that polls `fb_events_poll` and pushes to the main
   thread, plus a `live()` API that re-runs a query when named events fire.
   None of it depends on the unknown above.
4. **There is a fallback that works today.**  Re-running registered queries on
   a timer, or after any local write, covers a single tab reacting to its own
   writes — the common case — without any engine event at all.  It is not
   `POST_EVENT` integration and would not see changes made by another
   connection, but nothing here blocks it.

---

## 2. Feature comparison with PGlite

Legend: ✅ shipped · 🟡 partial · ❌ missing · n/a not applicable

### Core query API

| Capability | PGlite | electric-firebird | Notes |
|---|---|---|---|
| `query(sql, params)` | ✅ | ✅ | `?` placeholders on both backends |
| Template-literal `` sql`…` `` tag | ✅ | ✅ | Values bind as `?` parameters; fragments nest. `sql.identifier()` quotes names, `sql.join()` expands `IN` lists, `sql.unsafe()` is the named escape hatch |
| `exec(sql)` multi-statement script → array of results | ✅ | ✅ | Splitting respects strings, identifiers, comments and `SET TERM` |
| `rowMode: 'object' \| 'array'` | ✅ | ✅ | Per query, on both backends. Names stay in `fields`. Worth it less for speed (1.1× on 10k rows, since the generated constructor already made object building cheap) than for `SELECT a.ID, b.ID`, which object mode can only half-represent |
| `queryStream(sql, params, options)` | — | ✅ | Async-iterable cursor batching (`batchSize` default 500) on both backends and inside transactions; breaking out of `for await` closes the cursor and finishes the transaction immediately |
| Custom `parsers` / `serializers` | ✅ | ✅ | `types: { bigint, dates, binary, parsers, serializers }` on both backends (`FirebirdBrowser` and `FirebirdLite`). Parsers key on the Firebird type code and replace the built-in conversion; serializers are a list, because an outgoing parameter has no declared type to key on |
| `describeQuery()` | ✅ | ✅ | Prepares and drops the statement, executing nothing. Both backends report full input `params` (`FieldInfo[]`) and output `fields` (`FieldInfo[]`) metadata plus the statement kind |
| Typed field metadata (`dataTypeID`) | ✅ | ✅ | `FieldInfo` carries type, typeName, subType, scale, length, nullable |
| Affected-row count | ✅ | ✅ | `exec()` returns `{ affectedRows }` |
| Binary / BLOB values | ✅ | ✅ | Text BLOBs as strings, read and written (a string parameter into a BLOB column is written as a blob); binary as base64 by default, or `Uint8Array` with `types: { binary: true }`, which carries the bytes beside the JSON rather than through it — 6.3× faster to decode on a blob-heavy result set, and transferred rather than cloned across a Worker |

### Transactions

| Capability | PGlite | electric-firebird | Notes |
|---|---|---|---|
| `transaction(cb)` with auto commit/rollback | ✅ | ✅ | Statements are bound to the transaction handle; commit/rollback paths tested |
| Explicit `tx.rollback()` | ✅ | ✅ | Abandons the transaction without throwing. Both backends since b6accb4 — the Node one had only `exec` and `query` before that, so this row was optimistic |
| Isolation levels | ✅ | ✅ | Honoured by both backends since 0.1.1. The browser path builds a TPB through `IXpbBuilder`; `READ_COMMITTED` includes `isc_tpb_rec_version` rather than leaving the choice to the engine |

### Storage & persistence

| Capability | PGlite | electric-firebird | Notes |
|---|---|---|---|
| In-memory / ephemeral database | ✅ `memory://` | ✅ | `new FirebirdBrowser('memory://')` — no IndexedDB store is opened, no lock is taken, `persist()` is a no-op, and the file is discarded on `close()`. The engine already ran from memory; what this removes is the durability copy |
| Node filesystem | ✅ `file://` | ✅ | Via the native driver, not WASM |
| IndexedDB | ✅ `idb://` | ✅ | One transaction per persist, only changed pages written |
| OPFS | — | ✅ | `opfs://name`. The engine's own reads and writes land in an OPFS file through a custom Emscripten filesystem backed by sync access handles, so there is no image copy and no persist step at all; on the default single-threaded build (`firebird-embedded-st`), views onto the WASM `ArrayBuffer` heap are passed directly with zero scratch-buffer copy |
| Incremental / dirty-page writes | ✅ | ✅ | Pages compared against what is stored |
| Durability tuning | ✅ `relaxedDurability` | ✅ | `autoPersist` + `autoPersistDebounceMs` |
| `dumpDataDir()` on the DB object | ✅ | ✅ | Returns the live image as a `Uint8Array` — read from the engine's filesystem, so unpersisted writes are included and a `memory://` database can be dumped at all |
| `loadDataDir` at construction | ✅ | ✅ | Seeds a database that does not exist yet; a stored one always wins, so passing it on every load seeds once instead of resetting the user's data every reload |

### Concurrency & reactivity

| Capability | PGlite | electric-firebird | Notes |
|---|---|---|---|
| Multi-tab sharing (worker + leader election) | ✅ `PGliteWorker` | ✅ | `multiTab: 'shared'` elects one tab over the existing Web Lock and proxies the rest to it over `BroadcastChannel`. The default `'exclusive'` refuses the second tab rather than letting it overwrite the first, so neither mode corrupts anything |
| Web Worker offloading | ✅ | ✅ | `WorkerTransport` forwards to `serveEngine`. Optional on the default single-threaded build (`firebird-embedded-st`), which runs on the page thread or in a Worker; required for `opfs://` (sync access handles are Worker-only) and for the threaded build (`threads: true`, which blocks on mutexes) |
| Live / reactive queries | ✅ `live` extension | ✅ | `db.live(sql, { events }, onChange)` re-runs the statement when a named event fires. Event names are the caller's to give: nothing in Firebird connects a posted event to the tables a query reads |
| `listen()` / `notify()` | ✅ | ✅ | `db.listen(names, cb)` and `db.notify(name)`, over the `fb_events_*` C API. Counts rather than individual events: two posts in quick succession arrive as one call with a count of 2. Delivery is after the posting transaction commits |
| Sync with a server | ✅ (ElectricSQL) | ✅ | `firebird-wasm/electric`'s `syncShapeToTable` and `syncShapesToTables` follow Electric shapes into tables, from Postgres through Electric or from a Firebird server through `firebird-wasm/electric-server`. Writes go back through `createWriteQueue`: applied locally at once, sent to the app's API, kept over the sync until they come back |

### Packaging & ecosystem

| Capability | PGlite | electric-firebird | Notes |
|---|---|---|---|
| Prebuilt WASM on npm | ✅ | ✅ | `npm install firebird-wasm` ships the engine |
| CDN distribution | ✅ | ✅ | `cdnArtifacts()` gives the jsDelivr/unpkg URLs and their `locateFile`; both builds tested from another origin |
| Bundler guides (Vite/webpack) | ✅ | ✅ | Vite, webpack, esbuild and Next.js in [integration.md](./integration.md); `examples/vite` and `examples/webpack` are built and run in CI |
| Framework & state adapters | ✅ | ✅ | `firebird-wasm/react`, `/vue`, `/svelte`, `/solid`, `/tanstack` (TanStack Query & TanStack DB), and `/rxdb` (`getRxStorageFirebird`) |
| ORM / query-builder support | ✅ | ✅ | `firebird-wasm/kysely` (`FirebirdDialect`, `createKysely`) and `firebird-wasm/drizzle` (`drizzle`, `firebirdTable`) run against both `FirebirdBrowser` and `FirebirdLite`, with `?` parameter binding, `OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`, multi-row `INSERT … SELECT … FROM RDB$DATABASE UNION ALL …`, `UPDATE OR INSERT … MATCHING`, `RETURNING`, transactions + savepoints, cursor streaming, and system-table introspection |
| Extensions / UDRs, Vector, FTS & Replication | ✅ | ✅ | Native C++ `ENGINE JS` UDR bridge (`db.registerFunction` / `db.registerProcedure`), `firebird-wasm/vector` (HNSW ANN + SQL UDRs), `firebird-wasm/fts` (Okapi BM25 + RRF hybrid search), and `firebird-wasm/replication` (logical journal + native `"FBCHANGELOG\0"` / `IReplicator`) |
| REPL component | ✅ | ✅ | `<firebird-repl>` in `firebird-wasm/repl`, a custom element with Schema, Migrations, Profiler, Query Plan, and Replication inspector tabs |

### Where Firebird can beat the comparison

Worth stating, because "catch up with PGlite" is not the only axis:

- **Events.** Firebird's `POST_EVENT` is a server-side push primitive with no
  Postgres-in-WASM equivalent constraint — a natural, cheap base for live
  queries.
- **Multi-generational architecture.** Readers never block writers, which maps
  well onto a browser where a background persist must not stall the UI.
- **Single-file databases** with no `initdb` step: a Firebird database *is* the
  file, so `loadDataDir`-style import is just writing bytes — no template
  cluster to ship. This should make the artifact meaningfully smaller than a
  Postgres build.

---

## 3. Gaps ranked

By "how much damage does this do to a user who tries the README today".

### Resolved

Every gap this section originally listed as damaging has been closed, in the
order it was ranked:

| # | Gap | Resolution |
|---|-----|------------|
| 1 | The engine doesn't run | Seven porting fixes; see [porting.md](./porting.md) |
| 2 | Silently-ignored query parameters | `fb_query_params` / `fb_execute_params`, bound via the statement's declared metadata |
| 3 | Transactions that don't transact | `fb_start_transaction` / `commit` / `rollback`, with statements bound to the handle |
| 4 | Multi-tab data loss | An exclusive Web Lock refuses the second tab |
| 5 | Whole-image, non-atomic persistence | One IndexedDB transaction, changed pages only |
| 6 | Lossy JSON ABI | Still JSON, but every column is now described and exact numerics survive as strings |

### Current

Nothing here produces a wrong answer. Ranked by how much they limit what can
be built:

1. ~~**No live queries.**~~ Fixed in 0.3.0: `db.live()` re-runs a query
   when a `POST_EVENT` it names fires, and `listen()` / `notify()` are there
   for everything else. §1 records how the delivery fault was found.
2. ~~**Two tabs cannot share a database.**~~ Fixed: `multiTab: 'shared'` elects
   one tab to run the engine and serves the rest from it. What remains is that
   the default is still `'exclusive'`, so sharing is opt-in.
3. ~~**9 MB artifact, unbudgeted.**~~ Budgeted: `scripts/size-budget.mjs`
   fails CI past 9.5 MB raw or 3.2 MB gzipped (2.05 MB with brotli). Still
   the first thing anyone notices.
4. ~~**The module cannot be disposed.**~~ Fixed in 0.9.0.
   `disposeFirebirdWasm(mod)` detaches every database, shuts the engine down
   (`fb_dispose`, which calls `fb_shutdown`), ends the threaded build's
   workers and drops the module; the transports count their databases, and
   the last `close()` disposes an unowned module.  Two things held a dropped
   threaded module: its 32 workers, and the main thread's
   `Atomics.waitAsync` on its mailbox, which only Emscripten's
   `terminateRuntime` settles.  Over ten cycles in Node, RSS levels off at
   about 200 MB (without threads) and 300 MB (threaded).
5. ~~**Only built-in character sets, and no working UNICODE collations.**~~
   **Solved and shipped in 0.11.0 (`FB_WASM_ICU_COLLATION=ON`)** — `UNICODE`,
   `UNICODE_CI` and `UNICODE_CI_AI` collations now work out of the box (see
   [PR #12](https://github.com/mariuz/electric-firebird/pull/12) and §6); the
   43 extra table-driven legacy character sets remain opt-in via
   `-DFB_WASM_FULL_INTL=ON`.
   How we got here:

      `src/intl` **compiles and links cleanly under Emscripten** — all 29 files,
      no errors. Cost, measured rather than estimated: **+616 KB raw, +245 KB
      gzipped (+8.3%)** for all 47 charsets and their collations.
      `-DFB_WASM_FULL_INTL=ON` builds it; the option warns that it currently
      enables nothing.

      Measuring it took three attempts and the first two both reported *zero
      bytes*. Nothing references the module's entry points when it is linked in
      rather than `dlopen`ed, so the linker discarded the whole subsystem; and
      an anchor array holding their addresses is not itself a root, so that was
      discarded too, taking them with it. Only an exported function reaching
      the array made the code survive — `wasm/fb_wasm_intl_anchor.cpp`. A size
      measurement of dead-stripped code measures nothing.

      **Update — most of it now works.** `-DFB_WASM_FULL_INTL=ON` builds an
      engine with **48 character sets instead of 5**: WIN1251, the ISO8859
      family, the DOS codepages, SJIS, EUC-J and the rest, with their
      collations. `CREATE DATABASE` succeeds and `CREATE TABLE ... CHARACTER
      SET WIN1251` works. Three pieces made that happen:

      - `wasm/fb_wasm_mod_loader.cpp` replaces `common/os/posix/mod_loader.cpp`.
        `IntlManager` still looks its entry points up by name through
        `ModuleLoader`, and now gets back a module whose `findSymbol` knows the
        five `LD_*` symbols. The engine goes on believing it loaded something,
        so nothing in `jrd/` needs to know WebAssembly is different. Everything
        else stays unloadable, which is what it already was.
      - `fbintl.conf` is embedded into the artifact with `--embed-file` at
        `/firebird/intl/`, and `fb_init()` sets `FIREBIRD=/firebird` so the
        engine looks there. 181 charset/collation registrations succeed.
      - Patch 0004 became conditional on the build option instead of on
        `__EMSCRIPTEN__`, and is renamed to say what it now does.

      Four entries had to stay excluded either way. TIS620, GBK, CP943C and
      GB18030 are absent from `ld.cpp`'s own table, so `LD_lookup_charset()`
      falls through to `CSICU_charset_init()` — an ICU converter — and
      Emscripten's ICU port does not carry their converter data. The other 43
      are table-driven and work.

      **What still does not work, and why it cannot be wired.** `UNICODE`,
      `UNICODE_CI` and `UNICODE_CI_AI` on UTF8 remain "not installed", and
      chasing it down ended somewhere no amount of wiring reaches.

      They are not served by the module this fixed. They are registered as
      *builtin* collations — `IntlManager::initialize()` calls
      `registerCharSetCollation(UTF8, "UNICODE", ...)` explicitly — so the
      lookup goes to `INTL_builtin_lookup_texttype_status` and never touches
      `ModuleLoader`. Every step of that path works: the map lookup finds both
      entries, the dispatch finds `ttype_unicode8_init`, and it calls
      `IntlUtil::initUnicodeCollation`.

      It fails one level lower, in ICU itself:

      ```
      loadICU(icuVersion='68.2', collVersion='0.0', locale='')
      ucolOpen failed
      initUnicodeCollation: Utf16Collation::create returned null
      ```

      `ucol_open` on the root locale returns null. **Emscripten's ICU port
      (`-sUSE_ICU=1`) is built without collation data.** The engine is asking
      correctly and ICU has nothing to answer with.

      So this is not a Firebird integration problem and cannot be fixed by
      registering something differently. It needs an ICU built for wasm *with*
      collation data — either a custom build with a data filter that keeps
      `coll`, or shipping `icudt*.dat` and pointing ICU at it with
      `u_setDataDirectory`. Both mean owning an ICU build rather than using
      Emscripten's port, and collation data is not small: this is a comparable
      piece of work to everything above it, with its own size question.

      Until then: no case-insensitive comparison, no accent-insensitive search,
      and `ORDER BY` on UTF8 text sorts by code point.

      The option stays **off by default** for that reason: it costs 616 KB and
      buys legacy codepages, not the collations most applications would want it
      for.

      What remains was never the size problem:

      1. `IntlManager` reaches the module through
         `ModuleLoader::fixAndLoadModule` and `findSymbol`, both of which assume
         `dlopen`. Something must resolve `LD_lookup_charset`,
         `LD_lookup_texttype`, `LD_lookup_texttype_with_status`,
         `LD_setup_attributes` and `LD_version` to the statically linked
         definitions — a `ModuleLoader` shim for Emscripten, or an
         `IntlManager` patch registering a builtin module.
      2. `fbintl.conf` (`builds/install/misc/`) maps charsets to modules and
         has to exist in Emscripten's filesystem, or be compiled in.
      3. Patch 0004 trims `defaultCharSets` so `CREATE DATABASE` does not fail
         on a charset with no implementation; it would become conditional on
         the option rather than on `__EMSCRIPTEN__`.

      Whether 245 KB on every download is worth encodings most web applications
      never touch is a judgement, not an obstacle. `UTF8` is a built-in.

      **How PGlite handles the same problem, and why it does not transfer.**
      PGlite bundles no ICU data at all; locale support is a separate npm
      package, `@electric-sql/pglite-icu-full`, passed at startup as
      `icuDataDir`. Its own docs say that package "loads the entire locale set
      provided by libicu, which might be quite large", and point users at
      libicu's build tools to cut a smaller one.

      That works because ICU locale data is *data*, designed to be loaded from
      outside the binary, and it is large relative to the engine — large enough
      to be worth a second download and an API to opt into. Firebird's charsets
      are *code*: conversion routines and tables in a module the engine
      normally `dlopen`s, and they are **616 KB on a 9.1 MB artifact**. Paying
      for a separate package, a second artifact, or runtime dynamic linking to
      avoid 245 KB compressed is a worse trade than simply including it.

      Emscripten *can* do the PGlite-shaped thing: `dlopen` works for side
      modules. But `MAIN_MODULE=1` disables dead-code elimination outright and
      `MAIN_MODULE=2` needs every symbol maintained by hand, and Emscripten
      documents dynamic linking with pthreads as experimental — which this
      build is entirely built on. The cost of that route exceeds what it would
      save.

      So the realistic choice is between compiling the charsets in for everyone
      and leaving them out for everyone, not between bundling and lazy-loading.

      **And the cost of leaving them out is larger than "no SJIS".** Measured
      against the current build: `UNICODE`, `UNICODE_CI` and `UNICODE_CI_AI`
      are *listed* in `RDB$COLLATIONS` but fail on use —

      ```
      CREATE TABLE t (name VARCHAR(50) CHARACTER SET UTF8 COLLATE UNICODE_CI)
      -> COLLATION UNICODE for CHARACTER SET "SYSTEM"."UTF8" is not installed
      ```

      So today there is no case-insensitive comparison, no accent-insensitive
      search, and no locale-aware ordering — `ORDER BY` on UTF8 text sorts by
      code point. Those are ordinary requirements, not exotic ones, and being
      listed-but-broken is worse than being absent: it looks supported until it
      is used.

      Taking only the ICU collations and dropping the legacy codepages would be
      the ideal trade, and does not work: `ld.cpp` holds a single static table
      naming all 89 charsets, and a subset build leaves 175 undefined symbols.
      Trimming that table is possible but buys 616 KB in exchange for a new
      invasive patch to rebase onto every Firebird release.
6. ~~**Sync is one-way.**~~ Fixed: `createWriteQueue` applies a write
   locally at once, sends it to the app's API, and keeps it over the sync
   until its transaction comes back.
7. ~~**Everything in §2 marked ❌.**~~ Closed: `firebird-wasm/kysely` and
   `firebird-wasm/drizzle` close the last `❌` in §2.

---

## 4. Proposed roadmap

### M0 — Honesty & safety (no engine work required)

- [x] Make `FirebirdBrowser.query()` **throw** when passed parameters, until
      the parameterised C ABI exists.
- [x] Document the multi-tab hazard in `browser.md`.
- [x] Refuse a second concurrent open of the same database name within a page.
      The Web Lock did refuse it, after waiting out `lockTimeoutMs` (5 s by
      default) for a tab that did not exist, and blaming "another tab"; in
      Node, with no Web Locks, nothing refused it at all. The page now records
      the names it holds and refuses at once, with `heldBy: 'this-page'`, and
      an instance that fails to open releases its name.
- [x] Make `wasm.spec.ts` assert real data instead of stub-satisfiable shapes.
- [x] Browser test coverage for the layer that *is* real (§5).
- [x] Fix the `e2e` WASM artifact path resolution.
- [x] Stop `build.sh` silently skipping patches that fail to apply.

### M1 — Make the engine actually run (the blocker)

- [x] Sync the Firebird submodule to upstream `master` and regenerate the WASM
      patches against it.
- [x] Wire `fb_init` to real provider initialisation: acquire `IMaster`,
      register the statically linked engine, resolve an `IProvider`.
- [x] Implement `fb_create_database` / `fb_attach_database` /
      `fb_detach_database` over the OO API, with a DPB.
- [x] Implement `fb_execute` via `IAttachment::execute`.
- [x] Implement `fb_query` with real cursor iteration and typed value decoding.
- [x] Surface engine error text (`fb_last_error`) instead of bare integers.
- [x] Add `src/yvalve/` to the CMake build (minus `gds.cpp`, whose `gds__*`
      helpers stay stubbed) so the OO API entry points link.
- [x] Vendor the Emscripten SDK (`third_party/emsdk`, subtree) and link the
      build: zero undefined, zero duplicate symbols.
- [x] Compile the metadata layer for real via the boot gpre pass instead of
      stubbing it out.
- [x] **Fix the `_fb_create_database()` trap.**  Fixed; see "The
      create-database trap" above.
- [x] Re-check the remaining stubs in `fb_wasm_stubs.cpp` once the engine
      executes a statement.  Done in 0.9.0, and one of them was a bug: the
      no-op `EDS::*` stubs made every `EXECUTE STATEMENT` silently do nothing
      (no row inserted, `NULL` for `INTO`, no rows for `FOR … DO`), because it
      runs through `jrd/extds` even without `ON EXTERNAL`.  `jrd/extds/` is
      compiled now; both reasons it was left out (the `isc_*` API, `scl.epp`)
      had expired.  The `fallocate` stub went too: its callers are compiled
      out, and it claimed space it never allocated.  What is left (172 lines)
      is `sem_timedwait`, the process-shared attributes, the RCU singleton,
      and the entry points of the utilities and the network provider a
      browser build leaves out, each with why it is accurate.
      One consequence became reachable: DDL run inside `EXECUTE STATEMENT`
      was not seen by the statement cache, and a kept `SELECT` of a table it
      dropped still read the old rows (Firebird 6 rebinds a prepared
      statement to the newest metadata but keeps the dropped relation).
      Fixed next: patch 0007 counts committed metadata changes where
      `MetadataCache::mdc_front` moves, and the cache empties when the count
      has.
- **Acceptance:** in Chromium, `CREATE TABLE` → `INSERT` → `SELECT` returns the
  inserted rows — i.e. `wasm.spec.ts` runs instead of skipping.

### M2 — A correct API surface

- [x] `fb_execute_params` / `fb_query_params`. Bound through the statement's
      *declared* metadata plus `IUtil::convert`, not `IMetadataBuilder` — the
      builder approach failed with a bare "internal error" and was abandoned.
- [x] Typed (binary) parameter binding. A `number` or an in-range `bigint`
      travels with its binary form beside the text, and the engine binds the
      binary form where it is the exact one: a double for a floating
      destination, an `INT64` for a whole-number one. Text stays authoritative
      everywhere else, so `NUMERIC`, `VARCHAR` and date destinations are
      unchanged. Measured on 3,000 doubles: 490 came back an ulp off through
      the text path, none through the binary one. The consumer that found it
      (`firebird-quake2`) had been sending every double as mantissa and
      exponent, `CAST(? AS DOUBLE PRECISION) * POWER(2e0, ?)`, to get it
      back exactly.
- [x] `execBatch(sql, rows)`: one statement, prepared once, every row's
      message in one buffer and one `IBatch` request to the engine, in one
      transaction. 5,000 rows of five columns: 45 ms as a batch, 130 ms as one
      `exec()` per row inside one transaction, 300 ms with a transaction each.
      The first version executed the prepared statement once per row, which a
      consumer measured 13 % slower than a PSQL loop over the same `INSERT`
      (a statement execute per row against a node of one compiled request);
      the `IBatch` version is 5 % faster than that loop. On both backends;
      the Node one prepares once and loops.
- [x] Thread `txHandle` through `fb_execute`/`fb_query`.
- [x] Add an explicit `tx.rollback()`. Browser in `4380ce7`, Node in `b6accb4`.
- [x] Replace the JSON ABI with a typed encoding. `FieldInfo` carries `type`,
      `typeName`, `subType`, `scale`, `length` and `nullable`, so a caller can
      tell an exact `NUMERIC` from a `VARCHAR` of digits. Values still travel
      as decimal strings, ISO-8601 and base64 by default.

      Measured before planning the rest, and the premise did not survive:
      `JSON.parse` is **8 ms of a 45 ms decode** on 10,000 rows. The dominant
      cost is **33 ms building row objects**, which a binary format would not
      change — and which a generated constructor cuts by 12× with no ABI change
      at all. See [plans/typed-results.md](./plans/typed-results.md) for the
      numbers and what was done instead: fast row construction (5.5× faster on
      large results and 17× on repeated small ones), opt-in typed values
      (`types:` converts `BIGINT`, binary `BLOB` and `DATE`/`TIMESTAMP` on
      request), and a binary side-channel for BLOBs (`types: { binary: true }`,
      6.3× faster on a blob-heavy result set and transferred rather than cloned
      across a Worker).
- [x] `exec()` accepts multi-statement scripts and returns one result per
      statement. Splitting respects strings, quoted identifiers, comments and
      `SET TERM`.
- [x] Populate `affectedRows` on the browser path.

### M3 — Persistence you can trust

- [x] Dirty-page tracking: only pages whose contents changed are written.
- [x] An interrupted persist cannot corrupt the database. Achieved with a
      single IndexedDB transaction rather than the write-then-flip scheme
      sketched here — IndexedDB is already all-or-nothing, so the flip was
      solving a problem the store does not have.
- [x] `dumpDataDir()` / `loadDataDir` on `FirebirdBrowser`. Not the convenience
      wrapper this entry expected: both read and write the *live* engine
      filesystem rather than the VFS's `exportDatabase()`/`importDatabase()`,
      which read and write IndexedDB. That is what makes an unpersisted write
      dumpable and a `memory://` database dumpable at all.
- [x] `memory://`-equivalent ephemeral mode (skip IndexedDB entirely).
- [x] Auto-persist policy: debounced after writes, plus a best-effort flush on
      `visibilitychange` and `pagehide`. On by default.

### M4 — Concurrency, distribution, reactivity

- [x] Run the engine in a Web Worker; keep the main thread free. Not an
      optimisation — Firebird blocks on mutexes while opening a database and a
      browser main thread may not block, so the main-thread path deadlocked.
- [x] Multi-tab *safety*: an exclusive Web Lock per database refuses a second
      tab rather than letting it overwrite the first.
- [x] Multi-tab *sharing*: leader election over the existing Web Lock, with
      followers proxying to the leader over `BroadcastChannel`. Chosen over a
      `SharedWorker` holding the engine because it reuses the lock already
      built and works anywhere Web Locks do, without depending on a
      SharedWorker being able to spawn the nested Workers pthreads needs.
- [x] OPFS backend with sync access handles. Not a VFS beside the engine but a
      filesystem *under* it: Firebird's `read`/`write` reach JavaScript through
      Emscripten's FS, which was measured before any of it was designed — 1,678
      writes and 14.1 MB for a create-and-insert. Two things the sketch did not
      anticipate: under pthreads (`threads: true`) the WASM heap is a
      `SharedArrayBuffer` and OPFS rejects views onto one, so those calls copy
      through a reusable scratch buffer, whereas on the default single-threaded
      build (`firebird-embedded-st`) the heap is a plain `ArrayBuffer` and
      `mountOpfs` passes the WASM heap subarray directly to
      `FileSystemSyncAccessHandle.read`/`write` with zero intermediate copy and
      no scratch allocation; and a sync access handle creates its file on open,
      so "does this database exist" has to mean *has bytes* or the engine's
      `O_CREAT | O_EXCL` fails with EEXIST on a database that was never written.
- [x] Publish the prebuilt artifact to npm. Shipped in `firebird-wasm@0.1.0`.
- [x] A size budget and a default `locateFile` for CDN use. Each `.wasm` is
      8.7–8.8 MB raw, 2.9 MB gzipped and 2.05 MB with brotli;
      `scripts/size-budget.mjs` prints that and fails CI past 9.5 MB raw or
      3.2 MB gzipped. `cdnArtifacts()` returns the glue URL and a
      `locateFile` on jsDelivr (or unpkg, or a mirror) at the package's exact
      version, and both builds are tested loading from another origin with
      the headers those CDNs send: the threaded one in a Worker of an
      isolated page, the other in a Worker or by `<script src>` on the page
      thread.
- [x] Live queries built on `POST_EVENT`; a `listen()` / `notify()` API.
      Shipped in 0.3.0 (`db.listen`, `db.notify`, `db.live`), once event
      delivery under Emscripten was fixed: the engine had delivered exactly one
      event per subscription and then stopped (§1 records how it was found).
- [x] Verified Vite and webpack example apps in CI. `examples/vite` (Vite 8)
      and `examples/webpack` (webpack 5), each run in Chromium with and
      without cross-origin isolation, so on both builds. Building them found
      three things the guide got wrong (`worker-entry` was not exported; Vite 8
      wants `rolldownOptions`, for the Worker too; webpack's `externals` keys
      are the require strings inside the package) and one library bug: the
      index re-exported `serveEngine` from the auto-starting Worker entry, so
      importing the library started an engine server, on a page's window too
      (fixed in #36).

### M6 — What a consumer measured

`firebird-quake2` (Quake 2 simulated in PSQL on this package, about 20 queries
a frame at 20 tics a second) has been the heaviest user so far. These are the
gaps it ran into, with its numbers, in rough order of what they would buy.

- [x] **Per-call overhead.** A one-row primary-key `SELECT` through
      `db.query` costs 55–75 µs; the same fetch inside one PSQL loop costs
      3–5 µs. About half of the difference is the autocommit transaction (the
      same calls inside `db.transaction()` cost ~40 µs each), the rest is the
      prepare, the transport and the JSON. A consumer that sends the same
      statements every frame pays the prepare every time. Two ways out, either
      enough: a prepared-statement handle (`const st = db.prepare(sql);
      st.query(params)`, freed with `st.close()`), or a small statement cache
      in the C bridge keyed by the SQL text, which needs no API change. Then
      measure what the transport and the JSON cost on their own.
      **Done for the prepare:** the bridge keeps each database's last 64
      prepared statements by SQL text (DDL never kept, and it empties the
      cache before it runs). A primary-key `SELECT` inside a transaction went
      from 45–47 to 25–36 µs a call; in autocommit from 60–63 to 46–47, where
      the transaction per call is now the larger part — the next item.
- [x] **A read-only transaction kept open for reads.** Autocommit started
      and committed a transaction around every `query()`, half of a cheap
      query's cost. `sharedReads: true` (on `FirebirdBrowser` and on
      `FirebirdLite`) runs an autocommit `SELECT` in a
      READ COMMITTED READ CONSISTENCY read-only transaction each database
      keeps open: a primary-key `SELECT` from 44–45 to 20–22 µs a call, a
      trivial one from 37–41 to 15–16. Off by default, because a `SELECT`
      that writes is tried there first (once per SQL text) and rows left in
      an `ON COMMIT DELETE ROWS` table outlive the call. On Node against a
      local Firebird 3 server: 1.4–1.8 to 0.9–1.0 ms, the shared transaction
      ending before anything but a read (a server refuses `DROP TABLE` while
      one that has read the table is open).
- [x] **Kept statements on the Node backend.** `FirebirdLite` prepared and
      disposed every statement, a round trip each. `statementCache: n` keeps
      them by SQL text (a primary-key `SELECT` against a local server from
      1.3–2.1 to 1.0–1.1 ms). Opt-in there, because a kept statement makes
      another connection's `DROP TABLE` wait and keeps a procedure's old body
      after another connection's `ALTER`, neither of which this connection
      can see.
- [x] **What a call costs, layer by layer.** `npm run bench:calls`
      (`bench/call-cost.js`) times one query five ways, each a layer thinner:
      `FirebirdBrowser.query`, `DirectTransport.query`, the raw C call, the
      decode alone, and the same fetch looped inside one `EXECUTE BLOCK` (the
      engine's own work). With the statement kept and `sharedReads` on, in
      µs per call, three rounds:

      | shape | browser | transport | C call | decode | engine |
      |---|---|---|---|---|---|
      | one value | 19–32 | 18–36 | 13–30 | 1.9–4.1 | 3.0–10 |
      | one row, 10 columns | 41–70 | 44–83 | 30–49 | 7.1–19 | 4.4–14 |
      | no row, 10 columns | 32–58 | 35–46 | 19–38 | 6.9–12 | 1.1–1.9 |
      | 100 rows, 5 columns | 555–675 | 509–565 | 435–539 | 40–48 | 180–196 |
      | 1000 rows, 5 columns | 5282–6427 | 4878–6216 | 4315–5205 | 355–468 | 1189–1403 |

      The C bridge is the cost, not the transport and not `JSON.parse`. The
      no-row line shows it: ten columns cost 19–38 µs in C with no value to
      write, against 1–2 µs of engine work, because every call describes
      every column again (name, type, scale, length, nullable), about 2–3 µs
      a column, and the JS decodes that description again, about 0.7 µs a
      column. Writing a value costs about 0.5–0.65 µs in C and decoding it
      about 0.1 µs in JS. The JS around the call (parameters, heap copies)
      is 1–5 µs and `FirebirdBrowser`'s own layer a few more.
- [x] **Describe a kept statement's columns once.** Its columns cannot change
      while it is kept, so the C bridge works out their layout and their JSON
      once and keeps both with the statement, and the JS keeps the decoded
      field list by that text. `bench:calls`, `main` and this alternating,
      two rounds each: one row of ten columns 48–59 µs a call before, 34–40
      after (the C call 28–30 to 19–23); ten columns and no row 35–40 to
      22–24; one value 24–34 to 19–26. Short of the 20–30 hoped for: the JS
      still copies the column text out of the heap and hashes it to find the
      cached list, 4.6–6.9 µs for ten columns.
- [x] **A shape id instead of the column text.** With `fb_query`'s
      `FB_QUERY_SHAPE_IDS` flag, which `DirectTransport` sets, a kept
      statement's result is `{"shape":N,"rows":[…]}`; the transport keeps
      what each id means, asking `fb_shape_columns(N)` once for an id it has
      not seen. Ids are never reused, so a remembered one is never wrong. The
      decode of ten columns and no row went from 5.7–7.0 to 1.1–1.4 µs (779
      bytes of JSON to 21), one row of ten from 5.2–7.6 to 2.3–2.8, and the
      whole query of ten columns and no row from 22–28 to 16–21.
- [x] **The cost per value in C.** A value written cost 0.75–1.9 µs above
      the engine's own fetch, against 0.1 µs to decode it in JS; a timestamp
      went through two `IUtil` calls, `snprintf`, a temporary string and an
      escaping pass. The bridge now decodes dates, times, and offset-based
      `TIME WITH TIME ZONE` / `TIMESTAMP WITH TIME ZONE` values (`0..2878`)
      with the engine's own arithmetic and writes digits with `std::to_chars`
      (`FLOAT` and `DOUBLE PRECISION` included, and `appendScaledDecimal`
      writing directly into the output buffer without temporary string shifts):
      timestamps 1.9 → 0.7 µs, dates 1.1 → 0.55, doubles/floats 0.95 → 0.65,
      integers and NUMERICs 0.75–0.85 → 0.55, BOOLEAN (untouched) 0.5 either
      way. What is left, ~0.5 µs a value of any type, is the per-value loop
      itself.
- [x] **`execBatch` on the Node backend.** It prepared once and looped, one
      execute and one round trip per row; the browser's runs as one `IBatch`
      request. The Node driver binds no `IBatch`: not node-firebird-native-api
      3.3.0, nor upstream `master` (asfernandes/node-firebird-drivers,
      checked at 0ddf615, August 2026, the new wire driver included). So rows
      now go in `EXECUTE BLOCK`s of up to 200, their parameters declared as
      the driver binds them: three columns from 152–174 to 18–35 µs a row
      against a local Firebird 3 server. Upstream `node-firebird-native-api`
      merged `IBatch` bindings in
      [asfernandes/node-firebird-drivers#178](https://github.com/asfernandes/node-firebird-drivers/pull/178)
      (awaiting npm publish); `FirebirdTransaction.execBatch` now uses
      `statementHandle.createBatchAsync` (including `addBlobAsync` with
      `TAG_BLOB_POLICY = BLOB_ID_ENGINE` so BLOB parameters take no per-row
      round trips) whenever present and supported by the server, falling back
      to `EXECUTE BLOCK` on `node-firebird-native-api@3.3.0` or Firebird 3.

- [x] **A build that survives a rebuild.** Three things stopped a clean local
      build on a stock Ubuntu machine: the native bootstrap needs the host's
      ICU headers and failed deep inside a compile without saying so; CMake
      3.28's generate step refuses a generated `parse.cpp` that does not exist
      yet; and a rebuild after deleting `build-native-config` compiled the
      native `gpre_boot` against the source tree's 32-bit-edited
      `autoconfig.h` (git-ignored, so it survives a cleaned submodule). Fixed
      in #17; CI only ever builds once, from a fresh checkout, which is why
      none of these showed there. `build-wasm.yml` now runs an incremental
      rebuild step after wiping `build-native-config` and `.wasm-patches-applied`
      and touching `fb_wasm_api.cpp`, and `build.sh` preserves the timestamps
      of unchanged `autoconfig.h`, `parse.h` / `parse.cpp`, and `epp-generated`
      outputs so the second pass only recompiles the touched translation unit.
- [x] **The linter runs.** `npm run lint` had a script and its dependencies
      but no configuration, so it never ran. Fixed in #15, with a CI step.
- [x] **No `SharedArrayBuffer` requirement.** Every static-hosted consumer
      carries a service worker that only adds COOP/COEP. See
      [plans/sab-free-build.md](./plans/sab-free-build.md). Step 1 is done
      (`wasm/trace-threads.sh`): the engine starts five threads, none on a
      statement's path. Two are per process (a timer, the auth mapping
      listener), two per database (the cache writer, the garbage collector),
      and one on the first event (the event watcher). Steps 2 to 5 are done:
      `firebird-embedded-st.{js,wasm}`, built beside the threaded artifact,
      runs with a plain `ArrayBuffer` heap in a page with no COOP/COEP, on
      the page thread or in a Worker, and starts in a third of the time. It
      gives up statement and idle timeouts. Step 6: the demo dropped its
      service worker and runs that build on GitHub Pages. Step 7: 0.8.0, on
      npm, ships both builds. Step 8: `firebird-quake2` dropped its service
      worker (its PR #1) and runs the build without threads on Pages, a 5 ms
      tic on demo1 as on the threaded build. Step 9: the build without
      threads is the default, threads on request (`wasmGlueFile(true)`,
      `threads: true`).
- [x] **Cooperative garbage collection.** Found while tracing the threads:
      under the engine's default `GCPolicy = combined` the statement and the
      garbage collector thread fight over the same pages, and every handoff
      is a futex wait and wake between Web Workers. The bridge now opens
      every database with `GCPolicy = cooperative` (`isc_dpb_config`), which
      is also what a build without threads needs, and starts one thread fewer
      per database. Updating and reading 300 rows a round: 16.0–16.3 ms
      before, 2.1–2.3 after. Nothing measured got slower: a 20-row update a
      round, 50 000-row inserts, deletes and updates, and the scan that meets
      a deleted table's garbage all cost the same within noise, and so does a
      `firebird-quake2` tic (4.9–5.6 ms idle, 10.5–12 walking, either way).
- [x] **Cursor / streaming query API (`queryStream()`).** `query()`
      materialises the entire result set into memory at once. `queryStream()`
      (on `FirebirdBrowser`, `FirebirdBrowserTransaction`, `FirebirdLite`, and
      `FirebirdTransaction`) returns an async iterable yielding
      `QueryResult<T>` batches of `batchSize` rows (default 500) over an open
      cursor (`fb_cursor_open` / `fb_cursor_fetch` / `fb_cursor_close` in the
      WASM C bridge, `ResultSet.fetch({ fetchSize })` on Node). Breaking out
      of `for await` early closes the cursor, releases the statement, and
      finishes the transaction immediately without fetching the rest of the
      table.

### M5 — Ecosystem

- [x] React/Vue hooks: `firebird-wasm/react` and `firebird-wasm/vue`, with
      `useQuery` and `useLiveQuery` on one framework-free store
      (`src/frameworks/query-store.ts`, unit-tested against forced orderings)
      and run in Chromium against the real engine, React under StrictMode.
- [x] A REPL component: `<firebird-repl>` in `firebird-wasm/repl`, a custom
      element so that plain pages, React and Vue share one. Scripts with
      `SET TERM`, results as tables, history, values drawn as text; six
      browser tests drive it by keyboard against the real engine.
- [x] ElectricSQL sync integration (the project's namesake). Planned in
      [plans/electric-sync.md](./plans/electric-sync.md). **The read path
      is in:** `firebird-wasm/electric`'s `syncShapeToTable`, tested in
      Chromium against a real Postgres and Electric in CI (types, live
      changes, resume after a reload, must-refetch, `replica=full`). A demo:
      [`examples/electric`](../examples/electric) syncs from both kinds of
      source into one page, tested against real containers in CI. `bytea`
      maps to a binary BLOB, which the engine now binds bytes into;
      `syncShapesToTables` applies several shapes in one transaction; and
      `createWriteQueue` is the write path: local writes at once, sent to
      the app's API (with `server.applyWrite(write)` on `ShapeServer` as the
      server-side companion), kept over the sync until their transaction comes
      back.
      **A Firebird server as the source** works the same way through
      `firebird-wasm/electric-server` (Electric reads only Postgres), with
      `where`, paged snapshots, batched changed-key lookups, `replica=full`,
      `DECFLOAT` support, `applyWrite`, a pruned log, event wake-ups and
      several servers per database: see
      [plans/firebird-shape-server.md](./plans/firebird-shape-server.md).
- [x] ORM / query-builder dialects: `firebird-wasm/kysely` (`FirebirdDialect`,
      `createKysely`) and `firebird-wasm/drizzle` (`drizzle`, `firebirdTable`)
      run against both `FirebirdBrowser` and `FirebirdLite`. Both compile `?`
      positional placeholders, `OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`
      pagination, multi-row `INSERT INTO … SELECT … FROM RDB$DATABASE UNION ALL …`,
      `UPDATE OR INSERT INTO … MATCHING (…)` upserts, `INSERT`/`UPDATE`/`DELETE … RETURNING`,
      Firebird transaction isolation levels + savepoints, cursor streaming via
      `queryStream`, and bijective lowercase/uppercase identifier mapping.
- [x] A Firebird version build matrix. The submodule tracks `master` and the
      shipped engine reports `ENGINE_VERSION 6.0.0`, so the recurring "Firebird
      4 & 5 support" line was always mis-stated: what is missing is *testing
      across versions*, not initial support for them. **Half done:** the Node
      driver's tests run against Firebird 3, 4 and 5 servers in CI
      (`ci.yml`, `server-versions`), each run checking the server's
      `ENGINE_VERSION` and failing rather than skipping when the client
      library will not load. Left: the browser engine built from other
      branches than `master`, each a build of its own.

### M7 — Next-horizon suggestions

With M0–M6 and §6 (`UNICODE` / `UNICODE_CI` / `UNICODE_CI_AI` collations)
shipped, these are the highest-leverage candidates for upcoming releases:

- [x] **Zero-config reactive queries (`db.live(sql, onChange)` and `useLiveQuery(sql)` without manual `events`).**
      `db.live()` and `useLiveQuery()` (in `firebird-wasm/react` and
      `firebird-wasm/vue`) now make `events` optional: when omitted,
      `extractReferencedTables()` extracts the user tables read by the statement
      (skipping CTEs, selectable procedures, and system tables) and
      `ensureLiveTableEvents()` auto-installs an idempotent
      `CREATE OR ALTER TRIGGER FB_LIVE$<hash> FOR <table> ACTIVE AFTER INSERT OR UPDATE OR DELETE POSITION 32767 AS BEGIN POST_EVENT 'FB_LIVE$<hash>'; END`
      once per table per session.
- [x] **Query execution plans (`db.explain(sql, options?)`).**
      Expose `IStatement::getPlan(status, detailed)` through `_fb_explain` in
      the C bridge and `db.explain(sql, { detailed?: boolean })` on both
      `FirebirdBrowser` and `FirebirdLite`, plus an `Explain` action in
      `<firebird-repl>`, returning either the compact `PLAN (...)` string or
      Firebird's structured explained plan tree without executing the query.
- [x] **Node `describeQuery()` input parameter metadata (`params`) parity.**
      In §2, `FirebirdBrowser.describeQuery(sql)` returns both output `fields`
      and input `params` (`FieldInfo[]`), while `FirebirdLite.describeQuery(sql)`
      on Node currently leaves `params` as `undefined`. Reading
      `statementHandle.getInputMetadataAsync` closes the last metadata difference
      between the browser and Node backends.
- [x] **Database diagnostics & OIT/OAT transaction health (`db.databaseInfo()`).**
      Expose `IAttachment::getInfo` for `isc_info_page_size`,
      `isc_info_allocation`, `isc_info_ods_version`, `isc_info_oldest_transaction`
      (OIT), `isc_info_oldest_active` (OAT), `isc_info_oldest_snapshot` (OST),
      `isc_info_next_transaction`, and memory pool statistics so long-running
      browser sessions and `<firebird-repl>` can inspect database size, page
      utilization, and transaction health.
- [x] **Explicit prepared statement handles (`db.prepare(sql)`).**
      Complement the transparent 64-entry SQL statement cache with an explicit
      `const stmt = await db.prepare(sql)` handle exposing `stmt.fields`,
      `stmt.params`, `stmt.query(params)`, `stmt.exec(params)`,
      `stmt.execBatch(rows)`, and `stmt.close()` for hot loops that want
      zero SQL-string lookup overhead and upfront parameter inspection.
- [x] **Streaming / compressed database dump & restore.**
      `dumpDataDir()` and `loadDataDir` currently hold the entire `.fdb` image
      in a single `Uint8Array`. Adding `dumpDataStream()` / `loadDataStream()`
      (with optional `CompressionStream('gzip')` support) allows large OPFS-backed
      databases (50–200 MB) to be backed up and restored without doubling peak
      memory.
- [x] **Optional locale tailoring packs for ICU collations.**
      Now that the root DUCET table (`icudt68l.dat`, 343 KB raw / 130 KB gzipped)
      powers `UNICODE`, `UNICODE_CI`, and `UNICODE_CI_AI`, language-specific
      tailoring rules (`LOCALE=de_DE`, `es_ES`, `fr_FR`, `ja_JP`) can be
      packaged as an optional lazy-loaded data bundle registered via a second
      `udata_setCommonData()` slot without increasing the default WASM download.

### M8 — Binary Wire Protocol, Maintenance, Offline Durability & Schema Tooling

With M7 shipped in `v0.12.0`, these are the next-horizon milestones for `v0.13.0`:

- [x] **Prepared statement cursor streaming (`stmt.queryStream(params?, options?)`).**
      `PreparedStatement` (`db.prepare(sql)` and `tx.prepare(sql)`) currently
      exposes `stmt.query()`, `stmt.exec()`, and `stmt.execBatch()`, while
      batched cursor streaming (`db.queryStream()`) still takes a SQL string.
      Adding `stmt.queryStream(params?, options?)` on both `FirebirdBrowser` and
      `FirebirdLite` completes the `PreparedStatement` handle so pinned statements
      can stream large result sets in batches without re-preparing.
- [x] **Schema introspection & transactional migrations (`db.introspect()` and `migrate()`).**
      Expose a backend-agnostic `db.introspect()` API that reads Firebird's
      `RDB$RELATIONS`, `RDB$RELATION_FIELDS`, `RDB$FIELDS`, `RDB$INDICES`,
      `RDB$RELATION_CONSTRAINTS`, `RDB$REF_CONSTRAINTS`, `RDB$TRIGGERS`, and
      `RDB$GENERATORS` into typed metadata (`tables`, `views`, `columns`,
      `primaryKeys`, `foreignKeys`, `indexes`, `sequences`, `triggers`), paired
      with a lightweight transactional migration runner (`migrate(db, migrations)`)
      recording applied versions in `FB_MIGRATIONS$`.
- [x] **Database maintenance & garbage-collection sweep (`db.sweep()`).**
      Long-running browser databases (`idb://` and `opfs://`) and embedded Node
      databases accumulate old record versions when `transactionGap` grows.
      Exposing `db.sweep()` (attaching with `isc_dpb_sweep = isc_dpb_records` in
      the WASM C bridge and on Node, returning before/after `DatabaseInfo`
      OIT/OAT counters and reclaimed pages) plus a `Sweep` action in
      `<firebird-repl>` lets applications trigger immediate garbage collection
      and advance OIT on demand.
- [x] **Durable offline write queue for Electric sync (`createWriteQueue` persistence).**
      `createWriteQueue` in `firebird-wasm/electric` currently keeps pending
      optimistic mutations in memory during a single page session. Persisting
      the pending mutation log in a local `FB_WRITE_QUEUE$` table inside the
      Firebird database allows optimistic writes made while offline to survive
      page reloads and flush automatically when connectivity returns.
- [x] **Segmented BLOB streaming (`db.openBlobStream()` and `db.createBlobStream()`).**
      While standard `BLOB` columns bind and decode as `string` or `Uint8Array`,
      multi-megabyte binary blobs currently materialize whole in memory. Exposing
      `IBlob::getSegment` and `IBlob::putSegment` as Web `ReadableStream<Uint8Array>`
      and `WritableStream<Uint8Array>` inside a transaction lets applications
      stream large files into and out of Firebird `BLOB` columns with bounded
      memory.
- [x] **Binary result buffer across the WASM C bridge (`_fb_query_binary`).**
      `_fb_query_params` and `_fb_cursor_fetch` currently format every row as
      UTF-8 JSON in C++ and parse it with `JSON.parse()` in JavaScript. Adding a
      binary wire format in WASM linear memory (packing null bitmasks,
      `Int32`/`BigInt64`/`Float64` primitives, and length-prefixed UTF-8 strings)
      eliminates JSON serialization and parsing overhead on large result sets.
- [x] **Firebird 5.0 LTS & 6.0 (`master`) WASM build matrix.**
      Complete the M6 version matrix item by parameterizing `wasm/build.sh` and
      the patch series so CI builds and tests the browser WASM engine against
      both Firebird `v5.0-release` (ODS 13.1) and `master` (Firebird 6.0, ODS 14.0).

### M9 — Zero-Copy Worker Transport, Savepoints, Cancellation, Bulk Streams & Schema Codegen

With M0–M8 complete, these are the next-horizon milestones for `v0.14.0`:

- [x] **Transferable binary result buffers across `WorkerTransport` & `SharedEngineTransport`.**
      Extend the `"FBR\x01"` binary result wire format (`_fb_query_binary` and
      `_fb_cursor_fetch_binary`) so `engine-worker.ts` and `engine-shared-worker.ts`
      transfer the raw `ArrayBuffer` (via `postMessage(msg, [buffer])`) to the
      main thread and decode rows directly on the main thread, eliminating
      structured-cloning overhead of decoded row arrays across worker boundaries.
- [x] **Statement handle execution by ID (`_fb_query_stmt` / `_fb_execute_stmt`).**
      `db.prepare(sql)` currently pins a statement in the C bridge cache via
      `_fb_prepare`, while `stmt.query()` and `stmt.exec()` still pass the SQL
      text to `query()` / `execute()` (relying on the LRU cache lookup). Adding
      `_fb_query_stmt(db, tx, stmtHandle, ...)` and `_fb_execute_stmt(db, tx, stmtHandle, ...)`
      completes true zero-string-marshalling execution by integer handle.
- [x] **Nested transactions / Savepoints (`tx.savepoint(fn)` / `SAVEPOINT`).**
      Add first-class savepoint helpers on `Transaction` (`await tx.savepoint(async (sp) => { ... })`
      wrapping `SAVEPOINT sp_N`, `RELEASE SAVEPOINT sp_N ONLY`, and
      `ROLLBACK TO SAVEPOINT sp_N`) across both `FirebirdBrowser` and `FirebirdLite`.
- [x] **Statement cancellation & query timeouts (`AbortSignal` and `timeoutMs` support).**
      Expose `IAttachment::cancelOperation(status, fb_cancel_raise)` and
      `IStatement::setTimeout(status, timeoutMs)` in the WASM C bridge (`_fb_cancel_operation`,
      `_fb_stmt_set_timeout`) and on Node so `db.query(sql, params, { signal, timeoutMs })`
      can abort long-running queries cleanly.
- [x] **Streaming CSV / JSONLines import & export (`db.copyFromStream()` / `db.copyToStream()`).**
      Combine `executeBatch()` and `queryStream()` with Web `ReadableStream` /
      `WritableStream` transforms for high-throughput, bounded-memory bulk CSV
      and NDJSON table import/export in both browser and Node.
- [x] **Interactive Schema Inspector & Migration Viewer in `<firebird-repl>`.**
      Wire `db.introspect()`, `db.sweep()`, and `FB_MIGRATIONS$` into a visual
      sidebar/tab inside `<firebird-repl>` displaying tables, columns, primary/foreign
      keys, indexes, sequences, triggers, and applied migration history.
- [x] **Drizzle Kit / Kysely Codegen introspection adapter.**
      Use `db.introspect()` to generate TypeScript `firebirdTable(...)` schema
      definitions (for `firebird-wasm/drizzle`) and Kysely `Database` interfaces
      (for `firebird-wasm/kysely`) directly from any live `.fdb` database or SQL
      schema.
- [x] **Conflict resolution strategies in `createWriteQueue` (`onConflict`).**
      Extend the durable offline write queue (`FB_WRITE_QUEUE$`) with pluggable
      conflict handlers (`'client-wins'`, `'server-wins'`, or custom merge
      callbacks inspecting `before` and current server state) when flushing
      offline mutations after reconnect.

### M10 — JS UDRs, Vector Search, Direct OPFS VFS, Encryption at Rest & Observability

Next-horizon milestones for `v0.15.0`:

- [x] **JavaScript User-Defined Functions & Procedures (`db.registerFunction` / `db.registerProcedure`).**
      Register a static `"JS"` `IExternalEngine` plugin in `fb_wasm_api.cpp` so
      applications can register JavaScript functions and procedures callable
      directly inside SQL `SELECT`, `WHERE`, and `COMPUTED BY` expressions.
- [x] **Client-Side Vector Similarity & Hybrid Search (`firebird-wasm/vector`).**
      Provide `cosineDistance`, `l2Distance`, and `dotProduct` over packed
      `Float32Array` embeddings stored in `BINARY(N)` / `BLOB` columns for
      local semantic search and RAG in the browser and Node.
- [x] **Direct Page-Level OPFS VFS (`FileSystemSyncAccessHandle` in Worker PIO).**
      Mount an Emscripten custom filesystem backend backed directly by
      `FileSystemSyncAccessHandle.read()` / `.write()` at offset inside the Web
      Worker so large `.fdb` databases (500 MB–2 GB+) run without holding the
      entire database image in WASM `MEMFS` RAM.
- [x] **Encrypted Local Databases at Rest (`WebCrypto` AES-GCM page encryption for `idb://` & `opfs://`).**
      Add an optional `encryptionKey: CryptoKey | Uint8Array` option to
      `IndexedDBVFS` and `OPFSVFS` that encrypts 8 KB database pages with
      AES-256-GCM before persisting to IndexedDB or OPFS.
- [x] **Point-in-Time Snapshots & Branching (`db.snapshot()` / `db.restoreSnapshot()`).**
      Allow taking lightweight copy-on-write page snapshots in `IndexedDBVFS` /
      `OPFSVFS` so browser sessions and tests can checkpoint database state,
      run migrations or previews, and roll back instantaneously.
- [x] **Cross-Tab Reactive Live Queries (`BroadcastChannel` + `POST_EVENT` bridge).**
      Automatically broadcast table-level `FB_LIVE$<table>` invalidations across
      same-origin browser tabs so `useLiveQuery()` updates across all open tabs
      when any tab commits writes.
- [x] **Filtered `WHERE` Pushdown in `firebird-wasm/electric-server`.**
      Push parameterized `WHERE` predicates down into both the initial snapshot
      query and the `ELECTRIC_CHANGES` / base-table join in `createShapeServer`
      to reduce network and memory overhead for multi-tenant shape servers.
- [x] **Multi-Table Transactional Sync (`syncShapes` atomic batching across shapes).**
      Coordinate initial snapshots and live `up-to-date` boundaries across
      related tables in `firebird-wasm/electric` so foreign-key relationships
      stay consistent during multi-shape sync.
- [x] **Query Profiler & `MON$` Telemetry Hook (`db.onQuery(listener)` & `db.monitorStats()`).**
      Expose structured query timing, prepare-cache hit/miss rates, and page
      reads/writes/fetches/marks (`isc_info_reads`, `isc_info_writes`,
      `isc_info_fetches`, `isc_info_marks`), plus a `Profiler` tab in
      `<firebird-repl>`.
- [x] **Svelte 5 Runes & SolidJS Reactive Adapters (`firebird-wasm/svelte`, `firebird-wasm/solid`).**
      Complement `firebird-wasm/react` and `firebird-wasm/vue` with reactive
      `createLiveQuery` helpers for Svelte and SolidJS.

### M11 — HNSW Vector Index, Full-Text Search, Schema Diff, Replication, State Adapters & Binary Page Diffs

Next-horizon milestones for `v0.17.0`:

- [x] **HNSW Approximate Nearest Neighbor (ANN) Vector Index (`HnswIndex` & `createVectorIndex` in `firebird-wasm/vector`).**
      Add an in-memory and persistent (`FB_VECTOR_INDEX$`) multi-layer
      Hierarchical Navigable Small World (HNSW) proximity graph index supporting
      incremental `add`/`upsert`, `remove` with neighborhood link repair,
      `serialize`/`deserialize`, hybrid SQL `WHERE` filtering, and automatic
      integration with `vectorSearch({ ..., index })`.
- [x] **Full-Text Search & BM25 Ranking (`firebird-wasm/fts` + Hybrid RRF Search).**
      Inverted index tables, tokenization/stemming SQL UDRs, BM25 relevance
      ranking, and Reciprocal Rank Fusion (RRF) combining full-text keyword
      search with `vectorSearch()`.
- [x] **Schema Diff & Automatic Migration Generator (`diffSchema(dbA, dbB)` / `generateMigration()`).**
      Compare two `DatabaseSchema` snapshots (or a live database against a target
      DDL / Drizzle schema) and emit forward + rollback Firebird `ALTER TABLE` /
      `CREATE INDEX` migration SQL.
- [x] **TanStack Query / TanStack DB & RxDB Storage Adapters.**
      Official adapters bridging `db.live()`, `syncShapes`, and
      `createWriteQueue` with TanStack Query cache invalidation and local-first
      state managers.
- [x] **Visual Query Plan & Flamegraph Explorer in `<firebird-repl>`.**
      Render `db.explain()` plan trees and `db.monitorStats()` per-table page
      reads/fetches as an interactive tree inside the `<firebird-repl>`
      Inspector.
- [x] **Incremental Binary Page Diffs for Snapshots & Remote Backup (`exportDiff` / `applyDiff`).**
      Export and import compact binary page deltas between any two Copy-on-Write
      snapshots (`db.snapshot()`) for lightweight cloud backup and sync
      checkpoints.
- [x] **Database Replication (`firebird-wasm/replication` — Logical & Journal-Based Primary/Replica Sync).**
      Support continuous primary-to-replica and bidirectional logical/journal
      replication between `FirebirdLite` (server/embedded) and `FirebirdBrowser`
      (WASM) instances, with publication/subscription management, LSN/transaction
      watermarking, DDL + DML change capture, and pluggable conflict resolution.

### M12 — Full Database Replication Architecture (Triggers, Slots, HLC/CRDTs, Snapshot Bootstrap, Whole-DB Catalog Sync, Network Transports & Firebird 4/5 Native Journal Bridge)

Next-horizon milestones for full end-to-end replication (`v0.18.0`):

- [x] **1. Native Firebird SQL Trigger-Based Change Capture (`installReplicationTriggers`).**
      Generate and install idempotent `AFTER INSERT OR UPDATE OR DELETE` PSQL
      triggers (`FB_REPL_TRG$<table>`) and an atomic generator (`FB_REPL_LSN_GEN$`)
      that serialize row keys and column values into `FB_REPL_JOURNAL$` inside the
      committing transaction, using `RDB$GET_CONTEXT('USER_SESSION', 'FB_REPL_ROLE')`
      to bypass triggers during replica replay and `POST_EVENT` for instant wakeups.
- [x] **2. Replication Slots, Heartbeats & Safe Auto-Pruning (`FB_REPL_SLOTS$`).**
      Track registered replica slots (`slotName`, `nodeId`, `confirmedFlushLsn`,
      `lastSeenAt`, `ttlMs`) on the primary so `publication.pruneAcked()` safely
      reclaims journal entries `<= MIN(confirmedFlushLsn)` across all active
      subscribers while expiring stale slots past their TTL.
- [x] **3. Initial Snapshot Seeding & Automatic Catch-Up (`bootstrapReplica`).**
      Automatically bootstrap a new or fallen-behind replica (`watermark === 0` or
      `watermark < minRetainedLsn`) via either consistent logical table+catalog
      snapshots or binary Copy-on-Write page diffs (`exportDiff` / `applyDiff`)
      tagged with the exact LSN watermark where incremental journal replay resumes.
- [x] **4. Whole-Database ("Full") Catalog, Sequence & Schema Auto-Replication (`publishAllTables` & `syncCatalog`).**
      Support `tables: '*'` (all user tables discovered via `introspect()`),
      automatic schema evolution on replicas using `diffSchema()` +
      `generateMigration()` before DML replay, and generator/sequence watermark
      synchronization (`RDB$GENERATORS` / `ALTER SEQUENCE ... RESTART WITH`) so
      replicas can seamlessly promote to primary on failover.
- [x] **5. Row & Column Filtering (Multi-Tenant Partial Publications) & Atomic `txid` Replay.**
      Support per-table row predicates (`where`) and column projections
      (`columns` / `excludeColumns`) for multi-tenant edge/browser slicing, and
      group replayed journal entries by `txid` with foreign-key topological
      ordering inside atomic replica transactions.
- [x] **6. Hybrid Logical Clocks (`HLC`) & Per-Column CRDT Conflict Resolution.**
      Provide a monotonic Hybrid Logical Clock (`<wallMs>:<counter>:<nodeId>`)
      for skew-tolerant causal ordering, plus per-column LWW-Element-Set,
      additive numeric counter deltas (`PN-Counter`), and set-union merges.
- [x] **7. Network Replication Transports (HTTP/SSE, WebSocket & `BroadcastChannel`).**
      Provide pluggable transport adapters (`createHttpReplicationHandler`,
      `createHttpReplicationClient`, `createBroadcastChannelTransport`, and
      WebSocket duplex streaming) connecting `FirebirdBrowser` (WASM) and
      `FirebirdLite` (Node.js server) over the network or across browser contexts.
- [x] **8. Firebird 4.0 / 5.0 Native `fb_replication` Binary Journal Segment Bridge & Observability (`replicator.stats()`).**
      Parse and emit Firebird 4.0/5.0 native binary replication journal segments
      (`replication.conf` / `IReplicator` protocol compatibility), incremental
      `HnswIndex` / `Bm25Index` hooks on replica apply, and live lag/throughput
      telemetry (`lagEntries`, `lagMs`, `bytesTransferred`, `status`).

### M13 — `<firebird-repl>` Replication Inspector, Interactive Simulator v2, Auto-Failover Promotion, Encrypted Journal Segments & Time-Travel Querying

Next-horizon milestones (`v0.19.0`):

- [x] **1. Interactive Replication Topology & Lag Inspector in `<firebird-repl>` (`el.replication()`).**
      Add a `Replication` tab and action button to `<firebird-repl>` inspecting
      `FB_REPL_JOURNAL$` (LSN range, entry count, recent DML/DDL entries),
      registered replication slots (`FB_REPL_SLOTS$`), subscriber watermarks
      (`FB_REPL_WATERMARKS$`), and live `replicator.stats()` lag/throughput telemetry.
- [x] **2. GitHub Pages Replication Simulator v2 (`demo/public/replication.html` — M12 Capabilities).**
      Upgrade the interactive GitHub Pages Replication Simulator with live controls
      for Hybrid Logical Clocks (`HLC`) + Per-Column CRDT merges (`PN-Counter`
      additive deltas & `Set-Union`), Multi-Tenant Row/Column Filtering (`where` /
      `excludeColumns`), Replication Slots & Safe Auto-Pruning (`pruneAcked`), and a
      Firebird 4.0/5.0 Native Binary Segment (`0x52444246`) Hex Inspector.
- [x] **3. Automatic Failover & Replica-to-Primary Promotion (`promoteReplica`).**
      Provide a one-call `promoteReplica()` workflow that verifies minimal lag,
      synchronizes sequence watermarks (`syncCatalog`), flips replica triggers to
      active primary mode, and re-routes peer subscriptions to the promoted node.
- [x] **4. Encrypted & Compressed Replication Journal Segments (AES-256-GCM + Gzip).**
      Support end-to-end payload encryption (`WebCrypto` AES-256-GCM) and streaming
      compression on `encodeNativeJournalSegment` / `decodeNativeJournalSegment` and
      HTTP/WebSocket replication transports.
- [x] **5. Time-Travel & Point-in-Time Querying over the Replication Journal (`asOfLsn` / `rewindToLsn`).**
      Reconstruct historical table/row states or roll back a database to any past
      LSN or HLC timestamp using the `BEFORE_JSON` / `AFTER_JSON` audit trail in
      `FB_REPL_JOURNAL$`.

### M14 — Multi-Node Mesh Replication, Dead-Letter Queues (`FB_REPL_DLQ$`), PII Row Masking Pipelines, PITR Journal Archives & Simulator E2E Suite

Next-horizon milestones (`v0.20.0`):

- [x] **1. Multi-Node Mesh & Hub-and-Spoke Replication Coordinator (`createReplicationMesh` / `createReplicationHub`).**
      Coordinate $N \ge 3$ database nodes in star (1 hub ↔ $N$ edge/browser spokes)
      or full-mesh topologies with automatic transitive origin routing, HLC
      watermark matrices, and quorum-based `pruneAcked()`.
- [x] **2. Dead-Letter Queue (`FB_REPL_DLQ$`) & Quarantine / Retry Policy for Replication.**
      Isolate poison journal entries (e.g. constraint violations or custom
      validator rejections on a replica) into `FB_REPL_DLQ$` with error
      diagnostics, retry counts, `retryDlq()`, and `discardDlq()` so a single bad
      row never blocks the replication stream.
- [x] **3. Data Masking, PII Redaction & Row Transformation Pipelines (`transformRow`).**
      Support pluggable outbound/inbound row transformers on publications and
      subscriptions (e.g. deterministic SHA-256 email hashing, credit-card
      masking, or computed fields) before entries leave a primary or land on an
      untrusted browser/edge replica.
- [x] **4. Journal Archival & Point-in-Time Recovery (PITR) Bundles (`exportJournalArchive` / `applyJournalArchive`).**
      Package a base database snapshot (`PublicationSnapshot`) plus a chain of
      encrypted/compressed `0x53444246` (`'FBDS'`) journal segments into a
      portable PITR archive that can restore a database to any historical LSN,
      timestamp, or HLC.
- [x] **5. Playwright E2E Suite for `replication.html` Simulator (`e2e/tests/replication-demo.spec.ts`).**
      Add automated Playwright end-to-end tests exercising the GitHub Pages
      Replication Simulator (`demo/public/replication.html`), verifying all 8
      guided scenarios, CRDT convergence, slot holdback/pruning, failover
      promotion, and time-travel rewind.

---

### M15 — Simulator E2E CI Gate & Stress Suite, Multi-Node Mesh/DLQ Simulator Panel, Journal Compaction & Retention Policies, Replication Telemetry Hooks & Schema-Aware DDL Compatibility

- [x] **1. Simulator E2E CI Gate & Multi-Node Mesh / DLQ Stress Suite (`ci.yml` + `replication.test.ts`).**
      Run the Playwright `replication.html` E2E suite (`e2e/tests/replication-demo.spec.ts`)
      on every push and pull request in `.github/workflows/ci.yml`, and add
      high-concurrency multi-node mesh (`createReplicationMesh` / `createReplicationHub`)
      and Dead-Letter Queue (`FB_REPL_DLQ$`) stress tests.
- [x] **2. Replication Simulator v3: Multi-Node Mesh/Hub Panel, Watermark Matrix & DLQ Inspector (`demo/public/replication.html`).**
      Extend `demo/public/replication.html` and `demo/public/replication.js` with
      interactive 3-node Hub-and-Spoke / Mesh cluster simulation, live
      `watermarks[subscriber][publisher]` matrix, journal compaction controls,
      and `FB_REPL_DLQ$` quarantine/retry inspection.
- [x] **3. Journal Retention, Compaction & Automated PITR Archival Policy (`compactJournal` / `applyRetentionPolicy`).**
      Collapse superseded per-row journal mutations (`INSERT` + $N \times$ `UPDATE`
      $\rightarrow$ net `INSERT`, `UPDATE` + `UPDATE` $\rightarrow$ net `UPDATE`,
      or `INSERT` + `DELETE` within the compaction window) to bound
      `FB_REPL_JOURNAL$` growth, and automatically rotate pruned entries into
      `ReplicationJournalArchive` bundles via `applyRetentionPolicy()`.
- [x] **4. Replication Metrics Hooks & `<firebird-repl>` DLQ / Telemetry Inspector (`createReplicationMetricsCollector` / `formatPrometheusReplicationMetrics`).**
      Provide structured replication telemetry (`lagEntries`, `lagMs`,
      `journalDepth`, `activeSlots`, `dlqDepth`, `throughputEntriesPerSec`,
      `conflictRate`, `bytesTransferred`) with Prometheus text exposition and
      OpenTelemetry export helpers, and surface `FB_REPL_DLQ$` quarantined
      entries in `<firebird-repl>`'s Replication Inspector.
- [x] **5. Schema-Aware Replication & DDL Compatibility / Conflict Guard (`classifyDdlStatement` / `resolveDdlConflict` / `checkReplicationSchemaCompatibility`).**
      Classify incoming DDL statements into additive vs. destructive schema
      operations, guard subscriber DDL replay with `ddlPolicy: 'apply' | 'idempotent' | 'additive-only'`,
      and inspect source vs. replica catalogs to detect missing or incompatible
      columns and generate remediation DDL.

---

### M16 — Native Firebird Engine Replication (`RDB$PUBLICATIONS`, `replication.conf`, `IAttachment::createReplicator` & Binary Changelog Applier)

Firebird's own JRD replication subsystem (`src/jrd/replication/`: `Config.cpp`,
`ChangeLog.cpp`, `Manager.cpp`, `Replicator.cpp`, `Applier.cpp`) is already
compiled into `firebird-embedded.wasm`. M16 wires the real C++ engine
replication pipeline end-to-end across WASM (`FirebirdWasm` / `FirebirdBrowser`)
and Node (`FirebirdLite`):

- [x] **1. Native Engine Publication DDL & Catalog Helpers (`enableEnginePublication` / `disableEnginePublication` / `includeTablesInPublication` / `excludeTablesFromPublication` / `getEnginePublicationStatus`).**
      Drive Firebird's built-in publication catalog (`RDB$PUBLICATIONS` and
      `RDB$PUBLICATION_TABLES`) via native SQL (`ALTER DATABASE INCLUDE ALL TO PUBLICATION`,
      `ALTER DATABASE INCLUDE TABLE ... TO PUBLICATION`, `ALTER DATABASE EXCLUDE TABLE ... FROM PUBLICATION`,
      `ALTER DATABASE ENABLE PUBLICATION`, `ALTER DATABASE DISABLE PUBLICATION`),
      and query `RDB$GET_CONTEXT('SYSTEM', 'REPLICA_MODE')`, `RDB$GET_CONTEXT('SYSTEM', 'REPLICATION_SEQUENCE')`,
      and `RDB$PUBLICATIONS`.
- [x] **2. WASM `replication.conf` Provisioning & Native `"FBCHANGELOG\0"` Changelog Segment Parser (`buildReplicationConf` / `configureWasmReplicationConf` / `parseFbChangelogSegment` / `readWasmChangelogSegments`).**
      Configure Firebird's `/usr/local/firebird/replication.conf` inside the WASM
      virtual filesystem (`journal_directory`, `journal_archive_directory`,
      `journal_archive_timeout`, `verbose_logging`) so JRD's `Replication::Manager`
      / `ChangeLog` writes real Firebird `"FBCHANGELOG\0"` binary changelog
      segment files (`48`-byte `ChangeLog::Header` + `16`-byte `Replication::Block`
      packets) directly to `MEMFS` on transaction commit, and parse blocks,
      atoms (`opDefineAtom`), and DDL statements (`opExecuteSqlIntl`).
- [x] **3. C++ `IAttachment::createReplicator` (`IReplicator`) Bridge in `fb_wasm_api.cpp` (`fb_replicate_changelog` / `fb_set_replica_mode` / `applyFbChangelogSegmentToDatabase`).**
      Expose Firebird's public OO replication applier (`IAttachment::createReplicator`,
      `IReplicator::process`, `IReplicator::close`) and `isc_dpb_set_db_replica`
      through `fb_wasm_api.cpp` (`_fb_replicate_changelog` and `_fb_set_replica_mode`)
      plus a TypeScript applier helper (`applyFbChangelogSegmentToDatabase`).
- [x] **4. Unified `engineMode: 'native' | 'trigger' | 'auto'` in `createPublication`.**
      Add `engineMode: 'native' | 'trigger' | 'auto'` support to `firebird-wasm/replication`
      that automatically synchronizes Firebird's native `RDB$PUBLICATIONS` /
      `RDB$PUBLICATION_TABLES` catalog when creating publications against a real
      Firebird engine while seamlessly falling back on lightweight mock databases.
- [x] **5. Real-Engine WASM & Unit Native Replication Integration Tests (`wasm-integration.test.ts` + `replication.test.ts`).**
      Verify end-to-end native engine replication (`ALTER DATABASE ENABLE PUBLICATION`
      $\rightarrow$ commit `INSERT` / `UPDATE` / `DELETE` / `ALTER TABLE` transactions
      on the real threaded Firebird WASM engine $\rightarrow$ harvest and parse
      the generated `.journal-000000001` `"FBCHANGELOG\0"` binary segment from
      `MEMFS` $\rightarrow$ replay onto a replica database).

---

### M17 — `"FBCHANGELOG\0"` Binary Record & Sequence Decoder, Continuous Changelog Archiver Transport, `<firebird-repl>` Native Publication Inspector & Simulator v4

- [x] **1. Full `"FBCHANGELOG\0"` Binary Operation & Sequence Decoder (`decodeFbChangelogOperations` / `fbChangelogToLogicalEntries`).**
      Decode all internal Firebird `Replication::Block` opcodes inside `"FBCHANGELOG\0"`
      segments (`opStartTransaction`, `opPrepareTransaction`, `opCommitTransaction`,
      `opRollbackTransaction`, `opCleanupTransaction`, `opStartSavepoint`,
      `opReleaseSavepoint`, `opRollbackSavepoint`, `opDefineAtom`, `opInsertRecord`,
      `opUpdateRecord`, `opDeleteRecord`, `opStoreBlob`, `opExecuteSql`,
      `opSetSequence`, `opExecuteSqlIntl`), extracting atom-table mappings,
      sequence watermarks (`opSetSequence`), and record buffers.
- [x] **2. Continuous Native Changelog Poller, Archiver & Transport Stream (`createWasmChangelogPoller`).**
      Watch/poll `journal_archive_directory` and `journal_directory` in Emscripten
      `MEMFS` (or Node.js filesystem), streaming newly sealed `.journal-NNNNNNNNN`
      `"FBCHANGELOG\0"` segments to subscribers, applying them via
      `applyFbChangelogSegmentToDatabase()`, tracking the replica's last applied
      native `sequence`, and optionally unlinking acknowledged archive files.
- [x] **3. `<firebird-repl>` Native Engine Publication (`RDB$PUBLICATIONS`) & Changelog Inspector.**
      Extend `<firebird-repl>`'s `Replication` tab and `el.replication()` summary
      to inspect Firebird's native `RDB$PUBLICATIONS` and `RDB$PUBLICATION_TABLES`
      catalogs (`active`, `autoEnable`, `publishedTables`, `replicaMode`,
      `replicationSequence`) alongside logical `FB_REPL_JOURNAL$` metrics.
- [x] **4. Replication Simulator v4: Native `"FBCHANGELOG\0"` Segment Builder, Hex/Block Inspector & Guided Scenario 11 (`demo/public/replication.html`).**
      Upgrade `demo/public/replication.html` and `demo/public/replication.js` with
      a live `"FBCHANGELOG\0"` 48-byte `ChangeLog::Header` + 16-byte
      `Replication::Block` packet inspector, `RDB$PUBLICATIONS` status badge, and
      **Scenario 11: Native Engine Replication (`RDB$PUBLICATIONS` + `"FBCHANGELOG\0"` Segments)**,
      covered by Playwright E2E tests in `e2e/tests/replication-demo.spec.ts`.
- [x] **5. Rebuild WASM Artifacts (`firebird-embedded.{js,wasm}` & `firebird-embedded-st.{js,wasm}`) with `_fb_replicate_changelog` & `_fb_set_replica_mode`.**
      Link `_fb_replicate_changelog` (`IAttachment::createReplicator`) and
      `_fb_set_replica_mode` (`isc_dpb_set_db_replica`) into the distributed WASM
      binaries on the next `build:wasm` pass and verify direct binary block
      application between two WASM databases.

---

### M18 — Replication Speed, Worker/Network Native Changelog Streaming, Modular Architecture, Unified Client API & One-Liner Sync DX

Next-horizon improvements across **Replication**, **Speed & Performance**, **Interface & Unified API**, **Refactoring & Modularity**, and **Ease of Use**:

- [x] **1. Native Engine Replication Across Workers, `opfs://`, Network Transports & Auto-Introspected JRD Schemas (`setReplicaMode` / `applyChangelog` / `introspectJrdTableSchemas`).**
      Expose `_fb_set_replica_mode` and `_fb_replicate_changelog` directly on
      `EngineTransport` (`DirectTransport`, `WorkerTransport`, `SharedEngineTransport`,
      `serveEngine`) and `FirebirdBrowser` (`db.setReplicaMode()`,
      `db.applyChangelog()`) with zero-copy `Transferable` buffer handoff; extend
      HTTP/SSE & WebSocket replication transports (`createHttpReplicationHandler`
      / `createHttpReplicationClient` / `createWebSocketReplicationPeer`) to stream
      raw/gzipped `"FBCHANGELOG\0"` binary segments; and automatically derive
      `JrdColumnDescriptor[]` from `RDB$RELATION_FIELDS` + `RDB$FIELDS`
      (`introspectJrdTableSchemas()`).
- [x] **2. High-Speed Batched Replication Replay (`UPDATE OR INSERT ... MATCHING` + `execBatch` / `IBatch`) & Lazy Journal Decoding.**
      Eliminate the `2x` per-row `SELECT *` + single-row `INSERT`/`UPDATE` round-trip
      bottleneck in logical subscription replay and `bootstrapReplica()` by grouping
      contiguous `(table, operation)` mutations into single-statement
      `UPDATE OR INSERT INTO <table> (...) VALUES (...) MATCHING (<pk>)` / `DELETE`
      batches executed via `execBatch` (`IBatch`), with automatic per-row savepoint
      fallback on constraint quarantine (`FB_REPL_DLQ$`), SQL `ROWS 1 TO ?` limit
      pushdown, and lazy `BEFORE_JSON` parsing.
- [x] **3. Unified `FirebirdDatabase` Interface, Universal `openDatabase(uri)` Factory, `Symbol.asyncDispose` & Structured `FirebirdError`.**
      Provide an isomorphic `openDatabase(uri, options?)` factory (`memory://`,
      `idb://`, `opfs://`, local `.fdb` paths, `firebird://` URLs) returning a
      unified `FirebirdDatabase` contract across `FirebirdBrowser` and
      `FirebirdLite` (harmonizing `exec()` / `execute()` and `Symbol.asyncDispose`
      for `await using db = await openDatabase(...)`), alongside structured
      `FirebirdError` (`parseFirebirdError` / `toFirebirdError`) with `sqlcode`,
      `gdscode`, `symbol`, `table`, `constraint`, and remediation `hint` fields.
- [x] **4. Modular Architecture Refactoring (Decomposing `src/replication/` & Shared `DatabaseCore` Subsystems).**
      Split the 10,500-line `src/replication/index.ts` monolith into 11 focused,
      acyclic submodules (`types.ts`, `shared.ts`, `hlc-crdt.ts`, `catalog.ts`,
      `ddl-guard.ts`, `segments.ts`, `native-changelog.ts`, `transports.ts`,
      `metrics.ts`, `core.ts`, `presets.ts`) behind a 100% backward-compatible
      barrel with `"sideEffects": false`, and extract shared higher-level database
      subsystem glue (`DatabaseCoreSubsystems` + cancellation/savepoint helpers in
      `src/database-core.ts`) across `FirebirdLite` and `FirebirdBrowser`.
- [x] **5. One-Liner `syncDatabases()` & `db.syncWith()` Progressive-Disclosure DX Presets.**
      Provide high-level `syncDatabases(primary, replica, options?)` and
      `db.syncWith(peerOrUrl, options?)` helpers (`tables: '*'`,
      `mode: 'auto' | 'native' | 'logical'`, `bootstrap: true`, `live: true`)
      returning a unified `SyncHandle` (`waitForIdle()`, `syncNow()`, `pause()`,
      `resume()`, `stats()`, `stop()`, `[Symbol.asyncDispose]()`).

---

### M19 — End-to-End Native Engine Sync (`mode: 'native'`), Columnar & Apache Arrow IPC Queries, WebRTC & Resilient Transports, Standard Schema / Typed SQL & `firebird-wasm` CLI

- [x] **1. End-to-End Native Engine Sync Preset (`mode: 'native'`) & Single-Thread Inline `"FBCHANGELOG\0"` Emission.**
      Wire `syncDatabases()` and `db.syncWith()` (`mode: 'native' | 'auto'`) end-to-end
      across WASM and network peers (`enableEnginePublication` / `replication.conf`
      provisioning, `.journal-*` harvesting via `createWasmChangelogPoller` or inline
      single-thread `"FBCHANGELOG\0"` builder/flusher when `SharedArrayBuffer` /
      `pthread` archivers are unavailable, gzipped HTTP/WebSocket streaming, and
      `db.applyChangelog()` / `IReplicator` replay), plus patch `fb_wasm_api.cpp` for
      synchronous single-thread changelog flushing.
- [x] **2. Zero-Copy Columnar Result Buffers & Apache Arrow IPC Streaming (`queryColumnar()` / `queryArrow()`).**
      Extend the binary result decoder and `FirebirdDatabase` (`FirebirdBrowser` &
      `FirebirdLite`) with typed columnar result buffers (`Int32Array`, `Float64Array`,
      `BigInt64Array`, dictionary/offset UTF-8 buffers, `Uint8Array` validity bitmaps)
      and standard **Apache Arrow IPC** stream/file serialization (`encodeArrowIpc`,
      `decodeArrowIpc`, `db.queryColumnar()`, `db.queryArrow()`) for zero-per-row-object
      analytical queries, data grids, and vector/FTS scans.
- [x] **3. WebRTC DataChannel Peer-to-Peer Sync (`createWebRtcReplicationPeer`) & Resilient Auto-Reconnecting Transports.**
      Add `createWebRtcReplicationPeer()` (with automatic SCTP 16–64 KB frame chunking,
      CRC/sequence reassembly, and backpressure control for large snapshots and
      `"FBCHANGELOG\0"` segments across browser/desktop peers), and upgrade HTTP/SSE &
      WebSocket replication transports with exponential backoff + jitter, connection
      lifecycle state events (`'connecting' | 'online' | 'backoff' | 'offline'`), and
      resumable chunked snapshot bootstrap.
- [x] **4. Standard Schema v1 Validation (`Zod` / `Valibot` / `ArkType`) & Typed SQL Helpers (`createTypedSql<DB>()`).**
      Support Standard Schema v1 (`~standard`) validators on `db.query(..., { schema })`
      and replication table configs (`validateSchema` with automatic `FB_REPL_DLQ$`
      quarantine on invalid incoming rows), and provide `createTypedSql<DB>(db)` for
      compile-time table/column checking and typed result rows on tagged SQL queries.
- [x] **5. Driver Modularization (`firebird-browser` / `firebird` Submodules) & `npx firebird-wasm` Developer CLI.**
      Decompose `src/browser/firebird-browser.ts` and `src/firebird.ts` by extracting
      focused submodules (snapshots/diffing, UDR registration, live event subscriptions,
      and shared stream/copy helpers), and ship a zero-dependency `firebird-wasm/cli`
      (`bin`: `firebird-wasm` supporting `repl`, `query`, `migrate`,
      `codegen --kysely|--drizzle`, `dump`, `restore`, and `inspect-changelog`).

---

### M20 — Binary/Page-Diff Bootstrap & Object-Store WAL PITR, Pipelined Queries & Binary Params (`"FBP\x01"`), Incremental/Columnar Live Queries, Reactive Sync Hooks & Core Monolith Decomposition

- [x] **1. Binary `.fdb` / Page-Diff Replica Bootstrap & S3 / R2 / HTTP Object-Store WAL Shipping (`PITR`).**
      Add `bootstrapStrategy: 'binary-image' | 'page-diff' | 'logical'` to
      `bootstrapReplica()` and `syncDatabases()` for 10–20× faster cold seeding via
      raw/gzipped `.fdb` images or `PAGE_DIFF_MAGIC` incremental page diffs before
      switching to `"FBCHANGELOG\0"` / logical streaming, plus a zero-dependency
      Object-Store WAL Archiver & Follower (`createObjectStoreReplicationTarget`,
      `restoreDatabaseToPointInTime`) using Fetch + WebCrypto AWS SigV4 / presigned
      URLs for S3, Cloudflare R2, MinIO, or HTTP buckets.
- [x] **2. Pipelined Multi-Statement Execution (`db.pipeline()`) & Binary Parameter Wire Frame (`"FBP\x01"`).**
      Introduce a compact `"FBP\x01"` binary parameter wire encoder/decoder (`Int32`,
      `BigInt64`, `Float64`, `Boolean`, `UTF-8`, `Bytes`, `Null`) across
      `DirectTransport`, `WorkerTransport`, `SharedEngineTransport`, and
      `fb_wasm_api.cpp` to eliminate JSON parameter serialization, and add
      `db.pipeline(ops, { transaction? })` to batch heterogeneous `query` /
      `queryColumnar` / `queryArrow` / `execute` operations into a single cross-worker
      round-trip with zero-copy `Transferable` buffers.
- [x] **3. Incremental & Columnar Live Queries (`db.liveIncremental()` / `db.liveColumnar()`).**
      Extend reactive queries on `FirebirdDatabase` (`FirebirdBrowser` & `FirebirdLite`)
      with `db.liveIncremental(sql, params, { key })` emitting `{ rows, deltas }`
      (`'insert' | 'update' | 'delete'` row patches without reallocating unchanged row
      identities) and `db.liveColumnar(sql, params)` emitting typed `ColumnarQueryResult`
      vectors for zero-per-row-object analytical views and grids.
- [x] **4. Reactive Framework Sync Hooks (`react` / `vue` / `svelte` / `solid`), `<firebird-repl>` Sync/Arrow Inspector & `columnar` / `schema` Subpaths.**
      Expose `SyncHandle` status (`'connecting' | 'online' | 'backoff' | 'offline'`,
      LSN lag, DLQ count, `syncNow()`, `pause()`, `resume()`) and columnar queries across
      `firebird-wasm/react`, `firebird-wasm/vue`, `firebird-wasm/svelte`, and
      `firebird-wasm/solid`, add a Sync & Arrow Inspector panel to `<firebird-repl>`,
      and publish standalone tree-shakeable `firebird-wasm/columnar` and
      `firebird-wasm/schema` subpath exports.
- [x] **5. Core Monolith Decomposition (`replication/core.ts`, `firebird.ts`, `firebird-browser.ts`).**
      Decompose `src/replication/core.ts` into focused domain modules (`dlq-compaction.ts`,
      `bootstrap.ts`, `publication.ts`, `subscription.ts`, `orchestration.ts`, `mesh.ts`,
      `archive-retention.ts`, `object-store-wal.ts`) behind `src/replication/index.ts`,
      and extract `node-native-bindings.ts`, `firebird-tx.ts`, `firebird-browser-tx.ts`,
      `pipeline.ts`, and `live-incremental.ts` from `src/firebird.ts` and
      `src/browser/firebird-browser.ts` while preserving 100% public API and export parity.

---

### M21 — Read/Write Replica Router & Causal Fencing, Streaming Columnar/Arrow Cursors & Prepared Pipelines, Typed `db.table<T>()` API, CLI Sync/WAL/Bench Commands & Transport/Changelog/REPL Decomposition

- [x] **1. Read/Write Replica Router, Causal Read-Your-Writes Fencing & Object-Store Checkpoint Rotation (`createReplicaRouter`).**
      Add `createReplicaRouter({ primary, replicas, consistency: 'read-your-writes' | 'bounded-staleness' | 'eventual', maxStalenessMs?, failover? })`
      implementing `FirebirdDatabase` to route writes/DDL to `primary` and distribute reads
      across healthy replicas with per-session causal `minLsn` fencing (automatic catch-up
      or primary fallback) and optional replica failover promotion, plus automatic
      checkpoint rotation (`checkpointEverySegments`) and superseded WAL pruning
      (`pruneArchivedSegments`) in `createObjectStoreReplicationTarget`.
- [x] **2. Streaming Columnar & Apache Arrow IPC Cursors (`db.queryColumnarStream()` / `db.queryArrowStream()`) & Prepared Pipelines (`db.preparePipeline()`).**
      Add bounded-memory `db.queryColumnarStream(sql, params?, { batchSize? })`
      (`AsyncIterable<ColumnarQueryResult>`) and `db.queryArrowStream(sql, params?, { batchSize? })`
      (`ReadableStream<Uint8Array>` emitting an Arrow IPC V5 `Schema` header + chunked
      `RecordBatch` frames + EOS marker, with multi-batch `decodeArrowIpc()` support), plus
      `db.preparePipeline(templates)` pre-compiling reusable `stmtHandle` pipelines shipped
      purely with `"FBP\x01"` / `"FBP\x02"` binary parameter frames.
- [x] **3. Zero-Boilerplate Typed Table & Upsert API (`db.table<T>()`).**
      Add `db.table<T>(name, { primaryKey?, schema? })` (and `tx.table<T>(...)`) across
      `FirebirdBrowser`, `FirebirdLite`, and `ReplicaRouter` providing fluent typed
      `get`, `findOne`, `findMany`, keyset-paginated `findPage`, `count`, `exists`,
      `insert`, `insertMany` (`IBatch`), `upsert` / `upsertMany`
      (`UPDATE OR INSERT ... MATCHING`), `update`, `updateWhere`, `delete`, `deleteWhere`,
      `live`, and `liveIncremental` with Standard Schema v1 validation.
- [x] **4. CLI Replication, Object-Store WAL & Benchmark Commands (`npx firebird-wasm sync | wal-ship | pitr-restore | bench`).**
      Extend `firebird-wasm/cli` with `sync` (one-shot or `--watch` continuous sync with
      `--mode` and `--bootstrap`), `wal-ship` & `pitr-restore` (supporting local directory
      object stores as well as S3/R2/HTTP endpoints), and `bench` (reporting row, columnar,
      Arrow IPC, `IBatch`, and `preparePipeline` throughput).
- [x] **5. Transport, Native Changelog & REPL Monolith Decomposition.**
      Split `src/browser/engine-transport.ts` (`wasm-abi-types.ts`, `result-decoder.ts`,
      `engine-transport.ts`), `src/replication/native-changelog.ts` (`jrd-record-codec.ts`,
      `changelog-parser.ts`, `changelog-encoder.ts`, `native-changelog.ts`), and
      `src/repl/index.ts` (`repl-styles.ts`, `repl-inspectors.ts`, `repl/index.ts`) into
      clean, single-responsibility modules with 100% export parity.

---

### M22 — Multi-Tenant Replication Slices & Isolation Guard, Zero-Copy Arrow IPC Ingestion & Cached `db.table<T>()`, Optimistic Local-First Store & Hooks, CLI `serve-sync` Server & Sub-2,000-Line Codebase Completion

- [x] **1. Multi-Tenant Partitioned Replication Slices & Inbound Tenant Isolation Guard (`createTenantReplicationSlice`).**
      Add `createTenantReplicationSlice({ primary, replica, tenantColumn, tenantId, sharedTables?, direction?, concurrency? })`
      for per-tenant / per-workspace edge & browser replicas (`WHERE TENANT_ID = ?` +
      shared read-only reference tables), enforce `TenantIsolationError` / HTTP `403`
      inbound push guards across `createHttpReplicationHandler`,
      `createWebSocketReplicationPeer`, and `createSubscription`, and add parallel
      multi-table snapshot seeding (`concurrency`).
- [x] **2. Zero-Copy Apache Arrow IPC Ingestion (`db.loadArrowIpc()` / `table.insertArrow()`) & Prepared-Statement Caching in `db.table<T>()`.**
      Add `db.loadArrowIpc(tableName, source, { createTable?, upsertMatching?, batchSize? })`
      and `table.insertArrow()` / `table.upsertArrow()` packing decoded Arrow IPC V5
      vectors (or streaming `ReadableStream<Uint8Array>`) directly into `"FBP\x02"`
      binary wire batches (`IBatch`) without intermediate JS row objects, plus automatic
      LRU `PreparedStatement` caching inside `db.table<T>()`.
- [x] **3. Optimistic Local-First Mutations & Reactive Table Hooks (`createOptimisticMutationStore` + `react`/`vue`/`svelte`/`solid`).**
      Add `createOptimisticMutationStore(db, { syncHandle? })` with instant optimistic
      local mutations, automatic inverse-row rollback on remote rejection or manual
      `revert()`, and reactive `useTable<T>()` / `createTable<T>()` and
      `useOptimisticMutation()` / `createOptimisticMutation()` hooks across all 4
      framework adapters.
- [x] **4. Zero-Config CLI Replication Server (`npx firebird-wasm serve-sync`) & `<firebird-repl>` Arrow Import/Export Actions.**
      Add `npx firebird-wasm serve-sync <uri> [--port <port>] [--api-key <token>] [--tenant-column <col>] [--cors]`
      (`startCliReplicationServer`) serving HTTP/SSE replication and `/arrow` IPC
      queries out of the box, plus `repl.exportArrow()` / `repl.importArrow()` and UI
      controls in `<firebird-repl>`.
- [x] **5. Sub-2,000-Line Codebase Completion (`firebird-browser.ts`, `firebird.ts`, `udr.ts`).**
      Decompose `src/browser/firebird-browser.ts` (`firebird-browser-streams.ts`,
      `firebird-browser-storage.ts`), `src/firebird.ts` (`firebird-streams.ts`), and
      `src/browser/udr.ts` (`udr-parser.ts`, `udr.ts`) so every non-test `.ts` source
      file across the entire repository is strictly under 2,000 lines.

---

### M23 — WebCrypto JWT Tenant Claims & Role Auth, Crash-Safe Durable Optimistic Outbox & Rebase, Arrow IPC Snapshot Bootstrap, Declarative Virtual Tables (`db.registerVirtualTable()`) & Editable `<firebird-repl>` Outbox

- [x] **1. WebCrypto JWT Tenant Claims & Role-Based Sync Auth (`verifySyncJwt`, `createJwtTenantAuthResolver`, `serve-sync --jwt-secret`).**
      Add zero-dependency WebCrypto (`crypto.subtle` HMAC-SHA256 / ECDSA P-256 / Ed25519)
      JWT signing & verification (`signSyncJwt`, `verifySyncJwt`, `SyncJwtError`,
      `createJwtTenantAuthResolver`) integrated into `createHttpReplicationHandler`,
      `createWebSocketReplicationPeer`, and `npx firebird-wasm serve-sync --jwt-secret <key> [--jwt-tenant-claim <claim>]`
      to cryptographically enforce per-tenant slice isolation, `'reader' | 'writer' | 'admin'`
      push permissions, and allowed table scopes from `Authorization: Bearer <jwt>`.
- [x] **2. Crash-Safe Durable Optimistic Outbox (`FB_OPTIMISTIC_OUTBOX$`) & Offline Rebase.**
      Add `{ persist: true, conflictStrategy?: 'revert' | 'rebase-fields' }` to
      `createOptimisticMutationStore(db, ...)` persisting pending mutations and rollback
      pre-images atomically in `FB_OPTIMISTIC_OUTBOX$`, hydrating queued mutations across
      reloads/restarts (`hydrate()`), and rebasing non-overlapping column edits on top of
      incoming remote `ReplicationLogEntry[]` updates (`rebase()`).
- [x] **3. Zero-Copy Arrow IPC Filtered Replica Bootstrap (`bootstrapStrategy: 'arrow-ipc'` & `GET /snapshot?format=arrow`).**
      Add `bootstrapStrategy: 'arrow-ipc'`, `exportArrowSnapshot()`, and
      `applyArrowSnapshot()` streaming partitioned / tenant-filtered table snapshots from
      `db.queryArrowStream()` over HTTP (`GET /snapshot?format=arrow` with optional gzip)
      directly into `replica.loadArrowIpc()` (`"FBP\x02"` `IBatch`) with zero intermediate
      JS row objects.
- [x] **4. Declarative Virtual Tables & Remote `/arrow` Federation (`db.registerVirtualTable()`).**
      Add `db.registerVirtualTable(name, provider, { primaryKey?, columns?, ttlMs? })` on
      `FirebirdBrowser` and `FirebirdLite` to mount Apache Arrow IPC buffers/streams,
      remote `serve-sync` `/arrow` endpoints, CSV/JSONL data, or async JS iterables as
      SQL-queryable Firebird relations (`SELECT ... JOIN`) with automatic schema inference
      and on-demand `refresh()`.
- [x] **5. Editable `<firebird-repl>` Result Grid + Outbox Inspector, Simulator Scenario 17 & Core Module Split (`columnar.ts`, `node-native-bindings.ts`).**
      Add opt-in inline cell editing, optimistic pending badges, and an `Outbox` inspector
      in `<firebird-repl>`, add Simulator **Scenario 17** (`jwt-arrow-outbox`), and split
      `src/columnar.ts` (`arrow-ipc-codec.ts`) and `src/node-native-bindings.ts`
      (`node-native-batch.ts`) while keeping every non-test `.ts` source file strictly
      under 2,000 lines.

---

### M24 — JWKS Key Rotation & Row-Level RLS Claims, Incremental Materialized Views (`db.createMaterializedView()`), Streaming CSV/NDJSON <-> Arrow IPC Converters & CLI `export-arrow`/`import-arrow`, Local-First Undo/Redo Stack & Sub-1,800-Line Module Split

- [x] **1. JWKS Key Rotation, Per-Row RLS Filter Claims & Live Token Refresh (`createJwksKeyProvider`, `rls` JWT Claims & `serve-sync --jwks-url`).**
      Add `createJwksKeyProvider({ jwksUrl | keys, cacheTtlMs? })` with `kid` lookup and
      automatic refresh on unknown `kid`, enforce fine-grained JWT `rls` row predicates
      across outbound `/changes` + `/snapshot` (JSON & Arrow IPC) and inbound `/push`,
      add dynamic token rotation (`client.setAuthToken()` / `wsPeer.refreshAuth()`), and
      add `--jwks-url <url>` to `npx firebird-wasm serve-sync`.
- [x] **2. Persistent & Auto-Refreshing Materialized Views (`db.createMaterializedView()`).**
      Add `db.createMaterializedView(name, selectSql, { primaryKey?, indexes?, refreshStrategy?, watchTables?, intervalMs? })`
      and `db.listMaterializedViews()` (`FB_MATVIEWS$`) across `FirebirdBrowser`,
      `FirebirdLite`, and `ReplicaRouter`, supporting `'full'` and keyed `'diff'` refresh,
      automatic refresh on watched table mutations, and `mv.liveIncremental()`.
- [x] **3. Streaming CSV / NDJSON <-> Apache Arrow IPC V5 Converters & CLI `export-arrow` / `import-arrow`.**
      Add bounded-memory streaming transcoders (`ndjsonToArrowStream`, `csvToArrowStream`,
      `arrowToNdjsonStream`, `arrowToCsvStream`) plus CLI `npx firebird-wasm export-arrow`
      and `npx firebird-wasm import-arrow` subcommands (with `--gzip`, `--create-table`,
      and `--pk`).
- [x] **4. Local-First Undo / Redo Stack (`createUndoRedoManager`) & Framework Hooks (`useUndoRedo` / `createUndoRedo`).**
      Add `createUndoRedoManager(db, { optimisticStore?, maxHistory?, broadcastChannel? })`
      with grouped action checkpoints (`run(label, fn)`), selective per-user inverse row
      `undo()` / `redo()`, cross-tab `BroadcastChannel` outbox sync, and `useUndoRedo` /
      `createUndoRedo` across React, Vue, Svelte, and Solid.
- [x] **5. `<firebird-repl>` Undo/Redo & Materialized View Inspector, Simulator Scenario 18 & Sub-1,800-Line Module Split.**
      Add `Undo` / `Redo` controls and Materialized Views inspection/refresh in
      `<firebird-repl>`, add Simulator **Scenario 18** (`jwks-rls-matview-undo`), and
      decompose `firebird-browser.ts`, `engine-transport.ts`, and `repl/index.ts` so every
      non-test `.ts` source file across the repository sits strictly under 1,800 lines.

---

### M25 — Real-Time SSE Fanout Hub & Zero-Polling Sync, Client-Side Column E2EE, Auto-Synced Quantized Hybrid Vector/BM25 Search, Declarative Schema Diff/Push & Sub-1,650-Line Module Split

- [x] **1. Real-Time SSE Fanout Hub, `Last-Event-ID` Resume & Zero-Polling HTTP Sync (`GET /events` Live Stream & `createSseReplicationClient`).**
      Upgrade `GET /events` in `createHttpReplicationHandler` and `startCliReplicationServer`
      (`npx firebird-wasm serve-sync`) into a multi-subscriber Server-Sent Events pub/sub
      fanout hub with `Last-Event-ID` catch-up, keep-alive heartbeats, and per-subscriber
      `tenantGuard` + JWT `tables` / `rls` delta filtering; add `createSseReplicationClient`
      and `liveSse?: boolean` on `syncWithPeer()` / `createTenantReplicationSlice()`.
- [x] **2. Client-Side Column-Level E2EE Sync & Key Rotation (`createColumnEncryptionTransformer` & Zero-Knowledge Relay).**
      Add WebCrypto AES-256-GCM + HKDF column-level encryption (`enc:v1:<kid>:...` with
      `(tableName, primaryKey, columnName)` AAD binding and multi-`kid` key-ring rotation)
      as a composable replication `RowTransformer` so routing/RLS columns stay queryable on
      untrusted relays while sensitive columns stay end-to-end encrypted.
- [x] **3. Auto-Maintained Hybrid Vector + BM25 Indexes with SQL Metadata Pushdown & Quantization (`autoSync` & Binary/`Int8` Quantization).**
      Extend `createVectorIndex`, `vectorSearch`, `createFtsIndex`, and `hybridSearch` with
      parameterized SQL `where` metadata pre-filtering, `autoSync: true` live maintenance on
      local `db.onQuery` + inbound replication hooks, and `int8` scalar / 1-bit binary
      quantization (`quantizeVectorInt8`, `quantizeVectorBinary`, `hammingDistance`) with
      exact `float32` top-$k$ rescoring.
- [x] **4. Declarative Schema Diff / Push & CLI `schema-diff` / `schema-push` (`syncDatabaseSchema`).**
      Add `syncDatabaseSchema(sourceDbOrSql, targetDb, { dryRun?, allowDestructive? })`
      combining `introspect()`, `diffSchema()`, and transactional DDL execution with
      destructive-change guards, plus `npx firebird-wasm schema-diff` and
      `npx firebird-wasm schema-push` CLI subcommands.
- [x] **5. `<firebird-repl>` Schema-Diff & Vector/FTS Index Inspector, Simulator Scenario 19 & Sub-1,650-Line Module Split.**
      Surface HNSW Vector / BM25 FTS index telemetry and DDL schema-diff preview inside
      `<firebird-repl>`, add Simulator **Scenario 19** (`sse-fanout-e2ee-hybrid-rag`), and
      decompose `firebird-browser.ts`, `repl/index.ts`, and `firebird.ts` so every non-test
      `.ts` source file across the repository sits strictly under 1,650 lines.

---

### M26 — Real-Time Collaborative Presence & Awareness, Tamper-Evident Cryptographic Audit Chains, Semantic Query Cache & MMR/RAG Context Packer, Deterministic Anonymizer/Seeder & Sub-1,500-Line Module Split

- [x] **1. Real-Time Collaborative Presence, Ephemeral Awareness & Framework Hooks (`createPresenceRoom` & SSE / WS / Cross-Tab Awareness).**
      Add an ephemeral, non-WAL collaborative awareness layer (`createPresenceRoom({ peerId, initialState?, ttlMs?, heartbeatIntervalMs? })`)
      over `BroadcastChannel`, WebSocket, and HTTP/SSE (`POST /presence` + `event: presence` frames on
      `createHttpReplicationHandler` and `npx firebird-wasm serve-sync`, isolated per tenant/JWT) for live online
      peers, active table/row/cell cursors, and typing indicators, plus `usePresence` / `createPresence` hooks
      across React, Vue, Svelte 5, and SolidJS.
- [x] **2. Tamper-Evident Cryptographic Audit Log & Merkle Hash-Chain Verification (`createAuditLog` & `"FB_AUDIT_LOG$"` + CLI `verify-audit`).**
      Add `createAuditLog(db, { tables, actorResolver?, signKey? })` recording structured row diffs into
      `"FB_AUDIT_LOG$"` where each record links `ENTRY_HASH = SHA-256(PREV_HASH || SEQ || TS || ACTOR || TABLE || OP || KEY_JSON || DIFF_JSON)`
      (plus optional WebCrypto `ES256` / `EdDSA` / `HMAC` detached signatures and Merkle root checkpoints),
      `await audit.verifyChain()`, and `npx firebird-wasm verify-audit <uri> [--json]`.
- [x] **3. Semantic Query Cache, MMR Diversity Reranking & Token-Budgeted RAG Context Packer (`createSemanticCache` & `packRagContext`).**
      Add `createSemanticCache(db, { similarityThreshold?, ttlMs?, maxEntries?, quantization? })` backed by a
      persistent Firebird table + auto-synced quantized HNSW index for local/edge LLM & tool caching with hit/miss
      telemetry, Maximal Marginal Relevance (`mmrRerank` / `diversityLambda` on `vectorSearch` & `hybridSearch`),
      and `packRagContext(hits, { tokenBudget, dedupeOverlap?, formatCitation? })`.
- [x] **4. Deterministic PII Anonymizer & Foreign-Key-Aware Database Seeder (`anonymizeDatabase`, `seedDatabase` & CLI `anonymize` / `seed`).**
      Add `anonymizeDatabase(sourceDb, targetDbOrInPlace, { rules, seed? })` for deterministic dev/staging snapshot
      scrubbing and `seedDatabase(db, { tables?, rowsPerTable?, seed? })` generating synthetic rows from
      `introspect()` metadata (`NOT NULL`, `PRIMARY KEY`, `UNIQUE`, and topological foreign-key order), plus
      `npx firebird-wasm anonymize` and `npx firebird-wasm seed` CLI subcommands.
- [x] **5. `<firebird-repl>` Presence & Audit Chain Inspector, Simulator Scenario 20 & Sub-1,500-Line Module Split.**
      Surface live collaborative peer awareness badges and `"FB_AUDIT_LOG$"` hash-chain integrity verification inside
      `<firebird-repl>`, add Simulator **Scenario 20** (`presence-audit-chain-rag-cache`), and decompose
      `repl/index.ts`, `firebird-browser.ts`, `firebird.ts`, `engine-transport.ts`, and `fts/index.ts` so every
      non-test `.ts` source file across the repository sits strictly under 1,500 lines.

---

### M27 — Model Context Protocol (MCP) Server & Guarded Agent Tooling, Markdown/Code RAG Chunker & Ingester, OpenTelemetry & Prometheus `/metrics`, Authenticated Encrypted `.fbkp` Backups & Sub-1,350-Line Module Split

- [x] **1. Model Context Protocol (MCP) Server & Guarded Agent SQL/RAG Tooling (`createFirebirdMcpServer` & CLI `npx firebird-wasm mcp`).**
      Add a zero-dependency JSON-RPC 2.0 MCP server (`stdio` + Web Fetch HTTP `POST /mcp`) exposing embedded WASM or
      native Firebird databases to AI agents with `list_tables`, `describe_table`, `read_query` (`READ ONLY` transaction +
      row cap + timeout), opt-in `write_query` (`allowWrites` + optional `FB_AUDIT_LOG$` attestation), `explain_query`,
      and `hybrid_search` tools, plus `firebird://schema`, `firebird://table/{name}/sample`, and `firebird://audit/head`
      resources and CLI `npx firebird-wasm mcp <uri> [--allow-writes] [--audit] [--port <n>]`.
- [x] **2. Markdown/Code-Aware Document Chunker & Incremental RAG Ingestion Pipeline (`chunkDocument` & `createRagIngester`).**
      Add `chunkDocument(text, { maxTokens, overlapTokens?, strategy?: 'markdown' | 'recursive' | 'sentence' })` preserving
      heading breadcrumbs, character/line offsets, and SHA-256 content hashes, plus `createRagIngester(db, { table, embed, chunkOptions?, quantization? })`
      (`ingestDocument`, `ingestMany`, `deleteDocument`, `askContext`) skipping unchanged chunks via SHA-256 diffing,
      bulk-upserting via `IBatch`, maintaining HNSW + BM25 indexes, and pairing with `packRagContext` & `createSemanticCache`.
- [x] **3. OpenTelemetry Tracing, W3C `traceparent` Propagation & Prometheus `/metrics` Exporter (`createOtelInstrumentation` & `formatPrometheusMetrics`).**
      Add a zero-dependency OpenTelemetry-compatible span & metric bridge (`createOtelInstrumentation({ db, replicator?, tracer?, meter?, redactParams? })`)
      emitting structured spans (`db.system = 'firebird'`, page I/O counters, prepare-cache hits, replication lag/conflicts)
      with W3C `traceparent` propagation across HTTP/SSE/WS sync requests and OpenMetrics/Prometheus text exposition
      (`formatPrometheusMetrics` + `GET /metrics` on `createHttpReplicationHandler` and `npx firebird-wasm serve-sync`).
- [x] **4. Authenticated Encrypted Backup Archives, Incremental Chains & CLI `backup` / `verify-backup` (`createEncryptedBackup` & `restoreEncryptedBackup`).**
      Add a portable `.fbkp` backup container combining gzip compression, WebCrypto PBKDF2/HKDF AES-256-GCM authenticated
      encryption, per-block SHA-256 Merkle manifest, optional incremental page-diff base chains, and `FB_AUDIT_LOG$`
      Merkle root attestation (`createEncryptedBackup`, `verifyBackupArchive`, `restoreEncryptedBackup`), plus CLI
      `npx firebird-wasm backup <uri> --out <file.fbkp>` and `npx firebird-wasm verify-backup <file.fbkp>`.
- [x] **5. `<firebird-repl>` MCP & OpenMetrics Inspector, Simulator Scenario 21 & Sub-1,350-Line Module Split.**
      Surface MCP tool/resource inspection and OpenMetrics/Prometheus telemetry export inside `<firebird-repl>`, add
      Simulator **Scenario 21** (`mcp-agent-rag-ingest-otel-backup`), and decompose `firebird.ts`, `firebird-browser.ts`,
      `repl-inspectors.ts`, `engine-transport.ts`, `repl/index.ts`, and `cli.ts` so every non-test `.ts` source file
      across the repository sits strictly under 1,350 lines.

---

### M28 — Durable Transactional Job Queue & Workflows, Property Graph & GraphRAG Engine, Zero-Downtime Online Schema Migrations, Adaptive Index Advisor & Sub-1,200-Line Module Split

- [x] **1. Durable Transactional Job Queue, Cron Scheduler & Crash-Safe Agent Workflows (`createJobQueue` & CLI `npx firebird-wasm worker`).**
      Add a zero-dependency ACID background job queue & checkpointed workflow engine backed by `FB_JOB_QUEUE$`, `FB_JOB_DLQ$`,
      `FB_JOB_SCHEDULES$`, and `FB_WORKFLOW_STEPS$` with atomic lease acquisition, `dedupeKey` idempotency, exponential backoff,
      5-field cron + `@every` scheduling, instant `POST_EVENT` worker wakeups, crash-safe `runWorkflow()` step replay, and CLI
      `npx firebird-wasm worker <uri>`.
- [x] **2. Property Graph & Knowledge-GraphRAG Engine over Recursive CTEs + HNSW (`createKnowledgeGraph` & `graphRagSearch`).**
      Add relational property graphs (`FB_GRAPH_NODES`, `FB_GRAPH_EDGES`) powered by Firebird `WITH RECURSIVE` cycle-safe SQL
      traversal (`neighbors`, `shortestPath`, `pageRank`, Cypher-lite `matchPattern`), plus `graphRagSearch()` (and MCP
      `graph_search`) expanding hybrid vector/BM25 seed entities across multi-hop graph edges into citation-packed `packRagContext`
      output.
- [x] **3. Zero-Downtime Online Schema Migrations (Expand / Backfill / Contract) (`createOnlineMigrator` & CLI `npx firebird-wasm migrate-online`).**
      Add a declarative multi-phase online schema migration engine (`expand`, `backfill`, `verifyParity`, `contract`, `rollback`,
      `runAll`) installing bidirectional Firebird PSQL dual-write triggers during live migrations, backfilling in throttled keyset
      batches without stalling concurrent reads/sync, verifying parity, and exposing CLI `npx firebird-wasm migrate-online`.
- [x] **4. Adaptive Index Advisor, Workload Analyzer & Slow-Query Diagnostics (`createWorkloadAdvisor` & CLI `npx firebird-wasm advise`).**
      Combine `db.onQuery()` telemetry, `db.explain()` / `parseQueryPlan()`, and `RDB$INDICES` / foreign-key catalog inspection
      to detect `NATURAL` full-table scans, unindexed foreign keys, redundant prefix indexes, and high fetch-to-row amplification,
      emitting ranked `CREATE INDEX`, `DROP INDEX`, and `SET STATISTICS INDEX` recommendations via API, MCP (`advise_workload`),
      and CLI `npx firebird-wasm advise <uri>`.
- [x] **5. `<firebird-repl>` Index Advisor & Job Queue Inspector, Simulator Scenario 22 & Sub-1,200-Line Module Split.**
      Surface 1-click **Index Advisor** DDL recommendations and live `FB_JOB_QUEUE$` telemetry inside `<firebird-repl>`
      (`repl.adviseWorkload()`, `repl.jobQueueStats()`), add Simulator **Scenario 22** (`job-queue-graphrag-online-migrate-advisor`),
      and decompose all 14 source files in the `1,200–1,333` line band so every non-test `.ts` source file across the repository
      sits strictly under 1,200 lines.

---

### M29 — Time-Series Rollups & LTTB Downsampling, Spatial R-Tree & GeoJSON Engine, CloudEvents CDC / Webhook Sink, WinterCG Edge SQL Gateway & Sub-1,100-Line Module Split

- [x] **1. Time-Series Hypertable Policies, Gap-Filling & LTTB Downsampling (`createTimeSeriesStore`, `lttbDownsample` & `registerTimeSeriesFunctions`).**
      Add time-series analytics over Firebird tables (`FB_TS_POLICIES$`): epoch/interval `bucketQuery()` with `locf`
      (Last-Observation-Carried-Forward) and linear-interpolation gap-filling, Largest-Triangle-Three-Buckets (`lttbDownsample`)
      peak-preserving visual downsampling, incremental continuous-aggregate rollups (`refreshRollup`), sliding-window retention
      compaction (`applyRetention`), and `TS_BUCKET` SQL UDR registration.
- [x] **2. 2D Spatial R-Tree Index, GeoJSON / WKT & Geodesic Search (`createSpatialIndex`, `RTreeIndex` & `registerSpatialFunctions`).**
      Add zero-dependency WKT & GeoJSON geometry parsing (`Point`, `LineString`, `Polygon`, `BBox`), a persistent R-Tree spatial
      index (`FB_SPATIAL_INDEX$` with `autoSync` & `asReplicationIndexHook()`), `bboxSearch()`, Haversine `knnSearch()` /
      `withinRadius()`, ray-casting `pointInPolygon()`, and Firebird SQL UDRs (`ST_DISTANCE_M`, `ST_DWITHIN`, `ST_CONTAINS`,
      `ST_INTERSECTS`, `ST_AREA_M2`, `ST_ASGEOJSON`).
- [x] **3. CloudEvents v1.0 Change-Data-Capture (CDC) & Signed Webhook Sink (`createChangeStreamSink` & CLI `npx firebird-wasm cdc-sink`).**
      Stream committed `FB_REPL_JOURNAL$` mutations as CNCF **CloudEvents v1.0** JSON/NDJSON or Apache Arrow IPC micro-batches to
      external HTTP webhooks (with WebCrypto `HMAC-SHA256` `X-Firebird-Signature` headers, retry backoff, and `FB_CDC_DLQ$`
      quarantine) or pluggable sink adapters, persisted via `FB_CDC_OFFSETS$` LSN checkpoints and CLI `npx firebird-wasm cdc-sink`.
- [x] **4. WinterCG Edge SQL Gateway & Key-Value Page VFS (`createEdgeSqlGateway` & `KeyValuePageVFS`).**
      Add a WinterCG-standard `fetch(request): Promise<Response>` HTTP SQL & transactional batch-pipeline gateway (Cloudflare
      Workers / Durable Objects, Deno, Bun, Node) with Bearer / JWT auth, read-only & table allow-list SQL firewall, `ETag`
      conditional caching, Arrow IPC response streaming, and `KeyValuePageVFS` mapping Firebird pages onto chunked KV stores.
- [x] **5. `<firebird-repl>` Spatial & Time-Series Inspector, Simulator Scenario 23 & Sub-1,100-Line Module Split.**
      Surface R-Tree spatial index & time-series rollup policy inspection inside `<firebird-repl>` (`repl.spatialIndexes()`,
      `repl.timeSeriesPolicies()`), add Simulator **Scenario 23** (`timeseries-spatial-cdc-edge-gateway`), and decompose all 16
      source files in the `1,100–1,194` line band so every non-test `.ts` source file across `packages/firebird-wasm/src` sits
      strictly under 1,100 lines.

---

### M30 — System-Versioned Bitemporal Tables, Append-Only Event Store & CQRS Projections, Auto-GraphQL / JSON:API Zero-Code Gateway, Multi-Database `ATTACH` Federation & Sub-1,000-Line Module Split

- [x] **1. System-Versioned Bitemporal History Tables (`createTemporalTable` & `FOR SYSTEM_TIME AS OF` Rewriter).**
      Add SQL:2011-style temporal versioning over Firebird tables (`FB_THIST$<TABLE>` + `FB_TEMPORAL_META$` + automatic
      `AFTER INSERT OR UPDATE OR DELETE` PSQL triggers): point-in-time queries (`queryAsOf(ts)`, `queryBetween(startTs, endTs)`),
      `rewriteTemporalSql()` (`FOR SYSTEM_TIME AS OF <ts>` / `BETWEEN <a> AND <b>`), row-level revision history (`diffRowHistory(pk)`),
      selective row restoration (`revertRowAsOf(pk, ts)`), and retention pruning (`pruneHistoryBefore(cutoffTs)`).
- [x] **2. Append-Only Event Sourcing Store, Snapshots & CQRS Projections (`createEventStore` & CLI `npx firebird-wasm projections`).**
      Add optimistic-concurrency (`expectedVersion`, `ConcurrencyConflictError`) stream append & reading over `FB_EVENT_STORE$` +
      `FB_EVENT_SNAPSHOTS$`, schema upcasters (`upcasters`), idempotent checkpointed read-model projectors (`FB_EVENT_PROJECTIONS$`,
      `runProjections`, `rebuildProjection`, live `autoProject` auto-projection), and CLI `npx firebird-wasm projections <uri>`.
- [x] **3. Zero-Code Introspected GraphQL & RESTful JSON Gateway (`createAutoApiGateway` & CLI `npx firebird-wasm serve-api`).**
      Automatically introspect `db.introspect()` tables, primary keys, and foreign-key relations to serve a zero-dependency WinterCG
      `fetch(Request)` GraphQL (`POST /graphql` supporting nested FK relation batching without $N+1$ queries, `where` filtering,
      `limit`/`offset` pagination, and `insert`/`update`/`delete` mutations) + REST CRUD (`/rest/<table>`) endpoint with Bearer /
      JWT `rls` claims and OpenAPI 3.1 schema generation (`GET /openapi.json`), plus CLI `npx firebird-wasm serve-api <uri>`.
- [x] **4. Multi-Database `ATTACH` Cross-DB SQL Federation & Sharded Scatter-Gather (`createDatabaseFederation` & `createShardedPool`).**
      Query and join across multiple local/remote `FirebirdBrowser` or `FirebirdLite` instances (`attach('analytics', db)` /
      `ATTACH 'memory://analytics' AS analytics` -> `SELECT ... FROM orders o JOIN analytics.events e ON ...`), plus deterministic
      hash / range horizontal sharding (`createShardedPool`) with scatter-gather `SELECT` aggregation (`COUNT`/`SUM`/`MIN`/`MAX`/`AVG`/
      `ORDER BY`/`FIRST`), shard routing (`shardForKey`/`dbForKey`), and live shard rebalancing (`rebalanceTable`).
- [x] **5. `<firebird-repl>` Temporal & Event-Store Inspector, Simulator Scenario 24 & Sub-1,000-Line Module Split.**
      Surface temporal table & CQRS event-projection inspection inside `<firebird-repl>` (`repl.temporalTables()`,
      `repl.eventProjections()`), add Simulator **Scenario 24** (`temporal-eventstore-graphql-federation`), and decompose all 20
      remaining source files in the `1,000–1,098` line band so every non-test `.ts` source file across `packages/firebird-wasm/src`
      sits strictly under 1,000 lines.

---

### M31 — Electric Postgres Full Parity: CDN-Cacheable `/v1/shape` + SSE, On-Demand `subset__*` & Auto-DDL, Subquery `move-in`/`move-out` Shapes, `JSONB` GIN + `pg_trgm` Fuzzy Search & Prisma Adapter

- [x] **1. CDN-Cacheable Electric `/v1/shape` Protocol, `live_sse=true`, `DELETE /v1/shape` & Embedded WASM Shape Server (`createWasmShapeServer`).**
      Add deterministic CDN request-collapsing headers (`Cache-Control: public, max-age=..., immutable` on historical chunks, `ETag` /
      `304 Not Modified`, stateless snapshot page offsets, and deterministic `electric-cursor` live-poll bucketing), `live_sse=true`
      Server-Sent Events streaming on `/v1/shape`, `DELETE /v1/shape` handle rotation, and an isomorphic WinterCG `createWasmShapeServer(db)`
      serving Electric shapes directly from `FirebirdBrowser` or `FirebirdLite`.
- [x] **2. On-Demand `subset__*` Snapshots, Progressive Sync (`syncMode`) & Automatic Schema DDL (`autoCreateTable`).**
      Support Electric v1.1+ subset snapshot queries (`subset__where`, `subset__params`, `subset__order_by`, `subset__limit`,
      `subset__offset` + `POST` JSON body) on `/v1/shape`, client `syncMode: 'full' | 'progressive' | 'on-demand'` + `sync.requestSubset(...)`
      for instant partial hydration without downloading entire tables upfront, and `autoCreateTable: true | { migrateColumns?: boolean }` in
      `syncShapeToTable` / `syncShapesToTables` driven by `electric-schema`.
- [x] **3. Relational Subquery `WHERE` Shapes (`move-in` / `move-out`) & Exact `replica=full` `old_value` Capture.**
      Extend `translateWhere` and shape capture to support parameterized `IN (SELECT col FROM parent WHERE ...)` subqueries plus scalar
      functions (`LOWER`, `UPPER`, `COALESCE`, `TRIM`, `ABS`), automatically emitting synthetic `insert` (`move-in`) and `delete` (`move-out`)
      shape events when parent rows enter or leave the subquery filter, and capturing exact before-images for `replica=full` `old_value`
      on `UPDATE` and `DELETE`.
- [x] **4. Postgres `JSONB` SQL UDR & Inverted `GIN` Path Index (`createJsonGinIndex`) + `pg_trgm` Fuzzy Trigram Search (`createTrigramIndex`).**
      Add `registerJsonbFunctions(db)` (`JSON_VALUE`, `JSON_QUERY`, `JSON_CONTAINS` `@>`, `JSON_HAS_KEY` `?`, `JSON_SET`,
      `JSON_STRIP_NULLS`, `JSON_TYPEOF`) + persistent inverted `FB_JSON_GIN$` path-value index (`createJsonGinIndex`), alongside
      Postgres `pg_trgm`-compatible trigram similarity & Levenshtein fuzzy search (`createTrigramIndex`, `FB_TRGM_INDEX$`,
      `registerTrigramFunctions`: `SIMILARITY`, `WORD_SIMILARITY`, `LEVENSHTEIN`).
- [x] **5. Prisma Driver Adapter (`firebird-wasm/prisma`), `UUIDv7` / `ULID` SQL Pack, `<firebird-repl>` GIN/Trigram Inspector & Scenario 25.**
      Ship a `@prisma/driver-adapter-utils`-compatible `createFirebirdPrismaAdapter(db)` + monotonic `uuidv7()` / `ulid()` (`GEN_UUID_V7`,
      `GEN_ULID` SQL UDRs), surface `FB_JSON_GIN$` & `FB_TRGM_INDEX$` inspection inside `<firebird-repl>` (`repl.jsonGinIndexes()`,
      `repl.trigramIndexes()`), add Simulator **Scenario 25** (`electric-cdn-subset-subquery-jsonb-trgm`), and preserve the strict
      `< 1,000`-line modularity invariant across every non-test `.ts` source file in `packages/firebird-wasm/src`.

---

### M32 — TanStack DB Sync Collections, Algebraic Incremental View Maintenance (`IVM`), Postgres v3 Wire Protocol (`pgwire`) Server, Electric Auth Proxy + Signed Webhooks & `AGE`-Style Property Graph Engine

- [x] **1. TanStack DB Collection Adapter (`firebird-wasm/tanstack-db`) & Live Differential Queries (`createLiveDifferentialView`).**
      Ship a `@tanstack/db`-compatible collection adapter (`createFirebirdCollection`, `electricFirebirdCollectionOptions`) supporting
      optimistic `insert` / `update` / `delete` mutations with server `txid` reconciliation (`waitForTxId`) and local Firebird persistence,
      plus cross-collection reactive live joins (`createLiveDifferentialView`) emitting fine-grained `(added, modified, removed)` row deltas.
- [x] **2. Algebraic Incremental View Maintenance (`createIncrementalView` — Differential `Z-Set` Engine).**
      Add persistent `O(Δ)` Incremental View Maintenance (`FB_IVM_VIEWS$`) over weighted `Z-Set` (`+1` / `-1` multiplicity) delta streams
      supporting `FILTER`, `PROJECT`, `INNER`/`LEFT JOIN`, `GROUP BY` (`COUNT`, `SUM`, `AVG`, `MIN`, `MAX`), and `DISTINCT` — updating
      materialized view tables incrementally on base-table mutations without re-scanning base tables.
- [x] **3. Postgres v3 Wire Protocol (`pgwire`) TCP/WebSocket Server (`createPgWireServer` & CLI `serve-pgwire`).**
      Implement the PostgreSQL v3 binary Frontend/Backend wire protocol (`StartupMessage`, SSL-neg decline, cleartext / trust auth,
      `SimpleQuery`, Extended Query `Parse`/`Bind`/`Describe`/`Execute`/`Sync`, `$1..$n` -> `?` rewriting, and `pg_catalog` /
      `information_schema` compatibility queries) over `node:net` TCP and duplex streams, plus `firebird-wasm serve-pgwire`.
- [x] **4. Electric Auth Proxy, Shape-Scoped Row-Level Security & Signed Webhook Sink (`createElectricProxy` + `createShapeWebhookSink`).**
      Add WinterCG/HTTP middleware (`createElectricProxy`) wrapping `createShapeServer` / `createWasmShapeServer` with Bearer JWT & API-key
      verification, server-injected tenant `WHERE` predicates and column allow-lists, per-tenant token-bucket rate limiting, and
      HMAC-SHA256-signed webhook fan-out (`createShapeWebhookSink`) with retry backoff & durable `FB_WEBHOOK_OUTBOX$` dead-letter storage.
- [x] **5. `Apache AGE`-Style Labeled Property Graph (`createGraphStore`), `<firebird-repl>` IVM/Graph Inspector & Simulator Scenario 26.**
      Add multi-graph Cypher-style pattern matching (`match("(a:User {tier: 'pro'})-[:FOLLOWS*1..3]->(b:User)")`), weighted Dijkstra / BFS
      `shortestPath`, PageRank & connected-components analytics (`FB_AGE_GRAPHS$`, `FB_AGE_NODES$`, `FB_AGE_EDGES$`), surface `<firebird-repl>`
      `repl.incrementalViews()` & `repl.graphs()` inspectors, add Simulator **Scenario 26** (`tanstack-ivm-pgwire-proxy-age-graph`), and keep
      every non-test `.ts` file in `packages/firebird-wasm/src` strictly `< 1,000` lines.

---

### M33 — Collaborative Rich-Text (`RGA`) & `OR-Map` CRDTs, Analytical Apache Parquet (`PAR1`) Engine, `pgwire` v3 `COPY` Streaming + `pg_catalog`, Declarative SQL Row-Level Security (`RLS`) & Distributed `2PC` / Saga Coordinator

- [x] **1. Collaborative Rich-Text (`RGA`) & Nested JSON (`OR-Map`) Document CRDTs (`createCollaborativeDoc`, `FB_CRDT_DOCS$`).**
      Add character- and block-level Replicated Growable Array (`RGA`) sequence CRDTs and nested `OR-Map` JSON document CRDTs persisted in
      `FB_CRDT_DOCS$`, supporting compact causal state-vector delta sync (`encodeStateVector`, `encodeUpdateSince`, `applyUpdate`), relative
      cursor anchoring across concurrent edits, and `createRichCrdtConflictResolver` for `replicateDatabases()`.
- [x] **2. Zero-Dependency Apache Parquet (`PAR1`) Reader, Writer & Virtual Table Pushdown (`readParquet`, `writeParquet` & CLI `export-parquet` / `import-parquet`).**
      Ship a pure-TypeScript Apache Parquet (`PAR1`) columnar encoder & decoder supporting Thrift compact-protocol `FileMetaData`,
      `INT32` / `INT64` / `DOUBLE` / `BOOLEAN` / `UTF8` (`BYTE_ARRAY`) data pages, RLE/Bit-Packed null definition levels, dictionary
      encoding, row-group `min`/`max` statistics predicate pushdown, `exportParquet` / `loadParquet`, and CLI `export-parquet` / `import-parquet`.
- [x] **3. PostgreSQL `pgwire` v3 `COPY FROM STDIN` / `COPY TO STDOUT` Streaming & `pg_catalog` GUI Introspection.**
      Extend `createPgWireSession` / `createPgWireServer` with wire-level `COPY ... FROM STDIN` (`CopyInResponse` `'G'`, `CopyData` `'d'`,
      `CopyDone` `'c'`, `CopyFail` `'f'`) and `COPY ... TO STDOUT` (`CopyOutResponse` `'H'`) in CSV, TSV, and binary `PGCOPY` formats, plus
      `pg_catalog.pg_class` / `pg_namespace` / `pg_attribute` / `pg_index` catalog compatibility.
- [x] **4. Declarative Postgres-Style Row-Level Security Engine (`createRlsPolicyEngine`, `FB_RLS_POLICIES$`).**
      Add database-enforced `ENABLE ROW LEVEL SECURITY` policies (`FOR ALL | SELECT | INSERT | UPDATE | DELETE`, `USING (...)`,
      `WITH CHECK (...)`) persisted in `FB_RLS_POLICIES$`: bind session claims via `setSessionContext` (`RDB$SET_CONTEXT('USER_SESSION', ...)`),
      enforce `WITH CHECK` / `USING` on mutations via generated PSQL `BEFORE` triggers, and rewrite `SELECT` queries automatically.
- [x] **5. Distributed Two-Phase Commit (`2PC`) & Compensating Saga Coordinator (`createTwoPhaseCommitCoordinator`, `FB_2PC_TX$`), `<firebird-repl>` RLS/CRDT Inspector & Scenario 27.**
      Add atomic cross-database / cross-shard `2PC` transactions (`prepare` -> durable `FB_2PC_TX$` coordinator log -> `commit` / `rollback`
      + crash-recovery `recoverPending()`) and `executeSaga()`, surface `<firebird-repl>` `repl.rlsPolicies()` & `repl.crdtDocs()` inspectors,
      add Simulator **Scenario 27** (`crdt-rga-parquet-pgcopy-rls-2pc`), and keep every non-test `.ts` file strictly `< 1,000` lines.

---

### M34 — Apache Iceberg v2 Lakehouse Tables, `pgwire` `LISTEN`/`NOTIFY` + `pgoutput` Logical Replication, Postgres `ltree` & Range Exclusion Constraints, Searchable Blind-Index E2EE & Connection Pool

- [x] **1. Apache Iceberg v2 Lakehouse Table Format & Snapshot Time-Travel (`createIcebergTable`, `FB_ICEBERG_TABLES$` & CLI `export-iceberg`).**
      Layer the Apache Iceberg v2 open table specification (`metadata.json` v2, snapshot manifests, partition specs, column-ID schema
      evolution, and `PAR1` data files) over `ObjectStoreAdapter` storage: support `appendRows()`, `overwritePartition()`, `evolveSchema()`,
      `expireSnapshots()`, snapshot time-travel (`readSnapshot({ snapshotId | asOfTimestamp })`) with manifest & row-group `min`/`max`
      pruning, and `firebird-wasm export-iceberg`.
- [x] **2. PostgreSQL `pgwire` v3 `LISTEN` / `NOTIFY` Pub/Sub & `pgoutput` Logical Replication Slot Streaming.**
      Extend `createPgWireSession` / `createPgWireServer` with asynchronous `LISTEN <ch>` / `NOTIFY <ch>, '<payload>'` / `UNLISTEN`
      (`NotificationResponse` `'A'` frames across connected sessions and Firebird `POST_EVENT`s), plus `IDENTIFY_SYSTEM`,
      `CREATE_REPLICATION_SLOT ... LOGICAL pgoutput`, and `START_REPLICATION` (`CopyBothResponse` `'W'` streaming standard `pgoutput`
      `Begin`/`Relation`/`Insert`/`Update`/`Delete`/`Commit` frames and `StandbyStatusUpdate` `'r'` acks).
- [x] **3. Postgres `ltree` Hierarchical Path Index (`createLtreeIndex`, `FB_LTREE_INDEX$`) & Range Exclusion Constraints (`createRangeExclusionIndex`).**
      Add PostgreSQL `ltree` materialized hierarchy labels (`'Org.Eng.Database.Wasm'`, `@>` / `<@`, `lquery` wildcards `'*.Eng.*{1,2}'`,
      `lca()`, `subpath()`, `nlevel()` SQL UDRs + persistent prefix index) alongside `tsrange` / `daterange` / `int8range` interval algebra
      and calendar/booking exclusion constraints (`EXCLUDE USING gist (resource WITH =, period WITH &&)` in `FB_EXCLUSION_INDEX$`).
- [x] **4. Searchable Blind-Index & Trapdoor Bloom Encryption over E2EE Columns (`createSearchableEncryption`, `FB_BLIND_INDEX$`).**
      Add HMAC-SHA256 deterministic blind indexes, trigram Bloom-filter trapdoors, and `KEK`/`DEK` envelope key wrapping so apps can execute
      exact-match (`searchExact`) and substring (`searchSubstring`) queries over AES-256-GCM E2EE columns without exposing plaintext.
- [x] **5. Managed Multi-Worker Connection Pool (`createConnectionPool`) + TypeORM Driver (`firebird-wasm/typeorm`), `<firebird-repl>` Iceberg/Ltree Inspector & Scenario 28.**
      Ship a bounded connection pool (`createConnectionPool`) with `min`/`max` sizing, acquire timeouts, health checks, and statement
      warming + `createFirebirdTypeOrmDriver`, surface `<firebird-repl>` `repl.icebergTables()` & `repl.ltreeIndexes()` inspectors, add
      Simulator **Scenario 28** (`iceberg-pgoutput-ltree-blindindex-pool`), and keep every non-test `.ts` file strictly `< 1,000` lines.

---

### M35 — Electric Write-Path Ingest & Custom Mutators, Copy-on-Write Database Branching & 3-Way Merge, `pgwire` `SCRAM-SHA-256` + TLS & `PgBouncer` Multiplexing, `SPARSEVEC` / `ColBERT` / `PQ` Vector Retrieval & Probabilistic OLAP Sketches (`HLL` / `T-Digest`)

- [x] **1. Electric Through-the-DB Write-Path Ingest Server & Idempotent Custom Mutators (`createElectricIngestServer`, `FB_MUTATION_LEDGER$`).**
      Add a WinterCG/HTTP `POST /v1/ingest` write-path coordinator (`createElectricIngestServer`, `defineMutator`, `createIngestWriteSender`)
      accepting batched `LocalWrite` operations (`insert`/`update`/`delete`) and typed RPC custom mutators, enforcing idempotency keys in
      `FB_MUTATION_LEDGER$`, optimistic `before`-image conflict checks (`409 Conflict` with `serverRow`), per-table/mutator auth & validation
      hooks, atomic transaction execution, and authoritative `txid` watermarks for `/v1/shape` confirmation.
- [x] **2. Neon / Dolt-Style Copy-on-Write Database Branching & Three-Way Merge (`createBranchManager`, `FB_BRANCHES$` & CLI `branch`).**
      Add instant copy-on-write (`CoW`) database branching backed by shared page extents and per-branch delta overlays (`CowPageStore`)
      persisted in `FB_BRANCHES$`, plus table/row `diffBranch(source, target)`, conflict detection, `mergeBranch(source, target, { strategy })`,
      and `firebird-wasm branch` CLI subcommands.
- [x] **3. PostgreSQL `pgwire` v3 `SCRAM-SHA-256` SASL Auth, TLS `SSLRequest` Upgrade & `PgBouncer` Transaction Multiplexing (`firebird-wasm/pgwire`).**
      Extend `createPgWireSession` / `createPgWireServer` with RFC 5802 `AuthenticationSASL` (`10`/`11`/`12`) `SCRAM-SHA-256` challenge-response
      authentication, `node:tls` `SSLRequest` (`'S'`) socket upgrade, `CancelRequest` (`80877102`) backend key cancellation, and `PgBouncer`-style
      `transaction` / `statement` connection pool multiplexing (`createPgWirePooler`).
- [x] **4. `pgvector` `SPARSEVEC` (`SPLADE`), Multi-Vector `ColBERT` `MaxSim` Late Interaction & Product Quantization (`PQ`) (`firebird-wasm/vector`, `FB_VECTOR_PQ$`).**
      Add `SPARSEVEC` (`'{idx:val,...}/dim'` codec + inverted WAND dot-product search), multi-vector `ColBERT` `MaxSim` late-interaction
      scoring with binary signature prefiltering, and subspace Product Quantization (`trainPqCodebook`, `encodePqVector`, `adcDistance`,
      `createPqVectorIndex` in `FB_VECTOR_PQ$`).
- [x] **5. Probabilistic OLAP Sketches (`HyperLogLog`, `Count-Min Sketch`, `T-Digest` in `FB_SKETCHES$`) + `Sequelize` Dialect (`firebird-wasm/sequelize`), `<firebird-repl>` Branch/Sketch Inspector & Scenario 29.**
      Ship mergeable `HyperLogLog`, `Count-Min Sketch`, and `T-Digest` streaming sketches with SQL UDRs and `FB_SKETCHES$` persistence, add
      `createFirebirdSequelizeDialect` (`firebird-wasm/sequelize`), surface `<firebird-repl>` `repl.branches()` & `repl.sketches()` inspectors,
      add Simulator **Scenario 29** (`ingest-cowbranch-scram-sparsevec-hll`), and keep every non-test `.ts` file strictly `< 1,000` lines.

---

### M36 — Atomic Multi-Shape Transaction Barriers, Delta Lake (`_delta_log`) + DuckDB Analytical SQL (`PIVOT` / `QUALIFY`), `pg_partman` Declarative Table Partitioning, Bi-Temporal Agentic Memory Store & Apache Arrow Flight RPC + `MikroORM` Driver

- [x] **1. Electric Atomic Multi-Shape Transaction Barrier & FK-Ordered Coalescer (`createAtomicMultiShapeSync`, `FB_SHAPE_BARRIERS$`).**
      Eliminate cross-table foreign-key tearing across independent `/v1/shape` streams by staging multi-shape change batches by source `txid`
      in `FB_SHAPE_BARRIERS$`, topologically sorting `INSERT`/`UPDATE` (parent-before-child) and `DELETE` (child-before-parent) operations via
      `RDB$REF_CONSTRAINTS`, and committing multi-table updates inside a single atomic Firebird transaction.
- [x] **2. Delta Lake Open Lakehouse Format (`_delta_log`) & DuckDB-Style Analytical SQL Rewriter (`createDeltaLakeTable`, `rewriteAnalyticalSql`, `FB_DELTA_TABLES$` & CLI `export-delta`).**
      Implement the Delta Lake transaction log specification (`_delta_log/00000000000000000000.json` `protocol`/`metaData`/`commitInfo`/`add`/`remove`
      actions + `_last_checkpoint` `PAR1` checkpoints, optimistic conflict detection, `vacuum()`, and version/timestamp time-travel in
      `FB_DELTA_TABLES$` + `firebird-wasm export-delta`), paired with `rewriteAnalyticalSql()` compiling `QUALIFY`, `PIVOT`, `UNPIVOT`,
      `GROUP BY ALL`, and `SELECT * EXCLUDE (...)` into standard Firebird 5.0 SQL.
- [x] **3. `pg_partman`-Style Declarative Range / List / Hash Table Partitioning & Compile-Time Partition Pruning (`createPartitionManager`, `FB_PARTITIONS$`).**
      Provision child partition tables behind a unified `UNION ALL` SQL `VIEW` with PSQL `INSTEAD OF` routing triggers in `FB_PARTITIONS$`,
      compile-time `WHERE` partition pruning (`rewritePartitionedSelect`), `premakePartitions()`, `detachPartition()`, and instant retention
      drops (`dropExpiredPartitions()`).
- [x] **4. Bi-Temporal Agentic Memory Store, Decay Reranker & LangGraph / Vercel AI Checkpointer (`createAgentMemoryStore`, `FB_AGENT_MEMORY$`).**
      Add episodic & temporal entity-fact memory (`validFrom` / `invalidatedAt` fact supersession) persisted in `FB_AGENT_MEMORY$` and
      `FB_AGENT_CHECKPOINTS$`, scored by joint lexical/vector relevance + exponential recency decay + importance weighting, token-budgeted
      episode compaction, and LangGraph-style thread state checkpointing (`putCheckpoint`, `getCheckpoint`, `listCheckpoints`).
- [x] **5. Apache Arrow Flight HTTP/WS Columnar RPC (`createArrowFlightServer`) + `MikroORM` Driver (`firebird-wasm/mikro-orm`), `<firebird-repl>` Delta/Partition Inspector & Scenario 30.**
      Serve Arrow Flight `GetFlightInfo`, `DoGet` (streaming Arrow IPC V5 batches), `DoPut` (bulk Arrow ingestion), and `GetTables` over
      WinterCG HTTP/WebSocket, ship `createFirebirdMikroOrmDriver` (`firebird-wasm/mikro-orm`), surface `<firebird-repl>` `repl.deltaTables()`
      & `repl.partitions()` inspectors, add Simulator **Scenario 30** (`multishape-deltalake-partman-agentmem-flight`), and keep every non-test
      `.ts` file strictly `< 1,000` lines.

---

### M37 — PowerSync-Style Parameterized Sync Buckets & Merkle Anti-Entropy, `pg_roaringbitmap` + DuckDB `ASOF JOIN`, Dynamic Data Masking & Differential Privacy (`FB_PRIVACY_BUDGET$`), `HALFVEC` (`float16`) / Matryoshka + Filtered `DiskANN` (`Vamana`) & SQL/MED Foreign Data Wrappers (`FDW`) + `Knex.js` Dialect

- [x] **1. PowerSync-Style Parameterized Sync Buckets & Merkle Tree Anti-Entropy Reconciliation (`createSyncBucketEngine`, `FB_SYNC_BUCKETS$`).**
      Add parameterized per-tenant/per-project sync buckets (`defineSyncBucket`), `O(1)` root-checksum verification, and `O(k log N)` Merkle
      hash-tree key-range reconciliation (`buildBucketMerkleTree`, `diffMerkleTrees`) persisted in `FB_SYNC_BUCKETS$` so clients recovering
      from WAL compaction or partial cache eviction transfer only divergent rows instead of full snapshots.
- [x] **2. `pg_roaringbitmap` Compressed 32-bit Bitmaps & DuckDB-Style `ASOF JOIN` / `POSITIONAL JOIN` (`createRoaringBitmapStore`, `FB_ROARING_BITMAPS$`).**
      Ship hybrid 16-bit chunk Roaring Bitmaps (`ArrayContainer`, `BitmapContainer`, and RLE `RunContainer`) with `and`/`or`/`xor`/`andNot`,
      `jaccardSimilarity`, SQL UDRs (`RB_AND_CARDINALITY`, `RB_OR_CARDINALITY`, `RB_CONTAINS`), and `FB_ROARING_BITMAPS$` persistence, paired
      with `executeAsofJoin` & `executePositionalJoin` for time-series and aligned-frame joins.
- [x] **3. `postgresql_anonymizer` Dynamic Data Masking, Format-Preserving Tokenization & Differential Privacy (`createDataPrivacyEngine`, `FB_MASKING_POLICIES$`, `FB_PRIVACY_BUDGET$`).**
      Add role-aware query-time Dynamic Data Masking (`partial`, `email`, `redact`, deterministic format-preserving tokenization `fpeTokenize` /
      `fpeDetokenize`) in `FB_MASKING_POLICIES$` without mutating base rows, plus an $(\varepsilon, \delta)$-Differential Privacy aggregate
      engine (`dpCount`, `dpSum`, `dpAvg`, `dpHistogram`) guarded by a durable `FB_PRIVACY_BUDGET$` accountant.
- [x] **4. `pgvector` `HALFVEC` (`float16`), Matryoshka (`MRL`) Funnel Search & Filtered `DiskANN` (`Vamana`) Graph Index (`firebird-wasm/vector`, `FB_DISKANN_INDEX$`).**
      Add IEEE-754 16-bit `HALFVEC` codecs (`encodeHalfVec`, `decodeHalfVec`, `halfVecCosineDistance`), two-pass Matryoshka (`MRL`) prefix-slice
      funnel search (`createMatryoshkaIndex`), and a `Vamana` ($\alpha$-RNG robust-pruned) Filtered-DiskANN graph index (`createDiskAnnIndex`,
      `FB_DISKANN_INDEX$`) with label-aware edges for high-recall filtered ANN queries.
- [x] **5. SQL/MED Foreign Data Wrappers (`CREATE SERVER` / `CREATE FOREIGN TABLE`, `FB_FDW_TABLES$`) + `Knex.js` Dialect (`firebird-wasm/knex`), `<firebird-repl>` FDW/Masking Inspector & Scenario 31.**
      Add declarative Foreign Data Wrappers (`createForeignDataWrapper`, `FB_FDW_SERVERS$`, `FB_FDW_TABLES$`) over REST JSON, CSV/NDJSON,
      Parquet, Iceberg, and Delta Lake sources with `WHERE` predicate & projection pushdown, ship `createFirebirdKnexClient` (`firebird-wasm/knex`),
      surface `<firebird-repl>` `repl.foreignTables()` & `repl.maskingPolicies()` inspectors, add Simulator **Scenario 31**
      (`merklebucket-roaring-dpmask-diskann-fdw`), and keep every non-test `.ts` file strictly `< 1,000` lines.

---

### M38 — `Zero`-Style Query-Driven AST Sync & `HLC` Per-Column CRDTs, Zone-Map / Split-Block Bloom Pruning + SQL:2016 `MATCH_RECOGNIZE`, `DBOS`-Style Durable Workflows & `Zanzibar` ReBAC, `RaBitQ` (`BITVEC` `32x`) + `GraphRAG` Community Search & `pg_graphql` Engine + `Replicache` Adapter

- [x] **1. Rocicorp `Zero`-Style Query-Driven AST Sync & Hybrid Logical Clock (`HLC`) Per-Column `LWW` CRDTs (`createZeroQuerySync`, `createHlcColumnCrdt`, `FB_QUERY_SUBSCRIPTIONS$`, `FB_HLC_META$`).**
      Subscribe to dynamic parameterized AST/SQL queries on demand with reference-counted TTL eviction (`FB_QUERY_SUBSCRIPTIONS$`) so unmounted views
      garbage-collect unreferenced cached rows, paired with monotonic Hybrid Logical Clock (`<wallMs>:<counter>:<nodeId>`) per-column `LWW` state CRDTs
      (`FB_HLC_META$`) that merge concurrent offline edits to disjoint columns of the same row without false row-level conflicts.
- [x] **2. Columnar Zone Maps, Parquet Split-Block Bloom Filters & SQL:2016 `MATCH_RECOGNIZE` / `GROUPING SETS` (`createZoneMapIndex`, `executeMatchRecognize`, `rewriteGroupingSetsSql`, `FB_ZONEMAP_INDEX$`).**
      Add per-chunk min/max/null Zone Maps and 8-word Split-Block Bloom Filters (`FB_ZONEMAP_INDEX$`) for `O(1)` chunk skipping on range and equality
      predicates, paired with a SQL:2016 `MATCH_RECOGNIZE` Complex Event Processing (`PATTERN`, `DEFINE`, `MEASURES`) engine and `GROUPING SETS` /
      `CUBE` / `ROLLUP` SQL compiler.
- [x] **3. `DBOS`-Style Transactional Durable Workflows (`@step` Checkpointed Sagas) & Google `Zanzibar` / `OpenFGA` ReBAC Engine (`createDurableWorkflowEngine`, `createZanzibarEngine`, `FB_DBOS_WORKFLOWS$`, `FB_ZANZIBAR_TUPLES$`).**
      Execute crash-resilient multi-step workflows and compensating sagas transactionally checkpointed in `FB_DBOS_WORKFLOWS$` & `FB_DBOS_STEPS$`,
      alongside a `Zanzibar` relationship tuple store (`user`, `relation`, `object`, userset rewrites, transitive `check()`, `expand()`, and
      `listAllowedObjects()`) persisted in `FB_ZANZIBAR_TUPLES$`.
- [x] **4. `pgvector` Binary Quantization (`BITVEC`) + SIGMOD `RaBitQ` (`32x` Compression) & `GraphRAG` Community Summarization (`firebird-wasm/vector`, `FB_RABITQ_INDEX$`, `FB_GRAPH_COMMUNITIES$`).**
      Add `BITVEC` codecs (`encodeBitVec`, `decodeBitVec`, Hamming & Jaccard Popcount distance), `RaBitQ` randomized binary quantization with corrective
      norm/angle factors (`createRaBitQIndex`, `FB_RABITQ_INDEX$`) and two-stage rescoring, plus modularity-based Louvain community clustering &
      hierarchical global/local `GraphRAG` search (`createGraphRagEngine`, `FB_GRAPH_COMMUNITIES$`).
- [x] **5. `pg_graphql` Automatic GraphQL CRUD, Relay Connections & `@live` Subscriptions (`createGraphqlEngine`) + `Replicache` Sync Adapter (`firebird-wasm/replicache`), `<firebird-repl>` Workflow/Zanzibar Inspector & Scenario 32.**
      Introspect Firebird tables and foreign keys to serve zero-config GraphQL queries, mutations, Relay cursor connections, batched relation joins, and
      `@live` reactive subscriptions (`FB_GRAPHQL_META$`), ship `createFirebirdReplicacheAdapter` (`firebird-wasm/replicache`), surface `<firebird-repl>`
      `repl.workflows()` & `repl.zanzibarTuples()` inspectors, add Simulator **Scenario 32** (`zerosync-zonemap-dbos-rabitq-graphql`), and keep every
      non-test `.ts` file strictly `< 1,000` lines.

---

### M39 — Release Hardening, Engine-Gated Test Harness, API Stability Tiers, Size/Perf Regression Gates & 1.0 Readiness

- [x] **1. Shared engine-availability test harness (`src/__tests__/helpers/engine.ts`, `engine-harness-guard.test.ts`).**
      Replace hand-copied WASM file checks across `m18`–`m38` and WASM integration suites with `itWithEngine` / `describeWithEngine` and
      `assertEngineRequirement()`. Suites skip cleanly when no engine is built (`CI` → *Build & Unit Tests*) and fail immediately when
      `FB_REQUIRE_ENGINE=1` is set (`Build WASM` & `Build Firebird 5.0 LTS WASM`), enforced automatically by `engine-harness-guard.test.ts`.
- [x] **2. Firebird 5.0 LTS WASM parity & required release gate (`build-wasm-v5`).**
      Verify ODS 13 vs ODS 14 header replica-mode parity across Firebird 5.0 LTS (`v5.0-release`) and Firebird 6.0 (`master`) with
      `FB_REQUIRE_ENGINE=1`, and require `build-wasm-v5` in `needs:` for both `publish-release-assets` and `publish-npm` so no release
      can publish when Firebird 5.0 LTS regresses.
- [x] **3. Release pipeline hardening, Node 24 actions & post-publish `verify-npm` smoke test.**
      Normalize `package.json` `bin` (`dist/cli.js`), add a `dist_tag` `workflow_dispatch` override for `next` release candidates, upgrade
      all GitHub Actions workflows to Node 24 majors (`checkout@v7`, `setup-node@v7`, `cache@v5`, `upload-artifact@v7`, `download-artifact@v8`,
      `upload-pages-artifact@v5`, `deploy-pages@v5`), and add `verify-npm` to install each freshly published npm version in an empty directory
      and verify `npm audit signatures`, CLI `--version`, CJS `require`, ESM `import`, and a live WASM `SELECT` query.
- [x] **4. 29-Subpath API stability tiers & `.d.ts` breaking-change gate (`scripts/check-api-surface.mjs`, `docs/api-stability.md`).**
      Classify all 29 export subpaths into **Stable** (14), **Beta** (11), and **Experimental** (4) in `README.md` and `docs/api-stability.md`
      with a formal 1-minor-release deprecation policy, and lock all Stable TypeScript `.d.ts` signatures in `api-surface.snapshot.json` via
      `npm run check:api` in CI and `prepublishOnly`.
- [x] **5. Package-size, CPU-calibrated benchmark & runnable-example CI gates, static HTML TypeScript API Reference & leftovers.**
      Add published tarball/unpacked ceilings to `scripts/size-budget.mjs`, commit `docs/benchmarks.baseline.json` with CPU-calibrated `> 15%`
      regression detection (`scripts/run-benchmarks.mjs --check`), run `examples/local-first-sync`, `examples/hybrid-rag-lakehouse`, and
      `examples/pgwire-graphql-server` in `Build WASM`, publish a static HTML TypeScript API Reference (`npm run docs:api` → `/api/` on GitHub
      Pages), merge PR #63 (PSQL module splitting without `SET TERM`), resolve the §1 `eventPost` note, and keep every non-test `.ts` file `< 1,000` lines.

---

### M40 — Optional WASM Engine Packages (`firebird-wasm-engine-st` & `firebird-wasm-engine-mt`) & 79%-Smaller Slim Core

- [x] **1. Split single-threaded and multi-threaded WASM engines into dedicated workspace packages (`packages/firebird-wasm-engine-st`, `packages/firebird-wasm-engine-mt`).**
      Package `firebird-embedded-st.{js,wasm}` in `firebird-wasm-engine-st` and `firebird-embedded.{js,wasm}` in `firebird-wasm-engine-mt` with typed
      metadata (`variant`, `threads`, `gluePath`, `wasmPath`, `loadFactory()`), `prepublishOnly` integrity checks, and automatic `scripts/stage-engines.mjs`
      version/binary synchronization during `npm run build`.
- [x] **2. Slim `firebird-wasm` core tarball (`!dist/wasm/**`, `8.70 MB` → `~1.85 MB` packed) with zero-config `optionalDependencies`.**
      Exclude `dist/wasm/**` from `firebird-wasm`'s published `"files"`, declare `firebird-wasm-engine-st` in `optionalDependencies` so `npm install firebird-wasm`
      continues to work out of the box while saving `~3.47 MB` compressed (`~10 MB` unpacked) on every default install, support zero-WASM slim installs via
      `npm install firebird-wasm --omit=optional`, and expose `firebird-wasm-engine-mt` as an optional peer dependency for COOP/COEP pthreads consumers.
- [x] **3. Dual-mode CJS + ESM engine resolution & split-package CDN URLs (`wasmEnginePackage()`, `cdnArtifacts()`).**
      Update `wasm-loader.ts` and `scripts/build-esm.mjs` to resolve `firebird-wasm-engine-st` / `firebird-wasm-engine-mt` first (with seamless fallback to
      local `dist/wasm/` in monorepo development and bundler-safe `@vite-ignore` / `webpackIgnore` hints), export `wasmEnginePackage()`, and point
      `cdnArtifacts()` at `cdn.jsdelivr.net/npm/firebird-wasm-engine-{st,mt}@<version>/wasm/` and `unpkg.com`.
- [x] **4. Multi-package OIDC release pipeline, `2.50 MB` core tarball budget & bundler example updates.**
      Tighten `scripts/size-budget.mjs` to enforce `<= 2.50 MB` packed / `<= 12.00 MB` unpacked on `firebird-wasm` (`79%` reduction from `8.70 MB`),
      enforce version-lock & `!dist/wasm/**` invariants in `scripts/check-publish.mjs`, update `examples/{vite,webpack,electric}/copy-engine.mjs` to
      resolve split engine packages, and update `.github/workflows/build-wasm.yml` (`publish-npm` & `verify-npm`) to publish and smoke-test both
      standard and `--omit=optional` installs.
- [x] **5. End-to-end split-package integration tests (`m40-features.test.ts`) & documentation (`README.md`, `docs/builds.md`, `docs/releasing.md`).**
      Verify CJS & ESM loading from `firebird-wasm-engine-st` and `firebird-wasm-engine-mt`, `wasmEnginePackage()`, `cdnArtifacts()`, `< 2.50 MB` slim core
      footprint, `check-publish.mjs` multi-package validation, and keep every non-test `.ts` file strictly `< 1,000` lines.

---

### M41 — Post-`1.0.3` Hygiene & Fast Template `.fdb` Database Cloning (`3x–7x` Faster Database Creation)

- [x] **1. Post-`1.0.3` release/docs alignment & npm dist-tag safeguard (`CHANGELOG.md`, `docs/releasing.md`, `demo/public/replication.js`, `scripts/cleanup-npm-tags.mjs`).**
      Update `CHANGELOG.md` from `0.x` wording to `1.x` stability locking, update `demo/public/replication.js`'s standalone fallback trigger DDL to use
      `TIMESTAMP '1970-01-01 00:00:00 UTC'` matching `1.0.3`, document `next` dist-tag & `1.0.0`/`1.0.0-rc.1` deprecation workflow in `docs/releasing.md`,
      and add `scripts/cleanup-npm-tags.mjs` to audit/apply stale `next` dist-tag & deprecation cleanups across all three published packages.
- [x] **2. Lazy ODS template `.fdb` caching & fast-clone database bootstrap (`src/browser/template-cache.ts`, `DirectTransport`, `FirebirdBrowser`).**
      Cache a pristine detached post-`_fb_create_database` `.fdb` byte image on first creation in a WASM module/Worker, refresh each cloned database's
      16-byte `Ods::header_page` `DB_GUID` (compatible with both ODS 13 / Firebird 5.0 LTS and ODS 14 / Firebird 6.0) so every cloned instance receives a
      unique `RDB$GET_CONTEXT('SYSTEM', 'DB_GUID')` for native `"FBCHANGELOG\0"` replication, and support `templateCache?: boolean` opt-out (`default: true`).
- [x] **3. End-to-end template-cloning & GUID-uniqueness tests (`m41-features.test.ts`).**
      Verify byte-level catalog & data isolation across cloned `memory://` and `DirectTransport` databases, unique `DB_GUID` generation across clones,
      ODS 13 & ODS 14 GUID patching helpers, cache hit/miss telemetry, `templateCache: false` opt-out, zero stub-ABI call-log regressions, and `< 1,000`
      lines per non-test `.ts` file.

---

### M42 — Preemptive Statement Timeouts & Out-of-Band `SharedArrayBuffer` Query Cancellation

- [x] **1. Out-of-band `SharedArrayBuffer` (`Atomics`) cancellation channel (`src/browser/cancel-channel.ts`, `WorkerTransport`, `serveEngine`).**
      Allocate a 16-byte lock-free `SharedCancelChannel` (`Int32Array(4)`) bound automatically on `WorkerTransport.init()` so `cancelOperation()`,
      `AbortSignal`, and `{ timeoutMs }` publish cancellation sequence numbers immediately in shared memory and abort multi-step `pipeline()` / cursor
      operations without waiting behind queued `postMessage` frames.
- [x] **2. Preemptive Worker termination, zero-loss state respawn & `/multithreaded/` showcase (`WorkerTransport`, `FirebirdBrowser`, `m42-features.test.ts`).**
      Accept a `() => Worker` factory directly in `WorkerTransport` so wedged synchronous C++ WASM queries are preemptively terminated in `< 1 ms` upon
      `timeoutMs` / `AbortController.abort()`, checkpointing `idb://`, `opfs://` (with `SyncAccessHandle` lock-release backoff), and `memory://` state before
      cancellable calls so follow-up queries reconnect immediately with zero lost rows, verified by `m42-features.test.ts` and the live `/multithreaded/` demo.

---

### M43 — Zero-Copy Bundler Plugin (`firebird-wasm/vite`) & Automatic Worker/WASM Asset Serving

- [x] **1. First-class Vite plugin (`firebird-wasm/vite`, `src/vite/index.ts`).**
      Serve `firebird-wasm-engine-st` and `firebird-wasm-engine-mt` `.wasm`/glue assets automatically in `vite dev` & `vite preview`, emit assets in
      `vite build`, provide the 1-line `virtual:firebird-wasm/worker` Worker entry module, auto-exclude `firebird-wasm*` from `optimizeDeps`, and optionally
      inject COOP/COEP headers (`crossOriginIsolation: true | 'credentialless'`) — eliminating custom `copy-engine.mjs` scripts.
- [x] **2. Migrate `examples/vite`, add `m43-features.test.ts` & verify Playwright bundler E2E.**
      Delete `examples/vite/copy-engine.mjs` and `examples/vite/src/engine-prelude.js`, build `examples/vite` purely through `firebirdWasm()`, and verify
      isolated (`-pthread`) and non-isolated (single-threaded) execution in Chromium Playwright.

---

### M44 — Interactive SQL Console QoL & Live Dual-WASM Engine Mode on `replication.html`

- [ ] **1. Optional "Live Dual Firebird WASM Engines" execution mode on `replication.html`.**
      Allow toggling between the instant simulator and two real `FirebirdBrowser` (`memory://primary`, `memory://replica`) Web Workers executing real
      `FB_REPL_TRG$` PSQL triggers and `"FBCHANGELOG\0"` binary segments in the browser.
- [ ] **2. SQL Console schema browser, `.fdb` / Parquet import-export & URL query permalinks.**
      Add a live `introspect()` schema tree sidebar, drag-and-drop `.fdb` open + 1-click `.fdb` / Apache Parquet download, and shareable `#sql=` URL links.

---

### M45 — `1.x` Beta-to-Stable Subpath Promotion & Core Tarball Footprint Optimization

- [ ] **1. Promote battle-tested Beta subpaths (`./parquet`, `./pgwire`, `./electric`, `./tanstack-db`) to `Stable`.**
      Lock their `.d.ts` public contracts in `api-surface.snapshot.json` under `npm run check:api`.
- [ ] **2. Shared internal chunking & tree-shaking audit.**
      Reduce duplicate code emission between CJS (`dist/`) and ESM (`dist/esm/`) outputs to shrink the core `firebird-wasm` tarball well below `1.5 MB` packed.

---

## 5. Test coverage added alongside this review

`src/browser/` was excluded from Jest and had no browser tests.  It now has 73
Playwright tests running in real Chromium against real IndexedDB
(`npm run test:browser -w e2e`), plus 16 driving the published demo site and 6
against a real Firebird server.

> Counts as of b6accb4: **73** browser (`playwright.wasm.config.ts`), **16**
> demo (`playwright.demo.config.ts`), **6** server-backed
> (`playwright.config.ts`), and **40** Jest across four suites. The narrative
> below describes the first pass, when there were 30; the coverage has grown
> with each feature rather than being rewritten each time.

They do not need the WASM artifact: `e2e/fixtures/stub-engine.js` supplies the
C ABI with a real byte heap and a real in-memory filesystem, so the code under
test is the actual bundled library — only the SQL engine is stubbed.  Covered:

- **`IndexedDBVFS`** — page round-trip, zero-fill of unwritten pages, page-size
  validation, sparse `pageCount` metadata, ordered export, import-replaces-all,
  `clear()`, `destroy()`, prefix isolation, use-before-`open()`, double-`open()`,
  and **durability across a real page reload**.
- **`FirebirdBrowser`** — lazy module load, single initialisation under
  concurrent first calls, UTF-8 pointer marshalling, heap-pointer release on
  both success and error paths (leak and double-free counters), result decoding
  to upper-cased column keys, NULL-result handling, commit/rollback/commit-
  failure/start-failure paths, `close()` idempotence and
  use-after-close, `persist()` landing a byte-identical image in IndexedDB, and
  **create-then-attach across a reload** (session 2 restores the file from
  IndexedDB rather than creating a new database).
- **The fixes from this pass** — parameters refused rather than dropped (and
  not reaching the engine), statements bound to the transaction handle they
  were issued under, engine error text reaching the thrown `Error`, and a
  failed `fb_init` reported with its reason.

The suite was mutation-checked: reverting the column upper-casing and dropping
the `_fb_free_result` call each make it fail.

What it deliberately does **not** cover: whether Firebird itself produces
correct answers.  That needs a linked WASM build (M1's remaining item), after
which `e2e/tests/wasm.spec.ts` and
`packages/firebird-wasm/src/__tests__/wasm-integration.test.ts` stop skipping —
both now assert real rows rather than shapes a stub could satisfy.

---

## 6. ICU collation data — merged (`FB_WASM_ICU_COLLATION=ON`)

`main` ships with `UNICODE`, `UNICODE_CI` and `UNICODE_CI_AI` listed in
`RDB$COLLATIONS` and failing on use, so there is no case-insensitive
comparison, no accent-insensitive search, and `ORDER BY` on UTF8 text sorts by
code point. The branch fixes that. It is recorded here because the two causes
are the sort of thing that costs a day to rediscover.

### Cause 1 — Emscripten's ICU port ships no data

`-sUSE_ICU=1` links `libicu_stubdata`: ICU's code with none of its data, so
`ucol_open()` returns `U_FILE_ACCESS_ERROR`. Stub data exists precisely so an
application can supply its own, so no ICU build is needed —
`tools/build-icu-data.sh` trims ICU 68.2's own `icudt68l.dat` with `icupkg`
(already in the port's download cache), and `fb_wasm_icu_data.cpp` hands it to
`udata_setCommonData()` from `fb_init()`.

### Cause 2 — a cast function pointer that traps only on WebAssembly

With data in place the first collation aborted with `null function or function
signature mismatch`. `emsymbolizer` on a debug build put it at
`unicode_util.cpp:1706`, beside `ucolGetContractionsAndExpansions`. Patch 0002
had already named the reason in a comment: *ICU returns `void` there; the
struct field declares `int32_t`.*

A function's type in WebAssembly includes its return type and indirect calls
are type-checked, so calling a `void` function through an `int32_t`-returning
pointer aborts. Native builds survive the same cast because the caller ignores
a return register nobody reads. A forwarding wrapper of the declared shape
fixes it.

### Result

```
CREATE with COLLATE UNICODE_CI      -> ok
case-insensitive match              -> [{"NAME":"Ähnlich"}]   ('ähnlich' matched)
accent-insensitive (UNICODE_CI_AI)  -> [{"V":"café"}]         ('CAFE' matched)
locale-aware ORDER BY               -> Apfel < Ärzte < Zebra
```

| Package | raw | gzipped |
|---|---|---|
| `coll/root.res` + `coll/ucadata.icu` | 800 KB | 270 KB |
| Whole collation tree, 170 locales | 3.3 MB | ~1.1 MB |

Merged on `main`: `FB_WASM_ICU_COLLATION=ON` defaults on, `wasm/build.sh` builds the root collation package (`coll/ucadata.icu`, `coll/root.res`, `coll/en*.res`, `coll/res_index.res`) via `wasm/tools/build-icu-data.sh`, `fb_wasm_icu_data.cpp` enforces `U_ICU_VERSION_MAJOR_NUM == 68` at compile time, and `wasm-single-thread.test.ts` tests `UNICODE`, `UNICODE_CI` and `UNICODE_CI_AI`.





