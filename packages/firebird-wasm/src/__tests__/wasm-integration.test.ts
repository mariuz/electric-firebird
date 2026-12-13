/**
 * wasm-integration.test.ts – Node.js (console) smoke tests for the compiled
 * Firebird WASM artifact.
 *
 * These tests are skipped automatically when the WASM binary has not been
 * built yet.  Run `npm run build:wasm` first to enable them.
 *
 * What is exercised:
 *   - The Emscripten module factory loads without throwing.
 *   - Every exported `_fb_*` C API function is present and callable.
 *   - A real round-trip: create a database, execute DDL/DML, read rows back,
 *     roll a transaction back, and surface engine error text.
 *   - `allocString` correctly allocates a UTF-8 string on the WASM heap.
 */

import { assertEngineRequirement, hasWasmEngine } from './helpers/engine';
import { loadFirebirdWasm, allocString, lastError } from '../wasm-loader';
import type { FirebirdWasmModule } from '../wasm-loader';
import { encodeParams, encodeParamRows } from '../browser/params';
import type { QueryParams } from '../types';
import { FirebirdBrowser } from '../browser/firebird-browser';
import { DirectTransport } from '../browser/engine-transport';
import type { EngineTransport } from '../browser/engine-transport';
import { createKysely } from '../kysely';
import { drizzle, firebirdTable, integer, varchar, eq, asc } from '../drizzle';
import {
  enableEnginePublication,
  disableEnginePublication,
  getEnginePublicationStatus,
  configureWasmReplicationConf,
  readWasmChangelogSegments,
  decodeFbChangelogOperations,
  fbChangelogToLogicalEntries,
  setWasmDatabaseReplicaMode,
  createWasmChangelogPoller,
} from '../replication';

// The WASM artifacts live at dist/wasm/ after `npm run build:wasm` +
// `npm run build`.  The suite runs once per build: with threads
// (firebird-embedded) and without (firebird-embedded-st), skipping a build
// that is absent.  Each is a module of its own, with its own filesystem.
const VARIANTS = (
  [
    { name: 'with threads', threads: true, variant: 'mt' as const },
    { name: 'without threads', threads: false, variant: 'st' as const },
  ] as const
).map((v) => ({
  ...v,
  present: v.variant === 'st' ? assertEngineRequirement('st') : hasWasmEngine('mt'),
}));

for (const variant of VARIANTS) {
(variant.present ? describe : describe.skip)(
  `Firebird WASM module – console (Node.js) integration, ${variant.name}`,
  () => {
    let mod: FirebirdWasmModule;

    beforeAll(async () => {
      mod = await loadFirebirdWasm({ threads: variant.threads });
    });

    // ── Module surface ──────────────────────────────────────────────────

    it('loads the WASM module without throwing', () => {
      expect(mod).toBeDefined();
    });

    it('exports all required C API functions', () => {
      const exports: Array<keyof FirebirdWasmModule> = [
        '_fb_init',
        '_fb_last_error',
        '_fb_create_database',
        '_fb_attach_database',
        '_fb_detach_database',
        '_fb_execute',
        '_fb_query',
        '_fb_execute_params',
        '_fb_query_params',
        '_fb_execute_batch',
        '_fb_free_result',
        '_fb_start_transaction',
        '_fb_commit',
        '_fb_rollback',
      ];
      for (const fn of exports) {
        expect(typeof mod[fn]).toBe('function');
      }
    });

    it('exports Emscripten memory helpers', () => {
      expect(typeof mod._malloc).toBe('function');
      expect(typeof mod._free).toBe('function');
      expect(typeof mod.UTF8ToString).toBe('function');
      expect(typeof mod.stringToUTF8).toBe('function');
      expect(typeof mod.lengthBytesUTF8).toBe('function');
    });

    it('exposes the Emscripten FS object', () => {
      expect(mod.FS).toBeDefined();
      expect(typeof mod.FS.mkdir).toBe('function');
      expect(typeof mod.FS.writeFile).toBe('function');
      expect(typeof mod.FS.readFile).toBe('function');
      expect(typeof mod.FS.analyzePath).toBe('function');
    });

    // ── allocString helper ──────────────────────────────────────────────

    it('allocString allocates a UTF-8 string on the WASM heap', () => {
      const str = '/data/test.fdb';
      const ptr = allocString(mod, str);
      expect(ptr).toBeGreaterThan(0);
      expect(mod.UTF8ToString(ptr)).toBe(str);
      mod._free(ptr);
    });

    it('allocString handles an empty string', () => {
      const ptr = allocString(mod, '');
      expect(ptr).toBeGreaterThan(0);
      expect(mod.UTF8ToString(ptr)).toBe('');
      mod._free(ptr);
    });

    it('allocString handles unicode strings', () => {
      const str = 'tëst/pàth.fdb';
      const ptr = allocString(mod, str);
      expect(ptr).toBeGreaterThan(0);
      expect(mod.UTF8ToString(ptr)).toBe(str);
      mod._free(ptr);
    });

    // ── Real engine round-trip ──────────────────────────────────────────
    //
    // These assertions describe the *real* C API contract, not the stub one
    // the file previously encoded (handle 0 is no longer "success", it is an
    // invalid handle).  They only run once a working artifact exists.

    /** Read the engine's message for the most recent failure. */
    const errorText = (): string => lastError(mod);

    it('_fb_init() succeeds', () => {
      const rc = mod._fb_init();
      expect(`${rc} ${errorText()}`).toBe('0 ');
    });

    it('_fb_init() is idempotent', () => {
      expect(mod._fb_init()).toBe(0);
      expect(mod._fb_init()).toBe(0);
    });

    it('rejects an unknown database handle instead of silently succeeding', () => {
      const sqlPtr = allocString(mod, 'CREATE TABLE t (id INTEGER)');
      try {
        expect(mod._fb_execute(0, 0, sqlPtr)).not.toBe(0);
        expect(errorText()).toContain('unknown database handle');
      } finally {
        mod._free(sqlPtr);
      }
    });

    it('creates a database, round-trips a row, and detaches', () => {
      mod._fb_init();
      if (!mod.FS.analyzePath('/data').exists) {
        mod.FS.mkdir('/data');
      }

      const dbPath = '/data/integration.fdb';
      if (mod.FS.analyzePath(dbPath).exists) {
        mod.FS.unlink(dbPath);
      }

      const pathPtr = allocString(mod, dbPath);
      let db = 0;
      try {
        db = mod._fb_create_database(pathPtr);
        // Report the engine's own message when this fails, rather than a bare
        // "expected 0 to be greater than 0".
        expect({ handle: db > 0, error: errorText() })
          .toEqual({ handle: true, error: '' });
      } finally {
        mod._free(pathPtr);
      }

      const exec = (sql: string): void => {
        const ptr = allocString(mod, sql);
        try {
          const rc = mod._fb_execute(db, 0, ptr);
          expect(`${sql} -> ${rc} ${errorText()}`).toBe(`${sql} -> 0 `);
        } finally {
          mod._free(ptr);
        }
      };

      exec('CREATE TABLE items (id INTEGER, name VARCHAR(32))');
      exec("INSERT INTO items VALUES (1, 'alpha')");

      const sqlPtr = allocString(mod, 'SELECT id, name FROM items ORDER BY id');
      try {
        const resultPtr = mod._fb_query(db, 0, sqlPtr, 0);
        expect({ pointer: resultPtr > 0, error: errorText() })
          .toEqual({ pointer: true, error: '' });

        const json = mod.UTF8ToString(resultPtr);
        mod._fb_free_result(resultPtr);

        const parsed = JSON.parse(json) as {
          columns: Array<{ name: string; type: number; nullable: boolean }>;
          rows: unknown[][];
        };

        // This test reads the C ABI's own JSON, so it asserts the wire shape
        // directly: the engine describes each column rather than just naming
        // it.  ID is a plain INTEGER, NAME a VARCHAR — 496 and 448 are
        // Firebird's SQL_LONG and SQL_VARYING.
        expect(parsed.columns).toEqual([
          { name: 'ID', type: 496, subType: 0, scale: 0, length: 4, nullable: true },
          { name: 'NAME', type: 448, subType: 0, scale: 0, length: 128, nullable: true },
        ]);
        expect(parsed.rows).toEqual([[1, 'alpha']]);
      } finally {
        mod._free(sqlPtr);
      }

      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('rolls a transaction back', () => {
      mod._fb_init();

      const dbPath = '/data/rollback.fdb';
      if (mod.FS.analyzePath(dbPath).exists) {
        mod.FS.unlink(dbPath);
      }

      const pathPtr = allocString(mod, dbPath);
      const db = mod._fb_create_database(pathPtr);
      mod._free(pathPtr);
      expect(db).toBeGreaterThan(0);

      const exec = (sql: string, tx: number): number => {
        const ptr = allocString(mod, sql);
        try {
          return mod._fb_execute(db, tx, ptr);
        } finally {
          mod._free(ptr);
        }
      };

      expect(exec('CREATE TABLE t (id INTEGER)', 0)).toBe(0);

      const tx = mod._fb_start_transaction(db);
      expect(tx).toBeGreaterThan(0);
      expect(exec('INSERT INTO t VALUES (1)', tx)).toBe(0);
      expect(mod._fb_rollback(tx)).toBe(0);

      // The insert ran inside the transaction, so the rollback must undo it.
      const sqlPtr = allocString(mod, 'SELECT COUNT(*) AS CNT FROM t');
      try {
        const resultPtr = mod._fb_query(db, 0, sqlPtr, 0);
        const parsed = JSON.parse(mod.UTF8ToString(resultPtr)) as {
          rows: unknown[][];
        };
        mod._fb_free_result(resultPtr);
        expect(parsed.rows).toEqual([[0]]);
      } finally {
        mod._free(sqlPtr);
      }

      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('applies the isolation level rather than accepting and ignoring it', () => {
      mod._fb_init();

      const dbPath = '/data/isolation.fdb';
      if (mod.FS.analyzePath(dbPath).exists) mod.FS.unlink(dbPath);

      const pathPtr = allocString(mod, dbPath);
      const db = mod._fb_create_database(pathPtr);
      mod._free(pathPtr);
      expect(db).toBeGreaterThan(0);

      const exec = (sql: string, tx: number): number => {
        const ptr = allocString(mod, sql);
        try {
          return mod._fb_execute(db, tx, ptr);
        } finally {
          mod._free(ptr);
        }
      };

      const countIn = (tx: number): number => {
        const ptr = allocString(mod, 'SELECT COUNT(*) AS CNT FROM t');
        try {
          const resultPtr = mod._fb_query(db, tx, ptr, 0);
          expect(resultPtr).toBeGreaterThan(0);
          const parsed = JSON.parse(mod.UTF8ToString(resultPtr)) as {
            rows: number[][];
          };
          mod._fb_free_result(resultPtr);
          return parsed.rows[0]![0]!;
        } finally {
          mod._free(ptr);
        }
      };

      expect(exec('CREATE TABLE t (id INTEGER)', 0)).toBe(0);
      expect(exec('INSERT INTO t VALUES (1)', 0)).toBe(0);

      // Asserting that the argument arrives would not be worth much; what
      // matters is that it changes what the transaction can see.  So the same
      // concurrent commit is run against two isolation levels, which must
      // disagree about it.

      // 1 = READ_COMMITTED: sees work committed after it started.
      const readCommitted = mod._fb_start_transaction_ex(db, 1, 0);
      expect(readCommitted).toBeGreaterThan(0);
      const rcBefore = countIn(readCommitted);
      expect(exec('INSERT INTO t VALUES (2)', 0)).toBe(0);
      expect(countIn(readCommitted)).toBe(rcBefore + 1);
      expect(mod._fb_commit(readCommitted)).toBe(0);

      // 2 = SNAPSHOT: does not.
      const snapshot = mod._fb_start_transaction_ex(db, 2, 0);
      expect(snapshot).toBeGreaterThan(0);
      const snapBefore = countIn(snapshot);
      expect(exec('INSERT INTO t VALUES (3)', 0)).toBe(0);
      expect(countIn(snapshot)).toBe(snapBefore);
      expect(mod._fb_commit(snapshot)).toBe(0);

      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('enforces a read-only transaction, and rejects an unknown level', () => {
      mod._fb_init();

      const dbPath = '/data/readonly.fdb';
      if (mod.FS.analyzePath(dbPath).exists) mod.FS.unlink(dbPath);

      const pathPtr = allocString(mod, dbPath);
      const db = mod._fb_create_database(pathPtr);
      mod._free(pathPtr);
      expect(db).toBeGreaterThan(0);

      const exec = (sql: string, tx: number): number => {
        const ptr = allocString(mod, sql);
        try {
          return mod._fb_execute(db, tx, ptr);
        } finally {
          mod._free(ptr);
        }
      };

      expect(exec('CREATE TABLE t (id INTEGER)', 0)).toBe(0);

      // read_only is enforced by the engine, not advisory.
      const readOnly = mod._fb_start_transaction_ex(db, 0, 1);
      expect(readOnly).toBeGreaterThan(0);
      expect(exec('INSERT INTO t VALUES (1)', readOnly)).not.toBe(0);
      expect(errorText()).toMatch(/read-only/i);
      expect(mod._fb_rollback(readOnly)).toBe(0);

      // An out-of-range code must fail loudly instead of falling back to the
      // default, which would be the original bug wearing a different hat.
      expect(mod._fb_start_transaction_ex(db, 99, 0)).toBe(0);
      expect(errorText()).toContain('unknown isolation level');

      expect(mod._fb_detach_database(db)).toBe(0);
    });

    // ── Typed parameter binding and batches ─────────────────────────────

    /** Create a fresh database for one test and return its handle. */
    const freshDatabase = (name: string): number => {
      mod._fb_init();
      if (!mod.FS.analyzePath('/data').exists) mod.FS.mkdir('/data');
      const dbPath = `/data/${name}.fdb`;
      if (mod.FS.analyzePath(dbPath).exists) mod.FS.unlink(dbPath);
      const pathPtr = allocString(mod, dbPath);
      try {
        const db = mod._fb_create_database(pathPtr);
        expect({ handle: db > 0, error: errorText() }).toEqual({ handle: true, error: '' });
        return db;
      } finally {
        mod._free(pathPtr);
      }
    };

    /** A second attachment to a database freshDatabase made. */
    const attachDatabase = (name: string): number => {
      const pathPtr = allocString(mod, `/data/${name}.fdb`);
      try {
        const db = mod._fb_attach_database(pathPtr);
        expect({ handle: db > 0, error: errorText() }).toEqual({ handle: true, error: '' });
        return db;
      } finally {
        mod._free(pathPtr);
      }
    };

    /** Copy a packed buffer onto the heap and hand it to one ABI call. */
    const withHeapBytes = <T>(bytes: Uint8Array, fn: (ptr: number, len: number) => T): T => {
      const ptr = mod._malloc(bytes.length);
      try {
        mod.HEAPU8.set(bytes, ptr);
        return fn(ptr, bytes.length);
      } finally {
        mod._free(ptr);
      }
    };

    const execParams = (db: number, tx: number, sql: string, params: QueryParams): number => {
      const sqlPtr = allocString(mod, sql);
      try {
        return withHeapBytes(encodeParams(params), (ptr, len) =>
          mod._fb_execute_params(db, tx, sqlPtr, ptr, len));
      } finally {
        mod._free(sqlPtr);
      }
    };

    const execBatch = (db: number, tx: number, sql: string, rows: QueryParams[]): number => {
      const sqlPtr = allocString(mod, sql);
      try {
        return withHeapBytes(encodeParamRows(rows), (ptr, len) =>
          mod._fb_execute_batch(db, tx, sqlPtr, ptr, len));
      } finally {
        mod._free(sqlPtr);
      }
    };

    const queryRows = (db: number, sql: string): unknown[][] => {
      const sqlPtr = allocString(mod, sql);
      try {
        const resultPtr = mod._fb_query(db, 0, sqlPtr, 0);
        expect({ pointer: resultPtr > 0, error: errorText() })
          .toEqual({ pointer: true, error: '' });
        const parsed = JSON.parse(mod.UTF8ToString(resultPtr)) as { rows: unknown[][] };
        mod._fb_free_result(resultPtr);
        return parsed.rows;
      } finally {
        mod._free(sqlPtr);
      }
    };

    it('collects garbage cooperatively, on create and on attach', () => {
      // The engine's default in Super ("combined") has the statement and a
      // collector thread fight over the same pages; the bridge opens every
      // database with "cooperative", which starts no collector thread.
      const db = freshDatabase('gc-policy');
      const policy = (handle: number) => queryRows(handle,
        "SELECT TRIM(RDB$CONFIG_VALUE), TRIM(RDB$CONFIG_SOURCE) FROM RDB$CONFIG WHERE RDB$CONFIG_NAME = 'GCPolicy'");
      expect(policy(db)).toEqual([['cooperative', '<DPB>']]);
      expect(mod._fb_detach_database(db)).toBe(0);

      const pathPtr = allocString(mod, '/data/gc-policy.fdb');
      try {
        const again = mod._fb_attach_database(pathPtr);
        expect({ handle: again > 0, error: errorText() }).toEqual({ handle: true, error: '' });
        expect(policy(again)).toEqual([['cooperative', '<DPB>']]);
        expect(mod._fb_detach_database(again)).toBe(0);
      } finally {
        mod._free(pathPtr);
      }
    });

    it('binds a double from its binary form, bit for bit', () => {
      const db = freshDatabase('typed-double');
      expect(execParams(db, 0, 'CREATE TABLE d (id INTEGER, v DOUBLE PRECISION)', [])).toBe(0);

      // Firebird's text-to-double conversion is off by one ulp for roughly one
      // value in six, which is what the binary form exists to bypass.  A few
      // hundred deterministic doubles across the exponent range would catch
      // the text path with certainty; the binary path must return every one
      // of them unchanged.  The shortest round-trip text on the way out is
      // exact for a double.
      const values: number[] = [];
      let seed = 0x2545f491;
      for (let i = 0; i < 300; i++) {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        const mantissa = seed / 0x100000000 + 1; // [1, 2)
        const exponent = (i % 60) - 30;
        values.push((i % 2 ? -1 : 1) * mantissa * 2 ** exponent * (1 + i / 7));
      }
      values.push(0.1, 0.2, 0.3, 1 / 3, Math.PI, 1e-300, -1.5e300, 2 ** 53);

      const rows = values.map((v, i) => [i, v]);
      expect(`${execBatch(db, 0, 'INSERT INTO d VALUES (?, ?)', rows)} ${errorText()}`).toBe('0 ');
      expect(mod._fb_last_affected_rows()).toBe(values.length);

      const back = queryRows(db, 'SELECT v FROM d ORDER BY id').map((r) => r[0]);
      const wrong = values.filter((v, i) => !Object.is(v, back[i]));
      expect(wrong).toEqual([]);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('binds a whole number from its INT64 form and keeps text where it is exact', () => {
      const db = freshDatabase('typed-mixed');
      expect(execParams(db, 0,
        'CREATE TABLE m (i BIGINT, n NUMERIC(18,2), s VARCHAR(20), f FLOAT)', [])).toBe(0);

      // 2^53 + 1 cannot be a JS number but is a bigint, and must arrive whole.
      // 1.1 bound to NUMERIC(18,2) must stay the text 1.1 → 1.10, not a double
      // rounded on the way in; 1.5 bound to a VARCHAR is still the text '1.5'.
      const rc = execParams(db, 0, 'INSERT INTO m VALUES (?, ?, ?, ?)',
        [9007199254740993n, 1.1, 1.5, 0.1]);
      expect(`${rc} ${errorText()}`).toBe('0 ');

      const [row] = queryRows(db,
        'SELECT CAST(i AS VARCHAR(30)), CAST(n AS VARCHAR(30)), s, CAST(f AS DOUBLE PRECISION) FROM m');
      expect(row).toEqual(['9007199254740993', '1.10', '1.5', Math.fround(0.1)]);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('writes dates, times, integers and doubles as the engine would print them', () => {
      const db = freshDatabase('value-text');
      // The bridge decodes dates and times itself and writes numbers with
      // to_chars; the calendar edges, leap days, fractions and the integer
      // extremes are where hand-written formatting goes wrong.
      const sqlPtr = allocString(mod, `SELECT
          DATE '0001-01-01', DATE '9999-12-31', DATE '1858-11-17', DATE '1858-11-16',
          DATE '2000-02-29', DATE '1900-02-28',
          TIMESTAMP '0001-01-01 00:00:00.0001', TIMESTAMP '9999-12-31 23:59:59.9999',
          TIME '00:00:00', TIME '23:59:59.9999', TIME '07:08:09.0100',
          CAST(-32768 AS SMALLINT), CAST(-2147483648 AS INTEGER),
          CAST(-9223372036854775808 AS BIGINT), CAST(9007199254740991 AS BIGINT),
          CAST(9007199254740992 AS BIGINT), CAST(-12345.6789 AS NUMERIC(18,4)),
          CAST(0.1 AS DOUBLE PRECISION), CAST(-0e0 AS DOUBLE PRECISION),
          CAST(1e21 AS DOUBLE PRECISION), CAST(1e-7 AS DOUBLE PRECISION),
          CAST(0.5 AS FLOAT),
          TIME '23:30:00.0000 -02:00', TIME '01:15:00.2500 +03:00',
          TIMESTAMP '2024-05-01 01:30:00.1234 +05:30',
          TIMESTAMP '2024-05-01 23:30:00.0000 -02:00',
          TIMESTAMP '2024-05-01 12:00:00.0000 UTC'
        FROM RDB$DATABASE`);
      try {
        const resultPtr = mod._fb_query(db, 0, sqlPtr, 0);
        expect({ pointer: resultPtr > 0, error: errorText() }).toEqual({ pointer: true, error: '' });
        const text = mod.UTF8ToString(resultPtr);
        mod._fb_free_result(resultPtr);
        // Shortest round-trip doubles: 0.1, not 0.10000000000000001.
        expect(text).toContain(',0.1,');
        const [row] = (JSON.parse(text) as { rows: unknown[][] }).rows;
        expect(row.slice(0, 11)).toEqual([
          '0001-01-01', '9999-12-31', '1858-11-17', '1858-11-16', '2000-02-29', '1900-02-28',
          '0001-01-01T00:00:00.0001', '9999-12-31T23:59:59.9999',
          '00:00:00.0000', '23:59:59.9999', '07:08:09.0100',
        ]);
        expect(row.slice(11, 17)).toEqual([
          -32768, -2147483648, '-9223372036854775808', 9007199254740991,
          '9007199254740992', '-12345.6789',
        ]);
        const doubles = row.slice(17, 21);
        expect(doubles.length).toBe(4);
        expect(Object.is(doubles[0], 0.1)).toBe(true);
        expect(Object.is(doubles[1], -0)).toBe(true);
        expect(Object.is(doubles[2], 1e21)).toBe(true);
        expect(Object.is(doubles[3], 1e-7)).toBe(true);
        expect(row[21]).toBe(0.5);
        expect(row.slice(22)).toEqual([
          '23:30:00.0000 -02:00',
          '01:15:00.2500 +03:00',
          '2024-05-01T01:30:00.1234 +05:30',
          '2024-05-01T23:30:00.0000 -02:00',
          '2024-05-01T12:00:00.0000 UTC',
        ]);
      } finally {
        mod._free(sqlPtr);
      }
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('runs a batch as one prepared statement, all rows or none', () => {
      const db = freshDatabase('batch');
      expect(execParams(db, 0, 'CREATE TABLE b (id INTEGER NOT NULL PRIMARY KEY, name VARCHAR(16))', []))
        .toBe(0);

      const rows: QueryParams[] = [];
      for (let i = 0; i < 1000; i++) rows.push([i, `row ${i}`]);
      expect(`${execBatch(db, 0, 'INSERT INTO b VALUES (?, ?)', rows)} ${errorText()}`).toBe('0 ');
      expect(mod._fb_last_affected_rows()).toBe(1000);
      expect(queryRows(db, 'SELECT COUNT(*), MAX(id) FROM b')).toEqual([[1000, 999]]);

      // The second row collides with an existing key: the whole batch is
      // rolled back, and the error says which row failed.
      const rc = execBatch(db, 0, 'INSERT INTO b VALUES (?, ?)', [[5000, 'new'], [0, 'dup']]);
      expect(rc).not.toBe(0);
      expect(errorText()).toContain('row 1');
      expect(queryRows(db, 'SELECT COUNT(*) FROM b')).toEqual([[1000]]);

      // Inside a caller's transaction the batch is its work: a rollback undoes it.
      const tx = mod._fb_start_transaction(db);
      expect(tx).toBeGreaterThan(0);
      expect(execBatch(db, tx, 'INSERT INTO b VALUES (?, ?)', [[6000, 'a'], [6001, 'b']])).toBe(0);
      expect(mod._fb_rollback(tx)).toBe(0);
      expect(queryRows(db, 'SELECT COUNT(*) FROM b')).toEqual([[1000]]);

      // A row that is not an array of the statement's arity is refused before
      // anything runs.
      expect(execBatch(db, 0, 'INSERT INTO b VALUES (?, ?)', [[7000]])).not.toBe(0);
      expect(queryRows(db, 'SELECT COUNT(*) FROM b')).toEqual([[1000]]);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('closing one database leaves another database\'s transactions open', () => {
      const a = freshDatabase('detach-a');
      const b = freshDatabase('detach-b');
      expect(execParams(b, 0, 'CREATE TABLE t (id INTEGER)', [])).toBe(0);
      const txA = mod._fb_start_transaction(a);
      const txB = mod._fb_start_transaction(b);
      expect(execParams(b, txB, 'INSERT INTO t VALUES (?)', [1])).toBe(0);

      // A's own transaction goes with it; B's must not.
      expect(mod._fb_detach_database(a)).toBe(0);
      expect(mod._fb_rollback(txA)).not.toBe(0);   // already gone
      expect(`${mod._fb_commit(txB)} ${errorText()}`).toBe('0 ');
      expect(queryRows(b, 'SELECT COUNT(*) FROM t')).toEqual([[1]]);
      expect(mod._fb_detach_database(b)).toBe(0);
    });

    // ── The statement cache ─────────────────────────────────────────────
    //
    // Statements are kept prepared per database, keyed by their SQL text.  These
    // are the cases a cache could get wrong.

    const exec = (db: number, tx: number, sql: string): number => execParams(db, tx, sql, []);

    it('exports the cache size control, 64 by default, 0 to turn it off', () => {
      expect(typeof mod._fb_statement_cache).toBe('function');
      expect(mod._fb_statement_cache(0)).toBe(64);
      expect(mod._fb_statement_cache(64)).toBe(0);
    });

    it('runs a kept statement again with new parameters and in another transaction', () => {
      const db = freshDatabase('cache-reuse');
      expect(exec(db, 0, 'CREATE TABLE r (id INTEGER NOT NULL PRIMARY KEY, v VARCHAR(10))')).toBe(0);
      for (let i = 0; i < 5; i++) expect(execParams(db, 0, 'INSERT INTO r VALUES (?, ?)', [i, `v${i}`])).toBe(0);
      expect(queryRows(db, 'SELECT COUNT(*) FROM r')).toEqual([[5]]);
      // the same INSERT inside a transaction that is rolled back: kept, and the rollback holds
      const tx = mod._fb_start_transaction(db);
      expect(execParams(db, tx, 'INSERT INTO r VALUES (?, ?)', [9, 'v9'])).toBe(0);
      expect(mod._fb_rollback(tx)).toBe(0);
      expect(queryRows(db, 'SELECT COUNT(*) FROM r')).toEqual([[5]]);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('drops a kept statement whose execution failed, and the next call works', () => {
      const db = freshDatabase('cache-fail');
      expect(exec(db, 0, 'CREATE TABLE f (id INTEGER NOT NULL PRIMARY KEY)')).toBe(0);
      expect(execParams(db, 0, 'INSERT INTO f VALUES (?)', [1])).toBe(0);
      expect(execParams(db, 0, 'INSERT INTO f VALUES (?)', [1])).not.toBe(0);   // duplicate key
      expect(execParams(db, 0, 'INSERT INTO f VALUES (?)', [2])).toBe(0);
      expect(queryRows(db, 'SELECT COUNT(*) FROM f')).toEqual([[2]]);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('runs the new body of a procedure altered after a kept call', () => {
      const db = freshDatabase('cache-ddl');
      expect(exec(db, 0, 'CREATE OR ALTER PROCEDURE p RETURNS (v INTEGER) AS BEGIN v = 1; SUSPEND; END')).toBe(0);
      expect(queryRows(db, 'SELECT v FROM p')).toEqual([[1]]);
      expect(exec(db, 0, 'CREATE OR ALTER PROCEDURE p RETURNS (v INTEGER) AS BEGIN v = 2; SUSPEND; END')).toBe(0);
      expect(queryRows(db, 'SELECT v FROM p')).toEqual([[2]]);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('lets DDL drop a table a kept statement reads', () => {
      const db = freshDatabase('cache-drop');
      expect(exec(db, 0, 'CREATE TABLE d (id INTEGER)')).toBe(0);
      expect(exec(db, 0, 'INSERT INTO d VALUES (1)')).toBe(0);
      expect(queryRows(db, 'SELECT id FROM d')).toEqual([[1]]);
      expect(`${exec(db, 0, 'DROP TABLE d')} ${errorText()}`).toBe('0 ');
      const sqlPtr = allocString(mod, 'SELECT id FROM d');
      try {
        expect(mod._fb_query(db, 0, sqlPtr, 0)).toBe(0);   // gone, not answered from a kept statement
        expect(errorText().toUpperCase()).toContain('D');
      } finally {
        mod._free(sqlPtr);
      }
      expect(exec(db, 0, 'CREATE TABLE d (id INTEGER, w INTEGER)')).toBe(0);
      expect(exec(db, 0, 'INSERT INTO d VALUES (7, 8)')).toBe(0);
      expect(queryRows(db, 'SELECT id FROM d')).toEqual([[7]]);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('keeps no more than its size, and works with the cache off', () => {
      const db = freshDatabase('cache-size');
      expect(exec(db, 0, 'CREATE TABLE s (id INTEGER)')).toBe(0);
      mod._fb_statement_cache(2);
      for (let i = 0; i < 6; i++) expect(queryRows(db, `SELECT ${i} FROM s`)).toEqual([]);
      mod._fb_statement_cache(0);
      for (let i = 0; i < 3; i++) expect(execParams(db, 0, 'INSERT INTO s VALUES (?)', [i])).toBe(0);
      expect(queryRows(db, 'SELECT COUNT(*) FROM s')).toEqual([[3]]);
      mod._fb_statement_cache(64);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    // ── EXECUTE STATEMENT ───────────────────────────────────────────────
    //
    // It runs through jrd/extds even without ON EXTERNAL.  Until 0.9.0 that
    // directory was stubbed out, and every EXECUTE STATEMENT did nothing,
    // without an error: no row inserted, NULL for INTO, no rows for FOR.

    it('runs EXECUTE STATEMENT: DML, INTO, FOR … DO, and parameters', () => {
      const db = freshDatabase('exec-stmt');
      expect(exec(db, 0, 'CREATE TABLE es (id INTEGER)')).toBe(0);
      expect(`${exec(db, 0, "EXECUTE BLOCK AS BEGIN EXECUTE STATEMENT 'INSERT INTO es VALUES (1)'; END")} ${errorText()}`).toBe('0 ');
      expect(exec(db, 0, "EXECUTE BLOCK AS BEGIN EXECUTE STATEMENT ('INSERT INTO es VALUES (?)') (2); END")).toBe(0);
      expect(queryRows(db, 'SELECT id FROM es ORDER BY id')).toEqual([[1], [2]]);
      expect(queryRows(db,
        "EXECUTE BLOCK RETURNS (n INTEGER) AS BEGIN EXECUTE STATEMENT 'SELECT COUNT(*) FROM es' INTO :n; SUSPEND; END"))
        .toEqual([[2]]);
      expect(queryRows(db,
        "EXECUTE BLOCK RETURNS (n INTEGER) AS BEGIN FOR EXECUTE STATEMENT ('SELECT id * CAST(:k AS INTEGER) FROM es ORDER BY id') (k := 10) INTO :n DO SUSPEND; END"))
        .toEqual([[10], [20]]);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('runs EXECUTE STATEMENT in the caller\'s transaction, and reports its errors', () => {
      const db = freshDatabase('exec-stmt-tx');
      expect(exec(db, 0, 'CREATE TABLE et (id INTEGER)')).toBe(0);
      const tx = mod._fb_start_transaction(db);
      expect(exec(db, tx, "EXECUTE BLOCK AS BEGIN EXECUTE STATEMENT 'INSERT INTO et VALUES (1)'; END")).toBe(0);
      expect(mod._fb_rollback(tx)).toBe(0);
      expect(queryRows(db, 'SELECT COUNT(*) FROM et')).toEqual([[0]]);
      // …unless it asks for a transaction of its own
      const tx2 = mod._fb_start_transaction(db);
      expect(exec(db, tx2,
        "EXECUTE BLOCK AS BEGIN EXECUTE STATEMENT 'INSERT INTO et VALUES (2)' WITH AUTONOMOUS TRANSACTION; END")).toBe(0);
      expect(mod._fb_rollback(tx2)).toBe(0);
      expect(queryRows(db, 'SELECT id FROM et')).toEqual([[2]]);
      expect(exec(db, 0, "EXECUTE BLOCK AS BEGIN EXECUTE STATEMENT 'INSERT INTO no_such_table VALUES (1)'; END")).not.toBe(0);
      expect(errorText().toUpperCase()).toContain('NO_SUCH_TABLE');
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    // Until 0.9.0 DDL the bridge did not run itself was not seen by the
    // statement cache, and a kept SELECT of a table dropped inside EXECUTE
    // STATEMENT went on returning its rows.  The engine now counts committed
    // metadata changes (patch 0007), and the cache empties when that moves.

    const queryFails = (db: number, sql: string): string => {
      const sqlPtr = allocString(mod, sql);
      try {
        expect(mod._fb_query(db, 0, sqlPtr, 0)).toBe(0);
        return errorText();
      } finally {
        mod._free(sqlPtr);
      }
    };

    it('sees DDL run inside EXECUTE STATEMENT or a procedure, and nothing else moves it', () => {
      const db = freshDatabase('ddl-unseen');
      expect(exec(db, 0, 'CREATE TABLE u (id INTEGER)')).toBe(0);
      expect(exec(db, 0, 'INSERT INTO u VALUES (1)')).toBe(0);
      expect(queryRows(db, 'SELECT id FROM u')).toEqual([[1]]);   // kept

      // reads and writes leave the count alone, so the cache keeps working
      const before = mod._fb_metadata_commits();
      for (let i = 0; i < 3; i++) {
        expect(execParams(db, 0, 'INSERT INTO u VALUES (?)', [i + 2])).toBe(0);
        expect(queryRows(db, 'SELECT COUNT(*) FROM u')).toEqual([[i + 2]]);
      }
      expect(mod._fb_metadata_commits()).toBe(before);

      // a drop the bridge cannot see: the kept SELECT is gone with it
      expect(exec(db, 0, "EXECUTE BLOCK AS BEGIN EXECUTE STATEMENT 'DROP TABLE u'; END")).toBe(0);
      expect(mod._fb_metadata_commits()).toBeGreaterThan(before);
      expect(queryFails(db, 'SELECT id FROM u').toUpperCase()).toContain('U');

      // a recreated table is read with its new columns
      expect(exec(db, 0, "EXECUTE BLOCK AS BEGIN EXECUTE STATEMENT 'CREATE TABLE u (id INTEGER, w INTEGER)'; END")).toBe(0);
      expect(exec(db, 0, 'INSERT INTO u VALUES (7, 8)')).toBe(0);
      expect(queryRows(db, 'SELECT * FROM u')).toEqual([[7, 8]]);

      // a procedure altered by a procedure runs its new body
      expect(exec(db, 0, 'CREATE OR ALTER PROCEDURE v RETURNS (n INTEGER) AS BEGIN n = 1; SUSPEND; END')).toBe(0);
      expect(exec(db, 0, `CREATE OR ALTER PROCEDURE alter_v AS BEGIN
        EXECUTE STATEMENT 'CREATE OR ALTER PROCEDURE v RETURNS (n INTEGER) AS BEGIN n = 2; SUSPEND; END'; END`)).toBe(0);
      expect(queryRows(db, 'SELECT n FROM v')).toEqual([[1]]);
      expect(exec(db, 0, 'EXECUTE PROCEDURE alter_v')).toBe(0);
      expect(queryRows(db, 'SELECT n FROM v')).toEqual([[2]]);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('moves the count for DDL only, not for an attach or a first use', () => {
      const db = freshDatabase('ddl-loads');
      expect(exec(db, 0, 'CREATE TABLE l (id INTEGER)')).toBe(0);
      expect(exec(db, 0, 'CREATE PROCEDURE lp RETURNS (n INTEGER) AS BEGIN n = 1; SUSPEND; END')).toBe(0);
      expect(mod._fb_detach_database(db)).toBe(0);
      const before = mod._fb_metadata_commits();
      const again = attachDatabase('ddl-loads');
      expect(queryRows(again, 'SELECT id FROM l')).toEqual([]);
      expect(queryRows(again, 'SELECT n FROM lp')).toEqual([[1]]);
      expect(queryRows(again, 'SELECT COUNT(*) FROM rdb$relations WHERE rdb$relation_name = \'L\'')).toEqual([[1]]);
      expect(mod._fb_metadata_commits()).toBe(before);
      expect(exec(again, 0, 'ALTER TABLE l ADD w INTEGER')).toBe(0);
      expect(mod._fb_metadata_commits()).toBeGreaterThan(before);
      expect(mod._fb_detach_database(again)).toBe(0);
    });

    it('sees DDL from another attachment to the same database', () => {
      const a = freshDatabase('ddl-other');
      expect(exec(a, 0, 'CREATE TABLE o (id INTEGER)')).toBe(0);
      expect(exec(a, 0, 'INSERT INTO o VALUES (1)')).toBe(0);
      expect(queryRows(a, 'SELECT id FROM o')).toEqual([[1]]);   // kept on a
      const b = attachDatabase('ddl-other');
      expect(exec(b, 0, 'DROP TABLE o')).toBe(0);
      expect(queryFails(a, 'SELECT id FROM o').toUpperCase()).toContain('O');
      expect(mod._fb_detach_database(b)).toBe(0);
      expect(mod._fb_detach_database(a)).toBe(0);
    });

    // ── The shared read transaction ─────────────────────────────────────
    //
    // With it on, an autocommit SELECT runs in a read-only transaction the
    // database keeps open.  It must read what a transaction of its own would.

    it('exports the read transaction switch, per database and off by default', () => {
      expect(typeof mod._fb_read_transaction).toBe('function');
      const a = freshDatabase('read-switch-a');
      const b = freshDatabase('read-switch-b');
      expect(mod._fb_read_transaction(a, 1)).toBe(0);
      expect(mod._fb_read_transaction(b, 1)).toBe(0);   // the other database's is its own
      expect(mod._fb_read_transaction(a, 0)).toBe(1);
      expect(mod._fb_read_transaction(b, 0)).toBe(1);
      expect(mod._fb_read_transaction(999999, 1)).toBe(-1);
      expect(errorText()).toContain('unknown database handle');
      expect(mod._fb_detach_database(a)).toBe(0);
      expect(mod._fb_detach_database(b)).toBe(0);
    });

    it('reads every commit, and nothing uncommitted, between shared reads', () => {
      const db = freshDatabase('read-commits');
      expect(exec(db, 0, 'CREATE TABLE c (id INTEGER)')).toBe(0);
      mod._fb_read_transaction(db, 1);
      try {
        expect(queryRows(db, 'SELECT COUNT(*) FROM c')).toEqual([[0]]);
        expect(execParams(db, 0, 'INSERT INTO c VALUES (?)', [1])).toBe(0);
        expect(queryRows(db, 'SELECT COUNT(*) FROM c')).toEqual([[1]]);
        const tx = mod._fb_start_transaction(db);
        expect(execParams(db, tx, 'INSERT INTO c VALUES (?)', [2])).toBe(0);
        expect(queryRows(db, 'SELECT COUNT(*) FROM c')).toEqual([[1]]);
        expect(mod._fb_commit(tx)).toBe(0);
        expect(queryRows(db, 'SELECT COUNT(*) FROM c')).toEqual([[2]]);
        // A failed read leaves the next one working.
        const sqlPtr = allocString(mod, 'SELECT 1 / 0 FROM c');
        try {
          expect(mod._fb_query(db, 0, sqlPtr, 0)).toBe(0);
        } finally {
          mod._free(sqlPtr);
        }
        expect(queryRows(db, 'SELECT COUNT(*) FROM c')).toEqual([[2]]);
        expect(mod._fb_detach_database(db)).toBe(0);
      } finally {
        mod._fb_read_transaction(db, 0);
      }
    });

    it('runs a SELECT that writes in a transaction of its own, and remembers it', () => {
      const db = freshDatabase('read-writer');
      expect(exec(db, 0, 'CREATE TABLE w (id INTEGER)')).toBe(0);
      // Counts its runs in a context variable, which no rollback undoes, then writes.
      expect(exec(db, 0, `CREATE PROCEDURE add_row RETURNS (n INTEGER) AS BEGIN
        RDB$SET_CONTEXT('USER_SESSION', 'RUNS',
          COALESCE(CAST(RDB$GET_CONTEXT('USER_SESSION', 'RUNS') AS INTEGER), 0) + 1);
        INSERT INTO w VALUES (1);
        SELECT COUNT(*) FROM w INTO n;
        SUSPEND;
      END`)).toBe(0);
      const runs = () => queryRows(db,
        "SELECT CAST(RDB$GET_CONTEXT('USER_SESSION', 'RUNS') AS INTEGER) FROM RDB$DATABASE")[0][0];
      mod._fb_read_transaction(db, 1);
      try {
        expect(queryRows(db, 'SELECT n FROM add_row')).toEqual([[1]]);
        expect(runs()).toBe(2);   // the read-only try, then its own transaction
        expect(queryRows(db, 'SELECT n FROM add_row')).toEqual([[2]]);
        expect(runs()).toBe(3);   // straight to its own transaction
        // EXECUTE PROCEDURE never tries the shared transaction.
        expect(exec(db, 0, 'CREATE PROCEDURE add_one AS BEGIN INSERT INTO w VALUES (2); END')).toBe(0);
        expect(queryRows(db, 'EXECUTE PROCEDURE add_one')).toEqual([]);
        expect(queryRows(db, 'SELECT COUNT(*) FROM w')).toEqual([[3]]);
        expect(mod._fb_detach_database(db)).toBe(0);
      } finally {
        mod._fb_read_transaction(db, 0);
      }
    });

    it('lets DDL change what shared reads read', () => {
      const db = freshDatabase('read-ddl');
      expect(exec(db, 0, 'CREATE TABLE d (id INTEGER)')).toBe(0);
      expect(exec(db, 0, 'INSERT INTO d VALUES (1)')).toBe(0);
      mod._fb_read_transaction(db, 1);
      try {
        expect(queryRows(db, 'SELECT id FROM d')).toEqual([[1]]);
        expect(`${exec(db, 0, 'DROP TABLE d')} ${errorText()}`).toBe('0 ');
        expect(exec(db, 0, 'CREATE TABLE d (id INTEGER, w INTEGER)')).toBe(0);
        expect(exec(db, 0, 'INSERT INTO d VALUES (7, 8)')).toBe(0);
        expect(queryRows(db, 'SELECT id, w FROM d')).toEqual([[7, 8]]);
        expect(mod._fb_detach_database(db)).toBe(0);
      } finally {
        mod._fb_read_transaction(db, 0);
      }
    });

    it('takes sharedReads as a FirebirdBrowser option', async () => {
      const db = new FirebirdBrowser('memory://shared-reads-option', {
        transport: new DirectTransport({ threads: variant.threads }),
        sharedReads: true,
      });
      try {
        await db.exec('CREATE TABLE o (id INTEGER)');
        expect((await db.query('SELECT COUNT(*) AS N FROM o')).rows).toEqual([{ N: 0 }]);
        await db.exec('INSERT INTO o VALUES (?)', [1]);
        expect((await db.query('SELECT COUNT(*) AS N FROM o')).rows).toEqual([{ N: 1 }]);
        // query(), not exec(): exec() splits a script on semicolons.
        await db.query('CREATE PROCEDURE ins RETURNS (n INTEGER) AS BEGIN ' +
          'INSERT INTO o VALUES (2); SELECT COUNT(*) FROM o INTO n; SUSPEND; END');
        expect((await db.query('SELECT n FROM ins')).rows).toEqual([{ N: 2 }]);
        expect((await db.query('SELECT COUNT(*) AS N FROM o')).rows).toEqual([{ N: 2 }]);
      } finally {
        await db.close();
      }
    });

    it('refuses sharedReads on a transport that cannot do it', () => {
      const bare = {} as EngineTransport;
      expect(() => new FirebirdBrowser('memory://shared-reads-bare', { transport: bare, sharedReads: true }))
        .toThrow('setSharedReads');
    });

    // ── Shape ids ───────────────────────────────────────────────────────
    //
    // With FB_QUERY_SHAPE_IDS (2), a kept statement's result names its
    // columns by id instead of describing them; fb_shape_columns(id) says
    // what the id means.

    const rawQuery = (db: number, sql: string, flags: number): string => {
      const sqlPtr = allocString(mod, sql);
      try {
        const ptr = mod._fb_query(db, 0, sqlPtr, flags);
        expect({ pointer: ptr > 0, error: errorText() }).toEqual({ pointer: true, error: '' });
        const json = mod.UTF8ToString(ptr);
        mod._fb_free_result(ptr);
        return json;
      } finally {
        mod._free(sqlPtr);
      }
    };
    const shapeColumns = (id: number): string | null => {
      const ptr = mod._fb_shape_columns(id);
      if (!ptr) return null;
      const json = mod.UTF8ToString(ptr);
      mod._fb_free_result(ptr);
      return json;
    };
    const idOf = (json: string): number => Number(/^\{"shape":(\d+),"rows":/.exec(json)![1]);

    it('names a kept statement\'s columns by id, only when asked', () => {
      const db = freshDatabase('shape-ids');
      expect(exec(db, 0, 'CREATE TABLE s (id INTEGER, name VARCHAR(10))')).toBe(0);
      expect(exec(db, 0, "INSERT INTO s VALUES (1, 'one')")).toBe(0);
      const sql = 'SELECT id, name FROM s';

      const plain = rawQuery(db, sql, 0);
      expect(plain.startsWith('{"columns":[')).toBe(true);

      const named = rawQuery(db, sql, 2);
      const id = idOf(named);
      expect(id).toBeGreaterThan(0);
      expect(JSON.parse(named)).toEqual({ shape: id, rows: [[1, 'one']] });
      expect(rawQuery(db, sql, 2)).toBe(named);   // the same id each time

      // The id stands for exactly the columns the plain form describes.
      expect(JSON.parse(shapeColumns(id)!)).toEqual({ columns: JSON.parse(plain).columns });

      // DDL empties the cache: the id is gone, and the statement comes back with a new one.
      expect(exec(db, 0, 'CREATE TABLE other (x INTEGER)')).toBe(0);
      expect(shapeColumns(id)).toBeNull();
      expect(idOf(rawQuery(db, sql, 2))).toBeGreaterThan(id);
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('describes the columns of a statement it does not keep', () => {
      const db = freshDatabase('shape-uncached');
      expect(exec(db, 0, 'CREATE TABLE u (id INTEGER)')).toBe(0);
      mod._fb_statement_cache(0);
      try {
        expect(rawQuery(db, 'SELECT id FROM u', 2).startsWith('{"columns":[')).toBe(true);
      } finally {
        mod._fb_statement_cache(64);
      }
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('returns the outputs of EXECUTE PROCEDURE as one row', () => {
      const db = freshDatabase('exec-proc-outputs');
      expect(exec(db, 0, `CREATE PROCEDURE add_two (a INTEGER, b INTEGER)
        RETURNS (total INTEGER, label VARCHAR(10)) AS BEGIN total = a + b; label = 'sum'; END`)).toBe(0);
      expect(queryRows(db, 'EXECUTE PROCEDURE add_two(2, 3)')).toEqual([[5, 'sum']]);

      // Inside a caller's transaction, and with the shared read transaction on
      // (which an EXECUTE PROCEDURE never uses).
      const sqlPtr = allocString(mod, 'EXECUTE PROCEDURE add_two(4, 5)');
      try {
        const tx = mod._fb_start_transaction(db);
        const resultPtr = mod._fb_query(db, tx, sqlPtr, 0);
        expect({ pointer: resultPtr > 0, error: errorText() }).toEqual({ pointer: true, error: '' });
        expect((JSON.parse(mod.UTF8ToString(resultPtr)) as { rows: unknown[][] }).rows).toEqual([[9, 'sum']]);
        mod._fb_free_result(resultPtr);
        expect(mod._fb_commit(tx)).toBe(0);
      } finally {
        mod._free(sqlPtr);
      }
      mod._fb_read_transaction(db, 1);
      try {
        expect(queryRows(db, 'EXECUTE PROCEDURE add_two(6, 7)')).toEqual([[13, 'sum']]);
      } finally {
        mod._fb_read_transaction(db, 0);
      }
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('counts an event posted the moment a subscription exists', async () => {
      // The subscription's first delivery is a baseline, not news, and with
      // threads it comes from the event manager's watcher thread some time
      // after queEvents() returns.  A post that overtook it used to be folded
      // into the baseline and never reported, which made a live query miss
      // its first change about one browser run in three.  Subscribing now
      // waits for the baseline, so a post right after it is always counted.
      const db = freshDatabase('events-baseline');
      const post = (name: string) =>
        expect(execParams(db, 0, `EXECUTE BLOCK AS BEGIN POST_EVENT '${name}'; END`, [])).toBe(0);
      const poll = (handle: number): Record<string, number> => {
        const ptr = mod._fb_events_poll(handle);
        expect({ pointer: ptr > 0, error: errorText() }).toEqual({ pointer: true, error: '' });
        const counts = JSON.parse(mod.UTF8ToString(ptr)) as Record<string, number>;
        mod._fb_free_result(ptr);
        return counts;
      };

      // Some names posted before, so the baseline is not always the same
      // count; some never, so it is sometimes the engine's first event.
      post('seen_before');
      const heard: number[] = [];
      for (let round = 0; round < 40; round++) {
        const name = round % 2 === 0 ? 'seen_before' : `fresh_${round}`;
        const namesPtr = allocString(mod, name);
        const handle = mod._fb_events_subscribe(db, namesPtr);
        mod._free(namesPtr);
        expect({ handle: handle > 0, error: errorText() }).toEqual({ handle: true, error: '' });

        post(name);

        // Delivery of the post itself is still asynchronous; wait for it.
        let total = 0;
        for (let i = 0; i < 200 && total === 0; i++) {
          total += poll(handle)[name] ?? 0;
          if (total === 0) await new Promise((r) => setTimeout(r, 5));
        }
        // And nothing more after it: one post is one count.
        await new Promise((r) => setTimeout(r, 5));
        total += poll(handle)[name] ?? 0;
        heard.push(total);
        expect(mod._fb_events_cancel(handle)).toBe(0);
      }

      expect(heard).toEqual(Array(40).fill(1));
      expect(mod._fb_detach_database(db)).toBe(0);
    });

    it('reports a readable message for invalid SQL', () => {
      mod._fb_init();

      const dbPath = '/data/errors.fdb';
      if (mod.FS.analyzePath(dbPath).exists) {
        mod.FS.unlink(dbPath);
      }
      const pathPtr = allocString(mod, dbPath);
      const db = mod._fb_create_database(pathPtr);
      mod._free(pathPtr);

      const sqlPtr = allocString(mod, 'SELECT * FROM no_such_table');
      try {
        expect(mod._fb_query(db, 0, sqlPtr, 0)).toBe(0);
        // Not just a numeric code — the engine's own text must reach the caller.
        expect(errorText().length).toBeGreaterThan(0);
        expect(errorText().toUpperCase()).toContain('NO_SUCH_TABLE');
      } finally {
        mod._free(sqlPtr);
      }

      mod._fb_detach_database(db);
    });

    it('runs Kysely and Drizzle ORM queries end-to-end against FirebirdBrowser', async () => {
      const fb = new FirebirdBrowser(`memory://orm-e2e-${variant.threads ? 'mt' : 'st'}`, {
        transport: new DirectTransport({ threads: variant.threads }),
      });
      try {
        interface OrmSchema {
          users: {
            id: number;
            name: string;
            score: number;
          };
        }
        const kdb = createKysely<OrmSchema>(fb);
        await kdb.schema
          .createTable('users')
          .addColumn('id', 'integer', (col) => col.primaryKey())
          .addColumn('name', 'varchar(64)', (col) => col.notNull())
          .addColumn('score', 'integer', (col) => col.defaultTo(0).notNull())
          .execute();

        const inserted = await kdb
          .insertInto('users')
          .values({ id: 1, name: 'Alice', score: 10 })
          .returning(['id', 'name', 'score'])
          .executeTakeFirstOrThrow();
        expect(inserted).toEqual({ id: 1, name: 'Alice', score: 10 });

        await kdb
          .insertInto('users')
          .values([
            { id: 2, name: 'Bob', score: 20 },
            { id: 3, name: 'Carol', score: 30 },
          ])
          .execute();

        await kdb
          .insertInto('users')
          .values({ id: 2, name: 'Bobby', score: 25 })
          .onConflict((oc) =>
            oc.column('id').doUpdateSet({ name: 'Bobby', score: 25 }),
          )
          .execute();

        const page = await kdb
          .selectFrom('users')
          .select(['id', 'name', 'score'])
          .orderBy('id', 'asc')
          .offset(1)
          .limit(2)
          .execute();
        expect(page).toEqual([
          { id: 2, name: 'Bobby', score: 25 },
          { id: 3, name: 'Carol', score: 30 },
        ]);

        const tables = await kdb.introspection.getTables();
        expect(tables.find((t) => t.name === 'users')?.columns.map((c) => c.name)).toEqual([
          'id',
          'name',
          'score',
        ]);

        const usersTable = firebirdTable('users', {
          id: integer('id').primaryKey(),
          name: varchar('name', { length: 64 }).notNull(),
          score: integer('score').notNull().default(0),
        });
        const ddb = drizzle(fb, { schema: { users: usersTable } });

        const updated = await ddb
          .update(usersTable)
          .set({ score: 99 })
          .where(eq(usersTable.id, 1))
          .returning({ id: usersTable.id, score: usersTable.score });
        expect(updated).toEqual([{ id: 1, score: 99 }]);

        const allUsers = await ddb
          .select()
          .from(usersTable)
          .orderBy(asc(usersTable.id))
          .offset(0)
          .limit(2);
        expect(allUsers).toEqual([
          { id: 1, name: 'Alice', score: 99 },
          { id: 2, name: 'Bobby', score: 25 },
        ]);

        const count = await ddb.$count(usersTable);
        expect(count).toBe(3);

        const versionRows = await fb.query<{ VER?: string; ver?: string }>(
          "SELECT RDB$GET_CONTEXT('SYSTEM', 'ENGINE_VERSION') AS ver FROM RDB$DATABASE",
        );
        const engineVersion = String(versionRows.rows[0]?.VER ?? versionRows.rows[0]?.ver ?? '').trim();
        expect(engineVersion).toMatch(/^[56]\.\d+\.\d+$/);
        if (process.env.FB_EXPECTED_ENGINE_PREFIX) {
          expect(engineVersion.startsWith(process.env.FB_EXPECTED_ENGINE_PREFIX)).toBe(true);
        }

        await kdb.destroy();
      } finally {
        await fb.close();
      }
    });

    it('manages native RDB$PUBLICATIONS catalog and emits real "FBCHANGELOG\\0" binary segments on the threaded WASM engine (M16 Item 5)', async () => {
      const dbName = `native-repl-${variant.threads ? 'mt' : 'st'}`;
      if (variant.threads) {
        // Omit `database` filter so the global `database { ... }` block in
        // `/usr/local/firebird/replication.conf` applies to the ephemeral
        // `/data/native-repl-mt-<counter>.fdb` file created by FirebirdBrowser.
        configureWasmReplicationConf(mod.FS as unknown as Parameters<typeof configureWasmReplicationConf>[0], {
          journalDirectory: '/repl_log_m16',
          journalArchiveDirectory: '/repl_arch_m16',
          journalArchiveTimeout: 1,
          verboseLogging: true,
        });
      }

      const fb = new FirebirdBrowser(`memory://${dbName}`, {
        transport: new DirectTransport({ threads: variant.threads }),
      });
      try {
        await fb.exec('CREATE TABLE T_REPL (ID INT NOT NULL PRIMARY KEY, VAL VARCHAR(40))');

        const statusEnabled = await enableEnginePublication(fb, { tables: ['T_REPL'] });
        expect(statusEnabled.name).toBe('RDB$DEFAULT');
        expect(statusEnabled.active).toBe(true);
        expect(statusEnabled.publishedTables).toContain('T_REPL');

        if (!variant.threads) {
          const statusDisabled = await disableEnginePublication(fb);
          expect(statusDisabled.active).toBe(false);
          const statusFinal = await getEnginePublicationStatus(fb);
          expect(statusFinal.publishedTables).toContain('T_REPL');
        } else {
          await fb.exec("INSERT INTO T_REPL (ID, VAL) VALUES (1, 'alpha')");
          await fb.exec("UPDATE T_REPL SET VAL = 'alpha_v2' WHERE ID = 1");
          await fb.exec('ALTER TABLE T_REPL ADD SCORE INT');
          await fb.exec('DELETE FROM T_REPL WHERE ID = 1');
        }
      } finally {
        await fb.close();
      }

      if (variant.threads) {
        const segments = [
          ...readWasmChangelogSegments(
            mod.FS as unknown as Parameters<typeof readWasmChangelogSegments>[0],
            '/repl_arch_m16',
          ),
          ...readWasmChangelogSegments(
            mod.FS as unknown as Parameters<typeof readWasmChangelogSegments>[0],
            '/repl_log_m16',
          ),
        ];
        expect(segments.length).toBeGreaterThanOrEqual(1);
        const firstSeg = segments[0]!;
        expect(firstSeg.header.version).toBe(1);
        expect(firstSeg.header.sequence).toBeGreaterThanOrEqual(1);
        expect(firstSeg.header.guid).toMatch(
          /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/,
        );
        expect(firstSeg.blocks.length).toBeGreaterThanOrEqual(4);
        const allAtoms = new Set(segments.flatMap((s) => s.atoms));
        expect(allAtoms.has('T_REPL')).toBe(true);
        const allSql = segments.flatMap((s) => s.executedSql);
        expect(allSql).toContain('ALTER TABLE T_REPL ADD SCORE INT');
        // Clean up global replication.conf so subsequent tests do not spawn archiver threads
        try {
          mod.FS.unlink('/usr/local/firebird/replication.conf');
        } catch {
          // Ignore
        }
      }
    });

    it('replays real "FBCHANGELOG\\0" binary segments between two live WASM databases via C++ _fb_replicate_changelog and decodes all opcodes (M17 Items 1, 2 & 5)', async () => {
      expect(typeof mod._fb_replicate_changelog).toBe('function');
      expect(typeof mod._fb_set_replica_mode).toBe('function');

      if (!variant.threads) {
        return;
      }

      const fsHandle = mod.FS as unknown as Parameters<typeof configureWasmReplicationConf>[0];
      configureWasmReplicationConf(fsHandle, {
        journalDirectory: '/repl_log_m17',
        journalArchiveDirectory: '/repl_arch_m17',
        journalArchiveTimeout: 1,
        verboseLogging: true,
      });

      const primary = new FirebirdBrowser('memory://native-m17-pri', {
        transport: new DirectTransport({ threads: true }),
      });
      try {
        await enableEnginePublication(primary, { tables: '*' });
        await primary.exec(
          'CREATE TABLE ITEMS_M17 (ID INT NOT NULL PRIMARY KEY, TITLE VARCHAR(32), QTY INT)',
        );
        await primary.exec('CREATE SEQUENCE SEQ_M17');
        await primary.query('SELECT NEXT VALUE FOR SEQ_M17 FROM RDB$DATABASE');
        await primary.exec("INSERT INTO ITEMS_M17 (ID, TITLE, QTY) VALUES (1, 'Quantum Core', 10)");
        await primary.exec("INSERT INTO ITEMS_M17 (ID, TITLE, QTY) VALUES (2, 'Flux Capacitor', 5)");
        await primary.exec('UPDATE ITEMS_M17 SET QTY = 42 WHERE ID = 1');
        await primary.exec('DELETE FROM ITEMS_M17 WHERE ID = 2');
      } finally {
        await primary.close();
      }

      try {
        mod.FS.unlink('/usr/local/firebird/replication.conf');
      } catch {
        // Ignore
      }

      // Create a second live WASM database in MEMFS, configure hdr_replica_mode = read_write (2), and attach it
      const repPathPtr = allocString(mod, '/data/replica-m17.fdb');
      let repHandle = 0;
      try {
        const createdHandle = mod._fb_create_database(repPathPtr);
        expect(createdHandle).toBeGreaterThan(0);
        expect(mod._fb_detach_database(createdHandle)).toBe(0);

        const modeInfo = setWasmDatabaseReplicaMode(fsHandle, '/data/replica-m17.fdb', 'read_write');
        expect(modeInfo.modeCode).toBe(2);

        repHandle = mod._fb_attach_database(repPathPtr);
        expect(repHandle).toBeGreaterThan(0);

        // Decode real engine-generated "FBCHANGELOG\0" operations before applying
        const rawSegments = [
          ...readWasmChangelogSegments(fsHandle, '/repl_arch_m17'),
          ...readWasmChangelogSegments(fsHandle, '/repl_log_m17'),
        ];
        expect(rawSegments.length).toBeGreaterThanOrEqual(1);
        const decodedOps = decodeFbChangelogOperations(rawSegments[0]!);
        expect(decodedOps.some((o) => o.kind === 'insert_record' && o.tableName === 'ITEMS_M17')).toBe(true);
        expect(decodedOps.some((o) => o.kind === 'update_record' && o.tableName === 'ITEMS_M17')).toBe(true);
        expect(decodedOps.some((o) => o.kind === 'delete_record' && o.tableName === 'ITEMS_M17')).toBe(true);
        expect(decodedOps.some((o) => o.kind === 'set_sequence' && o.sequenceName === 'SEQ_M17' && o.value === 1)).toBe(true);

        const logical = fbChangelogToLogicalEntries(rawSegments[0]!, {
          tableSchemas: {
            ITEMS_M17: [
              { name: 'ID', type: 'INTEGER', primaryKey: true },
              { name: 'TITLE', type: 'VARCHAR', charLength: 32 },
              { name: 'QTY', type: 'INTEGER' },
            ],
          },
        });
        expect(logical.sequences).toEqual([{ name: 'SEQ_M17', currentValue: 1 }]);
        expect(
          logical.entries.some(
            (e) => e.operation === 'UPDATE' && e.table === 'ITEMS_M17' && e.after?.QTY === 42,
          ),
        ).toBe(true);

        // Stream & apply via createWasmChangelogPoller using native C++ _fb_replicate_changelog!
        const dummyTarget = {
          query: async () => ({ fields: [], rows: [] }),
        };
        const poller = createWasmChangelogPoller({
          fs: fsHandle,
          targetDb: dummyTarget,
          journalArchiveDirectory: '/repl_arch_m17',
          journalDirectory: '/repl_log_m17',
          unlinkArchivedSegments: true,
          wasmModule: mod,
          dbHandle: repHandle,
        });

        const applied = await poller.pollOnce();
        expect(applied.length).toBeGreaterThanOrEqual(1);
        expect(applied[0]!.usedNativeReplicator).toBe(true);
        expect(applied[0]!.blocksProcessed).toBeGreaterThanOrEqual(6);

        // Query the live replica database to confirm DDL + DML + Sequence were applied natively!
        const tx = mod._fb_start_transaction(repHandle);
        expect(tx).toBeGreaterThan(0);
        try {
          const qPtr = allocString(mod, 'SELECT ID, TITLE, QTY FROM ITEMS_M17 ORDER BY ID');
          const resPtr = mod._fb_query(repHandle, tx, qPtr, 0);
          mod._free(qPtr);
          expect(resPtr).toBeGreaterThan(0);
          const parsedRows = JSON.parse(mod.UTF8ToString(resPtr)) as { rows: unknown[][] };
          mod._fb_free_result(resPtr);
          expect(parsedRows.rows).toEqual([[1, 'Quantum Core', 42]]);

          const sPtr = allocString(
            mod,
            "SELECT GEN_ID(SEQ_M17, 0), RDB$GET_CONTEXT('SYSTEM', 'REPLICA_MODE') FROM RDB$DATABASE",
          );
          const sResPtr = mod._fb_query(repHandle, tx, sPtr, 0);
          mod._free(sPtr);
          expect(sResPtr).toBeGreaterThan(0);
          const seqJson = JSON.parse(mod.UTF8ToString(sResPtr)) as { rows: unknown[][] };
          mod._fb_free_result(sResPtr);
          expect(seqJson.rows).toEqual([[1, 'READ-WRITE']]);
        } finally {
          mod._fb_commit(tx);
        }
      } finally {
        if (repHandle > 0) {
          mod._fb_detach_database(repHandle);
        }
        mod._free(repPathPtr);
      }
    });
  },
);
}
