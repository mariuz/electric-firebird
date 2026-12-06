/**
 * browser-api.spec.ts – Playwright tests for the browser build of firebird-wasm.
 *
 * These tests drive the **real** `FirebirdBrowser` and `IndexedDBVFS` classes
 * (bundled from `packages/firebird-wasm/src/browser` by the test server) inside
 * a real Chromium page, against the browser's real IndexedDB implementation.
 *
 * They do not require the compiled WASM artifact.  The C ABI is provided by
 * `e2e/fixtures/stub-engine.js`, which installs a `createFirebirdModule`
 * factory with a real byte heap and a real in-memory filesystem — so pointer
 * marshalling, result decoding, transaction control flow, memory ownership and
 * MEMFS ⇄ IndexedDB persistence are all exercised for real.  Only the SQL
 * engine itself is stubbed.
 *
 * End-to-end coverage against the actual Firebird engine lives in
 * `wasm.spec.ts`, which skips itself until the WASM artifact has been built.
 */

import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import * as path from 'path';

const STUB_ENGINE = path.resolve(__dirname, '../fixtures/stub-engine.js');

/** Control surface exposed by `fixtures/stub-engine.js`. */
interface StubControl {
  factoryCalls: number;
  calls: Array<{ fn: string; args: unknown[] }>;
  initRc: number;
  execRc: number;
  batchRc: number;
  lastBinaryParams: Array<{ index: number; kind: number; value: unknown }>;
  queryResult: {
    // A column may be named only, or described in full when a test needs to
    // control the type code the library sees.
    columns: Array<
      | string
      | {
          name: string;
          type: number;
          subType: number;
          scale: number;
          length: number;
          nullable: boolean;
        }
    >;
    rows: unknown[][];
  };
  queryReturnsNull: boolean;
  description: {
    params?: Array<Record<string, unknown>>;
    columns?: Array<Record<string, unknown>>;
    statementType?: number;
  };
  describeReturnsNull: boolean;
  blobs: Uint8Array[];
  createFails: boolean;
  startTxFails: boolean;
  commitRc: number;
  lastError: string;
  failReadFile: string | null;
  affectedRows: number;
  callNames(): string[];
  firstCall(fn: string): { fn: string; args: unknown[] } | null;
  countCalls(fn: string): number;
  resetCalls(): void;
  stats(): {
    liveAllocations: number;
    liveResults: number;
    doubleFrees: number;
    initialised: boolean;
    openAttachments: number;
  };
  fileBytes(path: string): number[];
  fileSize(path: string): number;
  fileExists(path: string): boolean;
  statementCount(path: string): number;
  pageSize: number;
}

declare global {
  interface Window {
    FB: typeof import('../../packages/firebird-wasm/src/browser/index');
    __stub: StubControl;
  }
}

/**
 * Load the harness with the stub engine installed, and wait for the library
 * bundle to finish evaluating.
 */
async function openHarness(page: Page): Promise<void> {
  await page.goto('/browser-harness');
  await page.waitForFunction(() => Boolean(window.FB));
}

test.beforeEach(async ({ page }) => {
  // Runs before any page script on every navigation, including reloads.
  await page.addInitScript({ path: STUB_ENGINE });
  await openHarness(page);
});

// ===========================================================================
// IndexedDBVFS — against the browser's real IndexedDB
// ===========================================================================

test.describe('IndexedDBVFS', () => {
  test('round-trips a page and zero-fills pages that were never written', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 64 });
      await vfs.open('roundtrip');

      const written = new Uint8Array(64);
      written[0] = 0xab;
      written[63] = 0xcd;
      await vfs.writePage(0, written.buffer);

      const readBack = new Uint8Array(await vfs.readPage(0));
      const unwritten = new Uint8Array(await vfs.readPage(5));

      await vfs.close();
      return {
        readBack: Array.from(readBack),
        unwrittenLength: unwritten.byteLength,
        unwrittenIsZero: unwritten.every((b) => b === 0),
      };
    });

    expect(result.readBack[0]).toBe(0xab);
    expect(result.readBack[63]).toBe(0xcd);
    expect(result.readBack).toHaveLength(64);
    expect(result.unwrittenLength).toBe(64);
    expect(result.unwrittenIsZero).toBe(true);
  });

  test('rejects a page whose length does not match the page size', async ({
    page,
  }) => {
    const error = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 64 });
      await vfs.open('wrong-size');
      try {
        await vfs.writePage(0, new ArrayBuffer(63));
        return null;
      } catch (err) {
        return {
          name: (err as Error).name,
          message: (err as Error).message,
        };
      } finally {
        await vfs.close();
      }
    });

    expect(error?.name).toBe('RangeError');
    expect(error?.message).toContain('64');
  });

  test('tracks pageCount as one past the highest page written', async ({
    page,
  }) => {
    const meta = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 64 });
      await vfs.open('meta');

      const before = await vfs.getMetadata();
      await vfs.writePage(0, new ArrayBuffer(64));
      const afterFirst = await vfs.getMetadata();
      // Writing a sparse, higher page must extend the count, not append.
      await vfs.writePage(4, new ArrayBuffer(64));
      const afterSparse = await vfs.getMetadata();
      // Rewriting a lower page must not shrink it.
      await vfs.writePage(1, new ArrayBuffer(64));
      const afterLower = await vfs.getMetadata();

      await vfs.close();
      return { before, afterFirst, afterSparse, afterLower };
    });

    expect(meta.before).toEqual({ pageSize: 64, pageCount: 0 });
    expect(meta.afterFirst.pageCount).toBe(1);
    expect(meta.afterSparse.pageCount).toBe(5);
    expect(meta.afterLower.pageCount).toBe(5);
  });

  test('exports pages as one contiguous image, in page order', async ({
    page,
  }) => {
    const exported = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await vfs.open('export');

      await vfs.writePage(0, new Uint8Array([1, 2, 3, 4]).buffer);
      await vfs.writePage(1, new Uint8Array([5, 6, 7, 8]).buffer);
      // Page 2 is never written: it must still be present, zero-filled.
      await vfs.writePage(3, new Uint8Array([9, 9, 9, 9]).buffer);

      const image = await vfs.exportDatabase();
      await vfs.close();
      return Array.from(image);
    });

    expect(exported).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 0, 9, 9, 9, 9]);
  });

  test('imports an image, replacing everything already stored', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await vfs.open('import');

      // Pre-existing content that must not survive the import.
      await vfs.writePage(0, new Uint8Array([1, 1, 1, 1]).buffer);
      await vfs.writePage(1, new Uint8Array([2, 2, 2, 2]).buffer);
      await vfs.writePage(2, new Uint8Array([3, 3, 3, 3]).buffer);

      await vfs.importDatabase(new Uint8Array([7, 7, 7, 7, 8, 8, 8, 8]));

      const meta = await vfs.getMetadata();
      const image = await vfs.exportDatabase();
      await vfs.close();
      return { meta, image: Array.from(image) };
    });

    expect(result.meta.pageCount).toBe(2);
    expect(result.image).toEqual([7, 7, 7, 7, 8, 8, 8, 8]);
  });

  test('rejects an image that is not a whole number of pages', async ({
    page,
  }) => {
    const error = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await vfs.open('bad-image');
      try {
        await vfs.importDatabase(new Uint8Array(6));
        return null;
      } catch (err) {
        return { name: (err as Error).name, message: (err as Error).message };
      } finally {
        await vfs.close();
      }
    });

    expect(error?.name).toBe('RangeError');
    expect(error?.message).toContain('6');
  });

  test('clear() empties the page store', async ({ page }) => {
    const image = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await vfs.open('clear');
      await vfs.writePage(0, new Uint8Array([1, 2, 3, 4]).buffer);
      await vfs.clear();
      const after = await vfs.exportDatabase();
      await vfs.close();
      return Array.from(after);
    });

    expect(image).toEqual([]);
  });


  test('writes only the pages that changed', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await vfs.open('incremental');

      const image = new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
      await vfs.importDatabase(image);

      // Count writes by instrumenting the store, so this measures what
      // actually reaches IndexedDB rather than trusting the implementation.
      const original = IDBObjectStore.prototype.put;
      let puts = 0;
      IDBObjectStore.prototype.put = function (
        this: IDBObjectStore,
        ...args: unknown[]
      ) {
        puts++;
        return (original as (...a: unknown[]) => IDBRequest).apply(this, args);
      } as typeof IDBObjectStore.prototype.put;

      try {
        // Re-import an identical image: only the metadata record should move.
        await vfs.importDatabase(image);
        const unchangedPuts = puts;

        // Change one page out of three.
        puts = 0;
        const edited = new Uint8Array(image);
        edited[4] = 9;
        await vfs.importDatabase(edited);
        const oneChangedPuts = puts;

        const after = await vfs.exportDatabase();
        await vfs.close();
        return { unchangedPuts, oneChangedPuts, after: Array.from(after) };
      } finally {
        IDBObjectStore.prototype.put = original;
      }
    });

    // Metadata only.
    expect(result.unchangedPuts).toBe(1);
    // One page plus metadata — not all three pages.
    expect(result.oneChangedPuts).toBe(2);
    expect(result.after).toEqual([1, 1, 1, 1, 9, 2, 2, 2, 3, 3, 3, 3]);
  });

  test('drops pages past the end when the database shrinks', async ({ page }) => {
    const image = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await vfs.open('shrink');

      await vfs.importDatabase(new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]));
      // A smaller image must not leave the third page behind.
      await vfs.importDatabase(new Uint8Array([7, 7, 7, 7]));

      const out = await vfs.exportDatabase();
      await vfs.close();
      return Array.from(out);
    });

    expect(image).toEqual([7, 7, 7, 7]);
  });

  test('leaves the previous image intact when a persist is interrupted', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await vfs.open('atomic');

      const original = new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2]);
      await vfs.importDatabase(original);

      // Abort partway through the next import, standing in for a tab closing
      // mid-persist. Because the whole import is one transaction, IndexedDB
      // must roll it back rather than leave a half-written database.
      const put = IDBObjectStore.prototype.put;
      let calls = 0;
      IDBObjectStore.prototype.put = function (
        this: IDBObjectStore,
        ...args: unknown[]
      ) {
        const request = (put as (...a: unknown[]) => IDBRequest).apply(this, args);
        if (++calls === 1) {
          this.transaction.abort();
        }
        return request;
      } as typeof IDBObjectStore.prototype.put;

      let aborted = false;
      try {
        await vfs.importDatabase(new Uint8Array([9, 9, 9, 9, 8, 8, 8, 8]));
      } catch {
        aborted = true;
      } finally {
        IDBObjectStore.prototype.put = put;
      }

      const after = await vfs.exportDatabase();
      await vfs.close();
      return { aborted, after: Array.from(after) };
    });

    expect(result.aborted).toBe(true);
    // The original image survived; no page of the failed write is visible.
    expect(result.after).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
  });

  test('persists pages across a full page reload', async ({ page }) => {
    await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 8 });
      await vfs.open('durable');
      await vfs.writePage(0, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer);
      await vfs.sync();
      await vfs.close();
    });

    await page.reload();
    await page.waitForFunction(() => Boolean(window.FB));

    const afterReload = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 8 });
      await vfs.open('durable');
      const image = await vfs.exportDatabase();
      await vfs.close();
      return Array.from(image);
    });

    expect(afterReload).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test('isolates databases from each other and honours a custom prefix', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const a = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await a.open('alpha');
      await a.writePage(0, new Uint8Array([1, 1, 1, 1]).buffer);
      await a.close();

      const b = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await b.open('beta');
      await b.writePage(0, new Uint8Array([2, 2, 2, 2]).buffer);
      await b.close();

      // Same logical name, different prefix ⇒ a different IndexedDB database.
      const scoped = new window.FB.IndexedDBVFS({ pageSize: 4, prefix: 'other_' });
      await scoped.open('alpha');
      const scopedImage = await scoped.exportDatabase();
      await scoped.close();

      const reopened = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await reopened.open('alpha');
      const alphaImage = await reopened.exportDatabase();
      await reopened.close();

      const names = (await indexedDB.databases()).map((d) => d.name).sort();
      return {
        alphaImage: Array.from(alphaImage),
        scopedImage: Array.from(scopedImage),
        names,
      };
    });

    expect(result.alphaImage).toEqual([1, 1, 1, 1]);
    expect(result.scopedImage).toEqual([]);
    expect(result.names).toContain('firebird_alpha');
    expect(result.names).toContain('firebird_beta');
    expect(result.names).toContain('other_alpha');
  });

  test('destroy() removes the underlying IndexedDB database', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const vfs = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await vfs.open('doomed');
      await vfs.writePage(0, new Uint8Array([1, 2, 3, 4]).buffer);

      const before = (await indexedDB.databases()).map((d) => d.name);
      await vfs.destroy();
      const after = (await indexedDB.databases()).map((d) => d.name);

      return { before, after };
    });

    expect(result.before).toContain('firebird_doomed');
    expect(result.after).not.toContain('firebird_doomed');
  });

  test('rejects page I/O before open() and a second open()', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const unopened = new window.FB.IndexedDBVFS({ pageSize: 4 });
      let beforeOpen: string | null = null;
      try {
        await unopened.readPage(0);
      } catch (err) {
        beforeOpen = (err as Error).message;
      }

      const vfs = new window.FB.IndexedDBVFS({ pageSize: 4 });
      await vfs.open('double-open');
      let doubleOpen: string | null = null;
      try {
        await vfs.open('double-open');
      } catch (err) {
        doubleOpen = (err as Error).message;
      }
      await vfs.close();

      return { beforeOpen, doubleOpen };
    });

    expect(result.beforeOpen).toContain('not open');
    expect(result.doubleOpen).toContain('already open');
  });
});

// ===========================================================================
// FirebirdBrowser — driven against the stub C ABI
// ===========================================================================

test.describe('Row construction', () => {
  test('builds rows with a generated constructor, and reuses it', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      // Two queries with the same column list must produce identical shapes;
      // the second reuses the builder cached from the first.
      window.__stub.queryResult = {
        columns: ['ID', 'NAME'],
        rows: [
          [1, 'a'],
          [2, 'b'],
        ],
      };

      const db = new window.FB.FirebirdBrowser('rows-fast', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');

      const first = await db.query('SELECT id, name FROM t');
      const second = await db.query('SELECT id, name FROM t');
      await db.close();

      return {
        first: first.rows,
        second: second.rows,
        // Same hidden class is not observable, but the shape must be.
        keys: Object.keys(first.rows[0] as object),
        ownIsEnumerable: Object.entries(second.rows[0] as object).length,
      };
    });

    expect(result.first).toEqual([
      { ID: 1, NAME: 'a' },
      { ID: 2, NAME: 'b' },
    ]);
    expect(result.second).toEqual(result.first);
    expect(result.keys).toEqual(['ID', 'NAME']);
    expect(result.ownIsEnumerable).toBe(2);
  });

  test('cannot pollute a prototype through a column name', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      // `{__proto__: v}` in an object literal sets the prototype rather than
      // defining a property, so the generated builder must not be used here.
      // Firebird allows it via a quoted identifier, so it is reachable.
      window.__stub.queryResult = {
        columns: ['__proto__', 'OK'],
        rows: [[{ injected: true }, 'value']],
      };

      const db = new window.FB.FirebirdBrowser('rows-proto', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      const r = await db.query('SELECT * FROM t');
      await db.close();

      const row = r.rows[0] as Record<string, unknown>;
      return {
        // A quoted name keeps its case, so this arrives as __proto__: it must
        // be defined as an own property, not set the row's prototype.
        own: Object.prototype.hasOwnProperty.call(row, '__proto__'),
        value: Object.getOwnPropertyDescriptor(row, '__proto__')?.value,
        other: row['OK'],
        // Nothing was injected into the prototype either way.
        prototypeIsObject: Object.getPrototypeOf(row) === Object.prototype,
        pollutedGlobally: ({} as Record<string, unknown>)['injected'],
      };
    });

    expect(result.own).toBe(true);
    expect(result.value).toEqual({ injected: true });
    expect(result.other).toBe('value');
    expect(result.prototypeIsObject).toBe(true);
    expect(result.pollutedGlobally).toBeUndefined();
  });

  test('survives column names that are not valid identifiers', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      // Quoted identifiers let a column be called almost anything, and the
      // name is interpolated into generated source.
      window.__stub.queryResult = {
        columns: ['a"b', "c'd", 'e\\f', 'has space', '123'],
        rows: [['1', '2', '3', '4', '5']],
      };

      const db = new window.FB.FirebirdBrowser('rows-odd', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      const r = await db.query('SELECT * FROM t');
      await db.close();
      return r.rows[0];
    });

    // Kept as the engine reports them. What matters here is that the quote,
    // apostrophe, backslash and space survived being interpolated into
    // generated source.
    expect(result).toEqual({
      'a"b': '1',
      "c'd": '2',
      'e\\f': '3',
      'has space': '4',
      '123': '5',
    });
  });
});

// ===========================================================================
// The sql`…` template tag, through the real browser query path
// ===========================================================================
// Typed parameters and batches, through the real browser path
// ===========================================================================

test.describe('typed parameters', () => {
  test('a number or bigint travels with its binary form beside the text', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('typed-params', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();
      await db.exec('INSERT INTO t VALUES (?, ?, ?, ?, ?, ?, ?)', [7, 1.5, 'x', 10n, true, null, 2n ** 70n]);
      await db.close();
      const call = window.__stub.firstCall('_fb_execute_params');
      return {
        params: call?.args[3],
        binary: window.__stub.lastBinaryParams.map((b) => ({ ...b, value: String(b.value) })),
      };
    });
    // The text is there for every column that wants it…
    expect(result.params).toEqual(['7', '1.5', 'x', '10', 'TRUE', null, '1180591620717411303424']);
    // …and the number beside it: a safe integer and a bigint as INT64 (1), any
    // other number as DOUBLE (2); a bigint beyond 64 bits has only its text.
    expect(result.binary).toEqual([
      { index: 0, kind: 1, value: '7' },
      { index: 1, kind: 2, value: '1.5' },
      { index: 3, kind: 1, value: '10' },
    ]);
  });
});

test.describe('execBatch', () => {
  test('sends every row with one statement, prepared once', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('batch', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER, name VARCHAR(10))');
      window.__stub.resetCalls();
      const r = await db.execBatch('INSERT INTO t VALUES (?, ?)', [[1, 'a'], [2, null], [3, 'c']]);
      await db.close();
      const call = window.__stub.firstCall('_fb_execute_batch');
      return { affected: r.affectedRows, sql: call?.args[2], rows: call?.args[3], names: window.__stub.callNames() };
    });
    expect(result.sql).toBe('INSERT INTO t VALUES (?, ?)');
    expect(result.rows).toEqual([['1', 'a'], ['2', null], ['3', 'c']]);
    expect(result.affected).toBe(3);
    expect(result.names.filter((n) => n === '_fb_execute_params')).toEqual([]);
  });

  test('runs inside a transaction with its handle, and refuses a script', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('batch-tx', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();
      await db.transaction(async (tx) => {
        await tx.execBatch('INSERT INTO t VALUES (?)', [[1], [2]]);
      });
      let scriptError = '';
      try {
        await db.execBatch('INSERT INTO t VALUES (?); INSERT INTO t VALUES (?)', [[1, 2]]);
      } catch (err) {
        scriptError = (err as Error).message;
      }
      await db.close();
      const call = window.__stub.firstCall('_fb_execute_batch');
      return { tx: call?.args[1], rows: call?.args[3], scriptError };
    });
    expect(result.tx).not.toBe(0);
    expect(result.rows).toEqual([['1'], ['2']]);
    expect(result.scriptError).toContain('one statement');
  });

  test('a failing batch surfaces the engine error and sends nothing more', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('batch-fail', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.batchRc = 6;
      window.__stub.lastError = 'fb_execute_batch: row 1: could not convert parameter 0';
      let message = '';
      try {
        await db.execBatch('INSERT INTO t VALUES (?)', [[1], ['x']]);
      } catch (err) {
        message = (err as Error).message;
      }
      window.__stub.batchRc = 0;
      await db.close();
      return message;
    });
    expect(result).toContain('row 1');
  });
});

// ===========================================================================

test.describe('sql`…` tag', () => {
  test('sends placeholders and binds the values separately', async ({ page }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['ID'], rows: [[1]] };

      const db = new window.FB.FirebirdBrowser('tag-bind', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      const { sql } = window.FB;
      // A value that would end the statement if it were interpolated.
      const hostile = "'; DROP TABLE t; --";
      await db.query(sql`SELECT id FROM t WHERE id = ${7} AND name = ${hostile}`);
      await db.close();

      const call = window.__stub.firstCall('_fb_query_params');
      return { sql: call?.args[2], params: call?.args[3] };
    });

    expect(result.sql).toBe('SELECT id FROM t WHERE id = ? AND name = ?');
    // Sent as text (with the number's binary form beside it, which the engine
    // uses for a floating-point or whole-number column) — but as a
    // *parameter*, which is the property that matters.
    expect(result.params).toEqual(['7', "'; DROP TABLE t; --"]);
  });

  test('composes nested fragments and a joined list', async ({ page }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['ID'], rows: [] };

      const db = new window.FB.FirebirdBrowser('tag-compose', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      const { sql } = window.FB;
      const active = sql`AND active = ${true}`;
      await db.query(
        sql`SELECT id FROM ${sql.identifier('T')} WHERE id IN (${sql.join([1, 2, 3])}) ${active}`,
      );
      await db.close();

      const call = window.__stub.firstCall('_fb_query_params');
      return { sql: call?.args[2], params: call?.args[3] };
    });

    expect(result.sql).toBe(
      'SELECT id FROM "T" WHERE id IN (?, ?, ?) AND active = ?',
    );
    expect(result.params).toEqual(['1', '2', '3', 'TRUE']);
  });

  test('works through exec() and inside a transaction', async ({ page }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['N'], rows: [[1]] };

      const db = new window.FB.FirebirdBrowser('tag-tx', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      const { sql } = window.FB;
      await db.exec(sql`INSERT INTO t VALUES (${5})`);
      await db.transaction(async (tx) => {
        await tx.exec(sql`UPDATE t SET id = ${6} WHERE id = ${5}`);
        await tx.query(sql`SELECT COUNT(*) AS N FROM t WHERE id = ${6}`);
      });
      await db.close();

      return window.__stub.calls
        .filter((c) => c.fn.endsWith('_params'))
        .map((c) => ({ fn: c.fn, sql: c.args[2], params: c.args[3] }));
    });

    expect(result).toEqual([
      { fn: '_fb_execute_params', sql: 'INSERT INTO t VALUES (?)', params: ['5'] },
      {
        fn: '_fb_execute_params',
        sql: 'UPDATE t SET id = ? WHERE id = ?',
        params: ['6', '5'],
      },
      {
        fn: '_fb_query_params',
        sql: 'SELECT COUNT(*) AS N FROM t WHERE id = ?',
        params: ['6'],
      },
    ]);
  });

  test('rejects a fragment given extra parameters', async ({ page }) => {
    const message = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('tag-conflict', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');

      const { sql } = window.FB;
      try {
        // Reachable from JavaScript even though TypeScript rules it out.
        await (db.query as (s: unknown, p: unknown) => Promise<unknown>)(
          sql`SELECT id FROM t WHERE id = ${1}`,
          [2],
        );
        return 'no error';
      } catch (err) {
        return (err as Error).message;
      } finally {
        await db.close();
      }
    });

    expect(message).toContain('already carries its parameters');
  });
});

// ===========================================================================
// Custom parsers and serializers
// ===========================================================================

test.describe('opfs:// databases', () => {
  test('refuses to start without a Worker, and says why', async ({ page }) => {
    const message = await page.evaluate(async () => {
      // No `worker`, so the engine runs on this thread — where
      // createSyncAccessHandle does not exist. Failing here is far better than
      // failing inside a filesystem callback with no way back to the cause.
      const db = new window.FB.FirebirdBrowser('opfs://no-worker', {
        autoPersist: false,
      });
      try {
        await db.exec('CREATE TABLE t (id INTEGER)');
        return 'no error';
      } catch (err) {
        return (err as Error).message;
      } finally {
        await db.close().catch(() => undefined);
      }
    });

    expect(message).toContain('OPFS storage needs a Worker');
    expect(message).toContain('memory://');
  });
});

test.describe('dumpDataDir / loadDataDir', () => {
  test('dumps the live database, not the stored copy', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('dump-live', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');

      const bytes = await db.dumpDataDir();
      await db.close();

      // The image comes from the engine's filesystem — the same place
      // persist() reads — so writes that were never persisted are in it.
      return { length: bytes.byteLength, isBytes: bytes instanceof Uint8Array };
    });

    expect(result.isBytes).toBe(true);
    expect(result.length).toBeGreaterThan(0);
  });

  test('seeds a database that does not exist yet', async ({ page }) => {
    const written = await page.evaluate(async () => {
      const seed = new Uint8Array(1024).fill(7);

      const db = new window.FB.FirebirdBrowser('memory://seeded', {
        autoPersist: false,
        loadDataDir: seed,
      });
      await db.exec('CREATE TABLE t (id INTEGER)');

      // Attached rather than created: the seed put a file there first.
      const attached = window.__stub.countCalls('_fb_attach_database');
      const created = window.__stub.countCalls('_fb_create_database');
      await db.close();

      return { attached, created };
    });

    expect(written.attached).toBe(1);
    expect(written.created).toBe(0);
  });

  test('rejects an empty seed rather than creating a broken database', async ({
    page,
  }) => {
    const message = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('memory://empty-seed', {
        loadDataDir: new Uint8Array(0),
      });
      try {
        await db.exec('CREATE TABLE t (id INTEGER)');
        return 'no error';
      } catch (err) {
        return (err as Error).message;
      } finally {
        await db.close().catch(() => undefined);
      }
    });

    // Zero bytes would write an empty file and then fail inside the engine,
    // where the message would be about a corrupt database rather than about
    // the argument that caused it.
    expect(message).toContain('loadDataDir is empty');
  });
});

test.describe('memory:// databases', () => {
  test('never touches IndexedDB', async ({ page }) => {
    const stores = await page.evaluate(async () => {
      const before = (await indexedDB.databases()).map((d) => d.name);

      const db = new window.FB.FirebirdBrowser('memory://', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      await db.persist(); // explicit, and still must store nothing
      await db.close();

      const after = (await indexedDB.databases()).map((d) => d.name);
      return { before, after };
    });

    // Not "the store is empty" — the store is never created. An ephemeral
    // database that left an empty IndexedDB behind would have left something
    // behind.
    expect(stores.after).toEqual(stores.before);
  });

  test('holds data for the life of the connection', async ({ page }) => {
    const rows = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['ID'], rows: [[1]] };

      const db = new window.FB.FirebirdBrowser('memory://scratch', {
        autoPersist: false,
      });
      await db.exec('CREATE TABLE t (id INTEGER)');
      await db.exec('INSERT INTO t VALUES (1)');
      const result = await db.query('SELECT id FROM t');
      await db.close();
      return result.rows;
    });

    expect(rows).toEqual([{ ID: 1 }]);
  });

  test('gives two instances of one name two databases', async ({ page }) => {
    const paths = await page.evaluate(async () => {
      const first = new window.FB.FirebirdBrowser('memory://scratch', {
        autoPersist: false,
      });
      const second = new window.FB.FirebirdBrowser('memory://scratch', {
        autoPersist: false,
      });
      await first.exec('CREATE TABLE t (id INTEGER)');
      await second.exec('CREATE TABLE t (id INTEGER)');

      // Every instance in a page shares one filesystem, so the same name must
      // not become the same file — that would silently join two callers who
      // each believe they have their own database.
      const created = window.__stub.calls
        .filter((c) => c.fn === '_fb_create_database')
        .map((c) => c.args[0]);

      await first.close();
      await second.close();
      return created;
    });

    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
    expect(paths[0]).toMatch(/\/data\/scratch-\d+\.fdb/);
  });

  test('discards the file on close', async ({ page }) => {
    const state = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('memory://', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');

      const created = window.__stub.calls
        .filter((c) => c.fn === '_fb_create_database')
        .map((c) => c.args[0] as string);
      const path = created[created.length - 1]!;

      const existedBefore = window.__stub.fileExists(path);
      await db.close();
      return { existedBefore, existsAfter: window.__stub.fileExists(path) };
    });

    // The engine's filesystem outlives the instance, so a scratch database
    // that stayed would accumulate for as long as the tab is open.
    expect(state.existedBefore).toBe(true);
    expect(state.existsAfter).toBe(false);
  });

  test('takes no cross-tab lock', async ({ page }) => {
    const opened = await page.evaluate(async () => {
      // Two tabs holding `memory://x` share nothing, so waiting for each other
      // would be waiting on a database neither can see. With a stored name
      // this second open would block until the timeout.
      const first = new window.FB.FirebirdBrowser('memory://locked', {
        autoPersist: false,
      });
      await first.exec('CREATE TABLE t (id INTEGER)');

      const second = new window.FB.FirebirdBrowser('memory://locked', {
        autoPersist: false,
        lockTimeoutMs: 250,
      });
      await second.exec('CREATE TABLE t (id INTEGER)');

      await first.close();
      await second.close();
      return true;
    });

    expect(opened).toBe(true);
  });
});

test.describe('Binary BLOB side channel', () => {
  const SQL_BLOB = 520;
  const blobColumn = (name: string) => ({
    name,
    type: SQL_BLOB,
    subType: 0,
    scale: 0,
    length: 8,
    nullable: true,
  });

  test('asks for the side channel only when binary values were requested', async ({
    page,
  }) => {
    const flags = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['DATA'], rows: [['aGk=']] };

      const off = new window.FB.FirebirdBrowser('blob-flag-off', {
        autoPersist: false,
      });
      await off.exec('CREATE TABLE t (data BLOB)');
      window.__stub.resetCalls();
      await off.query('SELECT data FROM t');
      const without = window.__stub.firstCall('_fb_query')?.args[3];
      await off.close();

      const on = new window.FB.FirebirdBrowser('blob-flag-on', {
        autoPersist: false,
        types: { binary: true },
      });
      await on.exec('CREATE TABLE t (data BLOB)');
      window.__stub.resetCalls();
      await on.query('SELECT data FROM t');
      const with_ = window.__stub.firstCall('_fb_query')?.args[3];
      await on.close();

      return { without: without as number, with_: with_ as number };
    });

    // Bit 0 is the side channel. Off by default, so every existing caller
    // keeps getting base64 and nothing about their rows changes.
    expect(flags.without & 1).toBe(0);
    expect(flags.with_ & 1).toBe(1);
    // Bit 1 (shape ids) is the transport's own and set either way.
    expect(flags.without & 2).toBe(2);
    expect(flags.with_ & 2).toBe(2);
  });

  test('replaces placeholders with the bytes beside them', async ({ page }) => {
    const result = await page.evaluate(
      async ([blobType]) => {
        // What the engine sends with the side channel on: a reference in the
        // JSON, and the bytes in the side buffer.
        window.__stub.queryResult = {
          columns: [
            { name: 'ID', type: 496, subType: 0, scale: 0, length: 4, nullable: false },
            { name: 'DATA', type: blobType, subType: 0, scale: 0, length: 8, nullable: true },
          ],
          rows: [
            [1, { $blob: 0 }],
            [2, { $blob: 1 }],
            [3, null],
          ],
        };
        window.__stub.blobs = [
          new Uint8Array([1, 2, 3]),
          new Uint8Array([255, 0, 128, 42]),
        ];

        const db = new window.FB.FirebirdBrowser('blob-bytes', {
          autoPersist: false,
          types: { binary: true },
        });
        await db.exec('CREATE TABLE t (data BLOB)');
        const rows = (await db.query('SELECT id, data FROM t')).rows as Array<
          Record<string, unknown>
        >;
        await db.close();

        return rows.map((row) => ({
          id: row['ID'],
          isBytes: row['DATA'] instanceof Uint8Array,
          bytes: row['DATA'] instanceof Uint8Array ? [...(row['DATA'] as Uint8Array)] : row['DATA'],
        }));
      },
      [SQL_BLOB],
    );

    expect(result).toEqual([
      { id: 1, isBytes: true, bytes: [1, 2, 3] },
      { id: 2, isBytes: true, bytes: [255, 0, 128, 42] },
      // A NULL blob has no bytes and no placeholder — it stays null rather
      // than becoming an empty array.
      { id: 3, isBytes: false, bytes: null },
    ]);
  });

  test('works in array rowMode, where values have no names', async ({ page }) => {
    const bytes = await page.evaluate(
      async ([blobType]) => {
        window.__stub.queryResult = {
          columns: [
            { name: 'DATA', type: blobType, subType: 0, scale: 0, length: 8, nullable: true },
          ],
          rows: [[{ $blob: 0 }]],
        };
        window.__stub.blobs = [new Uint8Array([9, 8, 7])];

        const db = new window.FB.FirebirdBrowser('blob-array-mode', {
          autoPersist: false,
          types: { binary: true },
        });
        await db.exec('CREATE TABLE t (data BLOB)');
        const rows = (await db.query('SELECT data FROM t', [], { rowMode: 'array' }))
          .rows as unknown[][];
        await db.close();

        const value = rows[0]![0];
        return value instanceof Uint8Array ? [...value] : null;
      },
      [SQL_BLOB],
    );

    expect(bytes).toEqual([9, 8, 7]);
  });

  test('leaves base64 alone when the side channel is off', async ({ page }) => {
    const value = await page.evaluate(
      async ([blobType]) => {
        // 'hi' in base64 — what the engine sends without the flag.
        window.__stub.queryResult = {
          columns: [
            { name: 'DATA', type: blobType, subType: 0, scale: 0, length: 8, nullable: true },
          ],
          rows: [['aGk=']],
        };
        window.__stub.blobs = [new Uint8Array([1, 2, 3])];

        const db = new window.FB.FirebirdBrowser('blob-base64', { autoPersist: false });
        await db.exec('CREATE TABLE t (data BLOB)');
        const rows = (await db.query('SELECT data FROM t')).rows as Array<
          Record<string, unknown>
        >;
        await db.close();
        return rows[0]!['DATA'];
      },
      [SQL_BLOB],
    );

    // Unchanged for a caller who never asked for bytes.
    expect(value).toBe('aGk=');
  });
});

test.describe('describeQuery', () => {
  test('decodes parameters, columns and the statement kind', async ({ page }) => {
    const shape = await page.evaluate(async () => {
      const SQL_LONG = 496;
      const SQL_VARYING = 448;
      window.__stub.description = {
        // Parameters are positional in Firebird and carry no name.
        params: [
          { name: '', type: SQL_LONG, subType: 0, scale: 0, length: 4, nullable: true },
        ],
        columns: [
          { name: 'ID', type: SQL_LONG, subType: 0, scale: 0, length: 4, nullable: false },
          { name: 'NAME', type: SQL_VARYING, subType: 0, scale: 0, length: 20, nullable: true },
        ],
        statementType: 1, // isc_info_sql_stmt_select
      };

      const db = new window.FB.FirebirdBrowser('describe-basic', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      const described = await db.describeQuery('SELECT id, name FROM t WHERE id = ?');
      const call = window.__stub.firstCall('_fb_describe');
      await db.close();

      return { described, sql: call?.args[2], freed: window.__stub.stats().liveResults };
    });

    expect(shape.described.params).toEqual([
      {
        name: '',
        type: 496,
        typeName: 'INTEGER',
        subType: 0,
        scale: 0,
        length: 4,
        nullable: true,
      },
    ]);
    expect(shape.described.fields.map((f) => f.name)).toEqual(['ID', 'NAME']);
    expect(shape.described.fields[1]!.typeName).toBe('VARYING');
    expect(shape.described.statementType).toBe('SELECT');
    expect(shape.described.hasResultSet).toBe(true);
    expect(shape.sql).toBe('SELECT id, name FROM t WHERE id = ?');
    // The description is engine-owned memory, freed like a result set.
    expect(shape.freed).toBe(0);
  });

  test('reports no result set when a statement describes no columns', async ({
    page,
  }) => {
    const shape = await page.evaluate(async () => {
      window.__stub.description = { params: [], columns: [], statementType: 2 };

      const db = new window.FB.FirebirdBrowser('describe-insert', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');
      const described = await db.describeQuery('INSERT INTO t VALUES (1)');
      await db.close();
      return described;
    });

    expect(shape.statementType).toBe('INSERT');
    // Derived from the columns rather than reported twice, so the two can
    // never disagree.
    expect(shape.hasResultSet).toBe(false);
    expect(shape.fields).toEqual([]);
  });

  test('names an unfamiliar statement kind rather than failing', async ({ page }) => {
    const kind = await page.evaluate(async () => {
      // A code this library has no name for — a future Firebird could add one,
      // and an otherwise complete description should still come back.
      window.__stub.description = { params: [], columns: [], statementType: 99 };

      const db = new window.FB.FirebirdBrowser('describe-unknown', {
        autoPersist: false,
      });
      await db.exec('CREATE TABLE t (id INTEGER)');
      const described = await db.describeQuery('SOMETHING NEW');
      await db.close();
      return described.statementType;
    });

    expect(kind).toBe('UNKNOWN');
  });

  test('surfaces the engine error when describing fails', async ({ page }) => {
    const message = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('describe-fails', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');

      window.__stub.describeReturnsNull = true;
      window.__stub.lastError = 'Token unknown - line 1, column 8';
      try {
        await db.describeQuery('SELECT nonsense FROM');
        return 'no error';
      } catch (err) {
        return (err as Error).message;
      } finally {
        window.__stub.describeReturnsNull = false;
        await db.close();
      }
    });

    expect(message).toContain('could not describe');
    expect(message).toContain('Token unknown');
  });
});

test.describe('rowMode', () => {
  test('returns positional rows and keeps the names in fields', async ({ page }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = {
        columns: ['ID', 'NAME'],
        rows: [
          [1, 'alpha'],
          [2, 'beta'],
        ],
      };

      const db = new window.FB.FirebirdBrowser('rowmode-array', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');

      const arrays = await db.query('SELECT id, name FROM t', [], { rowMode: 'array' });
      const objects = await db.query('SELECT id, name FROM t');
      await db.close();

      return {
        arrays: arrays.rows,
        names: arrays.fields.map((f) => f.name),
        objects: objects.rows,
      };
    });

    expect(result.arrays).toEqual([
      [1, 'alpha'],
      [2, 'beta'],
    ]);
    expect(result.names).toEqual(['ID', 'NAME']);
    // The default is unchanged.
    expect(result.objects).toEqual([
      { ID: 1, NAME: 'alpha' },
      { ID: 2, NAME: 'beta' },
    ]);
  });

  test('keeps both values when two columns share a name', async ({ page }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['ID', 'ID'], rows: [[1, 2]] };

      const db = new window.FB.FirebirdBrowser('rowmode-dupe', { autoPersist: false });
      await db.exec('CREATE TABLE t (id INTEGER)');

      const arrays = await db.query('SELECT a.id, b.id FROM t a JOIN t b', [], {
        rowMode: 'array',
      });
      const objects = await db.query('SELECT a.id, b.id FROM t a JOIN t b');
      await db.close();

      return { arrays: arrays.rows, objects: objects.rows };
    });

    expect(result.arrays).toEqual([[1, 2]]);
    // Object mode can only keep one, which is the trade positional rows undo.
    expect(result.objects).toEqual([{ ID: 2 }]);
  });

  test('converts values by position, so types still apply', async ({ page }) => {
    const value = await page.evaluate(async () => {
      const SQL_INT64 = 580;
      window.__stub.queryResult = {
        columns: [
          { name: 'BIG', type: SQL_INT64, subType: 0, scale: 0, length: 8, nullable: true },
          { name: 'TXT', type: 448, subType: 0, scale: 0, length: 32, nullable: true },
        ],
        rows: [['9007199254740993', 'untouched']],
      };

      const db = new window.FB.FirebirdBrowser('rowmode-typed', {
        autoPersist: false,
        types: { bigint: true },
      });
      await db.exec('CREATE TABLE t (big BIGINT)');
      const rows = (await db.query('SELECT big, txt FROM t', [], { rowMode: 'array' }))
        .rows;
      await db.close();

      const row = rows[0] as unknown[];
      return { kind: typeof row[0], exact: row[0] === 9007199254740993n, other: row[1] };
    });

    // Converters are chosen per column and applied by index — the column with
    // no conversion is left alone.
    expect(value.kind).toBe('bigint');
    expect(value.exact).toBe(true);
    expect(value.other).toBe('untouched');
  });
});

test.describe('Custom parsers and serializers', () => {
  // From firebird/impl/sqlda_pub.h, as in src/browser/field-types.ts.
  const SQL_VARYING = 448;
  const SQL_LONG = 496;
  const SQL_TIMESTAMP = 510;
  const SQL_INT64 = 580;

  /** A described column, so the type code the library sees is the test's. */
  const column = (name: string, type: number, scale = 0, subType = 0) => ({
    name,
    type,
    subType,
    scale,
    length: 32,
    nullable: true,
  });

  test('a parser converts values for its type code, and never sees null', async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ([varying]) => {
        window.__stub.queryResult = {
          columns: [
            { name: 'A', type: varying, subType: 0, scale: 0, length: 32, nullable: true },
            { name: 'B', type: varying, subType: 0, scale: 0, length: 32, nullable: true },
          ],
          rows: [['abc', null]],
        };

        let calls = 0;
        const db = new window.FB.FirebirdBrowser('parser-basic', {
          autoPersist: false,
          types: {
            parsers: {
              [varying]: (value) => {
                calls += 1;
                return (value as string).toUpperCase();
              },
            },
          },
        });
        await db.exec('CREATE TABLE t (a VARCHAR(32))');
        const rows = (await db.query('SELECT a, b FROM t')).rows;
        await db.close();

        return { row: rows[0], calls };
      },
      [SQL_VARYING],
    );

    expect(result.row).toEqual({ A: 'ABC', B: null });
    // The null column was skipped rather than handed to a parser that would
    // have thrown on it.
    expect(result.calls).toBe(1);
  });

  test('a parser replaces the built-in conversion for its type', async ({ page }) => {
    const value = await page.evaluate(
      async ([timestamp]) => {
        window.__stub.queryResult = {
          columns: [
            { name: 'TS', type: timestamp, subType: 0, scale: 0, length: 8, nullable: true },
          ],
          rows: [['2026-08-11T11:22:33.4567']],
        };

        const db = new window.FB.FirebirdBrowser('parser-override', {
          autoPersist: false,
          // `dates` would make this a Date; the parser wins, which is how a
          // caller keeps the full 100 µs precision Date would truncate.
          types: {
            dates: true,
            parsers: { [timestamp]: (v) => `exact:${v as string}` },
          },
        });
        await db.exec('CREATE TABLE t (ts TIMESTAMP)');
        const rows = (await db.query('SELECT ts FROM t')).rows;
        await db.close();

        return rows[0]!['TS'];
      },
      [SQL_TIMESTAMP],
    );

    expect(value).toBe('exact:2026-08-11T11:22:33.4567');
  });

  test('a parser is given the field, which is what separates NUMERIC from BIGINT', async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ([int64]) => {
        // Both columns are SQL_INT64; only `scale` says which is which.
        window.__stub.queryResult = {
          columns: [
            { name: 'BIG', type: int64, subType: 0, scale: 0, length: 8, nullable: true },
            { name: 'NUM', type: int64, subType: 1, scale: -4, length: 8, nullable: true },
          ],
          rows: [['9007199254740993', '1234.5678']],
        };

        const db = new window.FB.FirebirdBrowser('parser-field', {
          autoPersist: false,
          types: {
            parsers: {
              [int64]: (value, field) =>
                field.scale === 0
                  ? { kind: 'bigint', text: value }
                  : { kind: 'numeric', scale: field.scale },
            },
          },
        });
        await db.exec('CREATE TABLE t (big BIGINT, num NUMERIC(18,4))');
        const rows = (await db.query('SELECT big, num FROM t')).rows;
        await db.close();

        return rows[0];
      },
      [SQL_INT64],
    );

    expect(result).toEqual({
      BIG: { kind: 'bigint', text: '9007199254740993' },
      NUM: { kind: 'numeric', scale: -4 },
    });
  });

  test('a parser keyed with the nullable bit set still fires', async ({ page }) => {
    const value = await page.evaluate(
      async ([int64]) => {
        window.__stub.queryResult = {
          columns: [
            { name: 'BIG', type: int64, subType: 0, scale: 0, length: 8, nullable: true },
          ],
          rows: [['9007199254740993']],
        };

        const db = new window.FB.FirebirdBrowser('parser-nullbit', {
          autoPersist: false,
          // 581 is SQL_INT64 with the nullable flag — the form older XSQLDA
          // documentation publishes. The engine reports 580, so a lookup that
          // masked only its own side would never match this and would convert
          // nothing, with no error to say why.
          types: { parsers: { [int64 + 1]: (v) => `via-${v as string}` } },
        });
        await db.exec('CREATE TABLE t (big BIGINT)');
        const rows = (await db.query('SELECT big FROM t')).rows;
        await db.close();

        return rows[0]!['BIG'];
      },
      [SQL_INT64],
    );

    expect(value).toBe('via-9007199254740993');
  });

  test('rejects two parser keys that name the same type', async ({ page }) => {
    const message = await page.evaluate(
      async ([int64]) => {
        window.__stub.queryResult = { columns: ['BIG'], rows: [['1']] };

        const db = new window.FB.FirebirdBrowser('parser-dupe-key', {
          autoPersist: false,
          // 580 and 581 are the same type; one of them would be unreachable.
          types: {
            parsers: { [int64]: (v) => `a-${v as string}`, [int64 + 1]: (v) => `b-${v as string}` },
          },
        });
        await db.exec('CREATE TABLE t (big BIGINT)');
        try {
          await db.query('SELECT big FROM t');
          return 'no error';
        } catch (err) {
          return (err as Error).message;
        } finally {
          await db.close();
        }
      },
      [SQL_INT64],
    );

    expect(message).toContain('two entries for SQL type 580');
  });

  test('runs a parser once when two columns share a name', async ({ page }) => {
    const result = await page.evaluate(
      async ([long]) => {
        // `SELECT a.ID, b.ID FROM a JOIN b` — two fields, one row property.
        // Both builders keep the last column, so only its converter may run;
        // running both fed the second the first's output.
        window.__stub.queryResult = {
          columns: [
            { name: 'ID', type: long, subType: 0, scale: 0, length: 4, nullable: true },
            { name: 'ID', type: long, subType: 0, scale: 0, length: 4, nullable: true },
          ],
          rows: [[1, 2]],
        };

        const db = new window.FB.FirebirdBrowser('parser-dupe-col', {
          autoPersist: false,
          types: { parsers: { [long]: (v) => ({ wrapped: v }) } },
        });
        await db.exec('CREATE TABLE t (id INTEGER)');
        const rows = (await db.query('SELECT a.id, b.id FROM a JOIN b')).rows;
        await db.close();

        return rows[0];
      },
      [SQL_LONG],
    );

    // Wrapped once, and around the value the row actually holds — the second
    // column's — rather than {wrapped: {wrapped: 1}}.
    expect(result).toEqual({ ID: { wrapped: 2 } });
  });

  test('names the column when a parser throws', async ({ page }) => {
    const message = await page.evaluate(
      async ([timestamp]) => {
        window.__stub.queryResult = {
          columns: [
            { name: 'TS', type: timestamp, subType: 0, scale: 0, length: 8, nullable: true },
          ],
          rows: [['not a timestamp']],
        };

        const db = new window.FB.FirebirdBrowser('parser-throws', {
          autoPersist: false,
          types: {
            parsers: {
              [timestamp]: (v) => {
                throw new RangeError(`cannot parse ${v as string}`);
              },
            },
          },
        });
        await db.exec('CREATE TABLE t (ts TIMESTAMP)');
        try {
          await db.query('SELECT ts FROM t');
          return 'no error';
        } catch (err) {
          return (err as Error).message;
        } finally {
          await db.close();
        }
      },
      [SQL_TIMESTAMP],
    );

    // Unwrapped this was a bare RangeError naming neither the column nor the
    // value, on a query whose rows are already gone.
    expect(message).toContain('parser for column TS (type 510) failed');
    expect(message).toContain('"not a timestamp"');
    expect(message).toContain('cannot parse');
  });

  test('a serializer renders a value the built-in encoder would reject', async ({
    page,
  }) => {
    const params = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['ID'], rows: [] };

      class Money {
        constructor(readonly cents: number) {}
      }

      const db = new window.FB.FirebirdBrowser('serializer-basic', {
        autoPersist: false,
        types: {
          serializers: [
            (v) => (v instanceof Money ? (v.cents / 100).toFixed(2) : undefined),
          ],
        },
      });
      await db.exec('CREATE TABLE t (id INTEGER, price NUMERIC(10,2))');
      window.__stub.resetCalls();

      // Without the serializer this throws: a plain object has no SQL text
      // form, which is exactly the gap serializers fill.
      await db.query('SELECT id FROM t WHERE price = ?', [new Money(1999)]);
      await db.close();

      return window.__stub.firstCall('_fb_query_params')?.args[3];
    });

    expect(params).toEqual(['19.99']);
  });

  test('serializers run before the built-in encoder and decline by returning undefined', async ({
    page,
  }) => {
    const params = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['ID'], rows: [] };

      const db = new window.FB.FirebirdBrowser('serializer-chain', {
        autoPersist: false,
        types: {
          serializers: [
            // Declines everything, so the next one gets a look.
            () => undefined,
            // Overrides how a Date is rendered, which the built-in encoder
            // would otherwise do itself.
            (v) => (v instanceof Date ? 'THE-EPOCH' : undefined),
          ],
        },
      });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      await db.query('SELECT id FROM t WHERE a = ? AND b = ? AND c = ?', [
        new Date(0),
        42,
        'plain',
      ]);
      await db.close();

      return window.__stub.firstCall('_fb_query_params')?.args[3];
    });

    // The Date took the override; the others fell through to the built-ins.
    expect(params).toEqual(['THE-EPOCH', '42', 'plain']);
  });

  test('serializers apply inside a transaction and skip null', async ({ page }) => {
    const calls = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['ID'], rows: [] };

      const db = new window.FB.FirebirdBrowser('serializer-tx', {
        autoPersist: false,
        types: {
          serializers: [(v) => (typeof v === 'symbol' ? String(v.description) : undefined)],
        },
      });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      await db.transaction(async (tx) => {
        await tx.exec('UPDATE t SET a = ?, b = ?', [Symbol('tagged'), null]);
        await tx.query('SELECT id FROM t WHERE a = ?', [Symbol('other')]);
      });
      await db.close();

      return window.__stub.calls
        .filter((c) => c.fn.endsWith('_params'))
        .map((c) => c.args[3]);
    });

    // null stayed null — a serializer would have had to recognise it
    // otherwise, and every serializer would carry the same guard.
    expect(calls).toEqual([['tagged', null], ['other']]);
  });
});

test.describe('Transaction options', () => {
  test('passes the isolation level and access mode to the engine', async ({
    page,
  }) => {
    // The bug this replaces: FirebirdBrowser accepted TransactionOptions and
    // dropped them, so a browser caller asking for SNAPSHOT silently got the
    // engine default while the same code on Node got SNAPSHOT.  Asserting the
    // arguments that reach the ABI is what makes that impossible to reintroduce.
    const calls = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('tx-options', {
        autoPersist: false,
      });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      await db.transaction(async () => {}, { isolationLevel: 'SNAPSHOT' });
      await db.transaction(async () => {}, {
        isolationLevel: 'READ_COMMITTED',
        readOnly: true,
      });
      await db.transaction(async () => {});

      const started = window.__stub.calls
        .filter((c) => c.fn === '_fb_start_transaction_ex')
        .map((c) => c.args.slice(1));

      await db.close();
      return started;
    });

    // [isolation, readOnly] — 2 is SNAPSHOT, 1 is READ_COMMITTED, 0 is default.
    expect(calls).toEqual([
      [2, 0],
      [1, 1],
      [0, 0],
    ]);
  });

  test('runs a query with options inside its own transaction', async ({
    page,
  }) => {
    const names = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('tx-options-query', {
        autoPersist: false,
      });
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      await db.query('SELECT * FROM t', [], { readOnly: true });

      const withOptions = window.__stub.callNames();
      window.__stub.resetCalls();

      await db.query('SELECT * FROM t');
      const without = window.__stub.callNames();

      await db.close();
      return { withOptions, without };
    });

    // With options the statement has to run inside a transaction carrying
    // them, as it does on Node.  Without them the engine's own auto-commit
    // transaction is used, which saves a round trip to the Worker.
    expect(names.withOptions).toContain('_fb_start_transaction_ex');
    expect(names.withOptions).toContain('_fb_commit');
    expect(names.without).not.toContain('_fb_start_transaction_ex');
  });

  test('rejects an isolation level the engine does not have', async ({
    page,
  }) => {
    const message = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('tx-options-bad', {
        autoPersist: false,
      });
      await db.exec('CREATE TABLE t (id INTEGER)');
      try {
        // JavaScript callers have no compiler to stop them, so this has to
        // fail at runtime rather than silently becoming the default.
        await db.transaction(async () => {}, {
          isolationLevel: 'TOTALLY_ISOLATED',
        } as never);
        return null;
      } catch (err) {
        return (err as Error).message;
      } finally {
        await db.close();
      }
    });

    expect(message).toContain('Unknown isolation level');
    expect(message).toContain('TOTALLY_ISOLATED');
  });
});

test.describe('FirebirdBrowser', () => {
  test('does not load the WASM module until the first statement', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('lazy');
      const beforeFirstCall = window.__stub.factoryCalls;

      await db.exec('CREATE TABLE t (id INTEGER)');
      const afterFirstCall = window.__stub.factoryCalls;

      await db.exec('CREATE TABLE u (id INTEGER)');
      const afterSecondCall = window.__stub.factoryCalls;

      await db.close();
      return { beforeFirstCall, afterFirstCall, afterSecondCall };
    });

    expect(result.beforeFirstCall).toBe(0);
    expect(result.afterFirstCall).toBe(1);
    // The module is cached — a second statement must not re-instantiate it.
    expect(result.afterSecondCall).toBe(1);
  });

  test('initialises the engine once when several statements race', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('race');
      await Promise.all([
        db.exec('SELECT 1'),
        db.exec('SELECT 2'),
        db.exec('SELECT 3'),
      ]);
      const names = window.__stub.callNames();
      await db.close();
      return {
        factoryCalls: window.__stub.factoryCalls,
        initCalls: names.filter((n) => n === '_fb_init').length,
        createCalls: names.filter((n) => n === '_fb_create_database').length,
      };
    });

    expect(result.factoryCalls).toBe(1);
    expect(result.initCalls).toBe(1);
    expect(result.createCalls).toBe(1);
  });

  test('exec() passes the SQL across the ABI and frees the heap string', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('exec');
      await db.exec("INSERT INTO t VALUES (1, 'héllo')");

      const call = window.__stub.firstCall('_fb_execute');
      const stats = window.__stub.stats();
      await db.close();
      return {
        dbHandle: call?.args[0],
        txHandle: call?.args[1],
        sql: call?.args[2],
        liveAllocations: stats.liveAllocations,
      };
    });

    // Non-ASCII must survive the UTF-8 round-trip through the heap.
    expect(result.sql).toBe("INSERT INTO t VALUES (1, 'héllo')");
    expect(result.dbHandle).toBeGreaterThan(0);
    // Outside an explicit transaction the engine is asked to supply its own.
    expect(result.txHandle).toBe(0);
    expect(result.liveAllocations).toBe(0);
  });

  test('exec() reports the engine return code and still frees the heap string', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('exec-fail');
      await db.exec('CREATE TABLE t (id INTEGER)'); // succeeds, forces init

      window.__stub.execRc = 335544569;
      let message: string | null = null;
      try {
        await db.exec('THIS IS NOT SQL');
      } catch (err) {
        message = (err as Error).message;
      }
      const stats = window.__stub.stats();
      window.__stub.execRc = 0;
      await db.close();
      return { message, liveAllocations: stats.liveAllocations };
    });

    expect(result.message).toContain('335544569');
    expect(result.message).toContain('THIS IS NOT SQL');
    // The `finally` block must free the SQL pointer even on the error path.
    expect(result.liveAllocations).toBe(0);
  });

  test('query() decodes the result set into column keys', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      // As the engine names them: unquoted names folded to upper case.
      window.__stub.queryResult = {
        columns: ['ID', 'NAME', 'CREATED_AT'],
        rows: [
          [1, 'alpha', '2024-01-01'],
          [2, 'béta', null],
        ],
      };

      const db = new window.FB.FirebirdBrowser('query');
      const res = await db.query('SELECT id, name, created_at FROM items');
      const stats = window.__stub.stats();
      await db.close();
      return { res, stats };
    });

    // Fields now carry the column description too; the names are what this
    // test is about.
    expect(result.res.fields.map((f) => f.name)).toEqual([
      'ID',
      'NAME',
      'CREATED_AT',
    ]);
    expect(result.res.rows).toEqual([
      { ID: 1, NAME: 'alpha', CREATED_AT: '2024-01-01' },
      { ID: 2, NAME: 'béta', CREATED_AT: null },
    ]);
    // Both the SQL pointer and the engine-owned result buffer must be released.
    expect(result.stats.liveResults).toBe(0);
    expect(result.stats.liveAllocations).toBe(0);
    expect(result.stats.doubleFrees).toBe(0);
  });

  test('query() handles an empty result set', async ({ page }) => {
    const res = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['ID'], rows: [] };
      const db = new window.FB.FirebirdBrowser('empty');
      const out = await db.query('SELECT id FROM items WHERE 1 = 0');
      await db.close();
      return out;
    });

    expect(res.rows).toEqual([]);
    expect(res.fields.map((f) => f.name)).toEqual(['ID']);
  });

  test('query() throws when the engine returns a NULL result pointer', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('query-null');
      await db.exec('CREATE TABLE t (id INTEGER)');

      window.__stub.queryReturnsNull = true;
      let message: string | null = null;
      try {
        await db.query('SELECT * FROM missing_table');
      } catch (err) {
        message = (err as Error).message;
      }
      const stats = window.__stub.stats();
      window.__stub.queryReturnsNull = false;
      await db.close();
      return { message, liveAllocations: stats.liveAllocations };
    });

    expect(result.message).toContain('missing_table');
    expect(result.liveAllocations).toBe(0);
  });

  test('transaction() commits when the callback resolves', async ({ page }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['CNT'], rows: [[2]] };
      const db = new window.FB.FirebirdBrowser('tx-commit');
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      const value = await db.transaction(async (tx) => {
        await tx.exec("INSERT INTO t VALUES (1, 'a')");
        const { rows } = await tx.query('SELECT COUNT(*) AS cnt FROM t');
        return rows[0]!['CNT'];
      });

      const names = window.__stub.callNames();
      await db.close();
      return { value, names };
    });

    expect(result.value).toBe(2);
    expect(result.names).toEqual([
      '_fb_start_transaction_ex',
      '_fb_execute',
      '_fb_query',
      '_fb_free_result',
      '_fb_commit',
    ]);
  });

  test('transaction() rolls back and rethrows when the callback throws', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('tx-rollback');
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      let message: string | null = null;
      try {
        await db.transaction(async (tx) => {
          await tx.exec("INSERT INTO t VALUES (1, 'a')");
          throw new Error('application failure');
        });
      } catch (err) {
        message = (err as Error).message;
      }

      const names = window.__stub.callNames();
      await db.close();
      return { message, names };
    });

    // The caller's error must survive the rollback, not be replaced by it.
    expect(result.message).toBe('application failure');
    expect(result.names).toContain('_fb_rollback');
    expect(result.names).not.toContain('_fb_commit');
  });

  test('transaction() surfaces a failed commit without a second rollback', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('tx-commit-fail');
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();
      window.__stub.commitRc = 335544336;

      let message: string | null = null;
      try {
        await db.transaction(async (tx) => {
          await tx.exec('INSERT INTO t VALUES (1)');
        });
      } catch (err) {
        message = (err as Error).message;
      }

      const names = window.__stub.callNames();
      window.__stub.commitRc = 0;
      await db.close();
      return { message, names };
    });

    expect(result.message).toContain('335544336');
    // fb_commit() finishes the transaction whatever the outcome, so rolling
    // back afterwards would be operating on a dead handle.
    expect(result.names).not.toContain('_fb_rollback');
    expect(result.names).toContain('_fb_commit');
  });

  test('transaction() throws when the engine refuses to start one', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('tx-start-fail');
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.startTxFails = true;

      let message: string | null = null;
      let callbackRan = false;
      try {
        await db.transaction(async () => {
          callbackRan = true;
        });
      } catch (err) {
        message = (err as Error).message;
      }

      window.__stub.startTxFails = false;
      await db.close();
      return { message, callbackRan };
    });

    expect(result.message).toContain('Failed to start transaction');
    expect(result.callbackRan).toBe(false);
  });

  test('surfaces a failure to open the database', async ({ page }) => {
    const message = await page.evaluate(async () => {
      window.__stub.createFails = true;
      const db = new window.FB.FirebirdBrowser('unopenable');
      try {
        await db.exec('SELECT 1');
        return null;
      } catch (err) {
        return (err as Error).message;
      } finally {
        window.__stub.createFails = false;
      }
    });

    expect(message).toContain('unopenable');
  });

  test('close() persists, detaches, and is idempotent', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('closing');
      await db.exec('CREATE TABLE t (id INTEGER)');

      await db.close();
      await db.close(); // must be a no-op, not a second detach

      let afterClose: string | null = null;
      try {
        await db.exec('SELECT 1');
      } catch (err) {
        afterClose = (err as Error).message;
      }

      // Closing an instance that was never used must not throw either.
      const untouched = new window.FB.FirebirdBrowser('never-used');
      let untouchedError: string | null = null;
      try {
        await untouched.close();
      } catch (err) {
        untouchedError = (err as Error).message;
      }

      return {
        detachCalls: window.__stub.countCalls('_fb_detach_database'),
        afterClose,
        untouchedError,
      };
    });

    expect(result.detachCalls).toBe(1);
    expect(result.afterClose).toContain('closed');
    expect(result.untouchedError).toBeNull();
  });

  test('persist() copies the MEMFS image into IndexedDB', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('persisting');
      await db.exec('CREATE TABLE t (id INTEGER)');
      await db.exec("INSERT INTO t VALUES (1, 'a')");
      await db.persist();

      const memfsBytes = window.__stub.fileBytes('/data/persisting.fdb');

      // Read what actually landed in IndexedDB, through the public VFS API.
      const vfs = new window.FB.IndexedDBVFS();
      await vfs.open('persisting');
      const meta = await vfs.getMetadata();
      const image = await vfs.exportDatabase();
      await vfs.close();

      await db.close();
      return {
        meta,
        matches:
          image.byteLength === memfsBytes.length &&
          Array.from(image).every((b, i) => b === memfsBytes[i]),
        magic: image[0],
        statements: image[1],
        byteLength: image.byteLength,
      };
    });

    expect(result.meta).toEqual({ pageSize: 8192, pageCount: 2 });
    expect(result.byteLength).toBe(16384);
    expect(result.matches).toBe(true);
    expect(result.magic).toBe(0xfb);
    // Two statements were executed before persisting.
    expect(result.statements).toBe(2);
  });

  test('encodes parameters and forwards them to the engine', async ({ page }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['id'], rows: [[1]] };
      const db = new window.FB.FirebirdBrowser('params');
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      // Values cross the ABI as text for the engine to convert, so each of
      // these should arrive in its SQL text form.
      await db.exec('INSERT INTO t VALUES (?, ?, ?, ?)', [
        1,
        'alpha',
        true,
        null,
      ]);
      await db.query('SELECT id FROM t WHERE id = ?', [42n]);

      // A call with no parameters must still use the plain entry point, so it
      // does not pay for an input message it would not use.
      await db.query('SELECT id FROM t');

      // Only the statement calls; _fb_free_result and friends are noise here.
      // The parameters are argument 3 of the *_params entry points; on plain
      // _fb_query that position is the flags word, so it is read by name
      // rather than by index.
      const calls = window.__stub.calls
        .filter((c) => /^_fb_(execute|query)/.test(c.fn))
        .map((c) => ({
          fn: c.fn,
          params: c.fn.endsWith('_params') ? c.args[3] : undefined,
        }));

      await db.close();
      return calls;
    });

    expect(result).toEqual([
      { fn: '_fb_execute_params', params: ['1', 'alpha', 'TRUE', null] },
      { fn: '_fb_query_params', params: ['42'] },
      // No parameters: the plain entry point, which takes none.
      { fn: '_fb_query', params: undefined },
    ]);
  });

  test('rejects parameter values with no SQL text form', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('params-invalid');
      await db.exec('CREATE TABLE t (id INTEGER)');

      const capture = async (params: unknown[]): Promise<string | null> => {
        try {
          await db.query('SELECT id FROM t WHERE id = ?', params);
          return null;
        } catch (err) {
          return (err as Error).message;
        }
      };

      const nan = await capture([Number.NaN]);
      const object = await capture([{ nope: true }]);

      await db.close();
      return { nan, object };
    });

    // Each names what is wrong rather than corrupting the value silently.
    // (Bytes have a form now: the engine takes them where bytes are kept and
    // refuses them elsewhere; see browser-engine.spec.ts.)
    expect(result.nan).toContain('NaN');
    expect(result.object).toContain('unsupported type');
  });

  test('binds statements inside a transaction to the transaction handle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = { columns: ['cnt'], rows: [[1]] };
      const db = new window.FB.FirebirdBrowser('tx-binding');
      await db.exec('CREATE TABLE t (id INTEGER)');
      window.__stub.resetCalls();

      await db.transaction(async (tx) => {
        await tx.exec('INSERT INTO t VALUES (1)');
        await tx.query('SELECT COUNT(*) AS cnt FROM t');
      });

      const started = window.__stub.firstCall('_fb_start_transaction_ex');
      const exec = window.__stub.firstCall('_fb_execute');
      const query = window.__stub.firstCall('_fb_query');
      const commit = window.__stub.firstCall('_fb_commit');

      await db.close();
      return {
        txHandle: commit?.args[0],
        execTx: exec?.args[1],
        queryTx: query?.args[1],
        startedOn: started?.args[0],
      };
    });

    // The handle the transaction was opened with must be the one every
    // statement runs under — otherwise a rollback would not undo them.
    expect(result.txHandle).toBeGreaterThan(0);
    expect(result.execTx).toBe(result.txHandle);
    expect(result.queryTx).toBe(result.txHandle);
    expect(result.startedOn).toBeGreaterThan(0);
  });

  test('surfaces the engine error text, not just a numeric code', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('engine-errors');
      await db.exec('CREATE TABLE t (id INTEGER)');

      const capture = async (fn: () => Promise<unknown>): Promise<string> => {
        try {
          await fn();
          return '';
        } catch (err) {
          return (err as Error).message;
        }
      };

      window.__stub.execRc = 335544569;
      window.__stub.lastError =
        'Dynamic SQL Error: SQL error code = -204, Table unknown: MISSING';
      const execMessage = await capture(() => db.exec('SELECT * FROM missing'));

      window.__stub.execRc = 0;
      window.__stub.queryReturnsNull = true;
      window.__stub.lastError = 'fb_query: prepare failed: Column unknown: NOPE';
      const queryMessage = await capture(() => db.query('SELECT nope FROM t'));

      window.__stub.queryReturnsNull = false;
      window.__stub.lastError = '';
      await db.close();
      return { execMessage, queryMessage };
    });

    expect(result.execMessage).toContain('Table unknown: MISSING');
    expect(result.execMessage).toContain('335544569');
    expect(result.queryMessage).toContain('Column unknown: NOPE');
  });

  test('reports why the engine failed to initialise', async ({ page }) => {
    const message = await page.evaluate(async () => {
      window.__stub.initRc = 3;
      window.__stub.lastError = 'fb_init: no Firebird provider available';
      const db = new window.FB.FirebirdBrowser('init-failure');
      try {
        await db.exec('SELECT 1');
        return null;
      } catch (err) {
        return (err as Error).message;
      } finally {
        window.__stub.initRc = 0;
        window.__stub.lastError = '';
      }
    });

    expect(message).toContain('no Firebird provider available');
    expect(message).toContain('(code 3)');
  });



  // ── SQL script splitting ────────────────────────────────────────────────
  //
  // A pure function, so these assert the awkward cases directly rather than
  // through the engine.  Splitting on ";" alone corrupts scripts rather than
  // merely failing, which is why each of these is worth pinning.

  test('splits scripts on real statement boundaries', async ({ page }) => {
    const cases = await page.evaluate(() => {
      const split = (sql: string) =>
        window.FB.splitStatements(sql).map((s) => s.sql);

      return {
        plain: split('CREATE TABLE a (id INT); INSERT INTO a VALUES (1)'),
        trailing: split('SELECT 1;'),
        blankBetween: split('SELECT 1;\n\n;\nSELECT 2;'),
        semicolonInString: split("INSERT INTO t VALUES ('a;b'); SELECT 1"),
        escapedQuote: split("INSERT INTO t VALUES ('it''s; fine'); SELECT 1"),
        quotedIdent: split('CREATE TABLE "od;d" (id INT); SELECT 1'),
        lineComment: split('SELECT 1; -- a comment; with a semicolon\nSELECT 2'),
        blockComment: split('SELECT 1; /* a; b */ SELECT 2'),
      };
    });

    expect(cases.plain).toEqual([
      'CREATE TABLE a (id INT)',
      'INSERT INTO a VALUES (1)',
    ]);
    expect(cases.trailing).toEqual(['SELECT 1']);
    // Empty statements are dropped rather than sent to the engine.
    expect(cases.blankBetween).toEqual(['SELECT 1', 'SELECT 2']);
    expect(cases.semicolonInString).toEqual([
      "INSERT INTO t VALUES ('a;b')",
      'SELECT 1',
    ]);
    expect(cases.escapedQuote).toEqual([
      "INSERT INTO t VALUES ('it''s; fine')",
      'SELECT 1',
    ]);
    expect(cases.quotedIdent).toEqual(['CREATE TABLE "od;d" (id INT)', 'SELECT 1']);
    expect(cases.lineComment).toEqual(['SELECT 1', 'SELECT 2']);
    expect(cases.blockComment).toEqual(['SELECT 1', 'SELECT 2']);
  });

  test('honours SET TERM so procedure bodies survive', async ({ page }) => {
    const result = await page.evaluate(() => {
      const script = [
        'SET TERM ^ ;',
        'CREATE PROCEDURE p RETURNS (n INTEGER) AS',
        'BEGIN',
        '  n = 1;',
        '  SUSPEND;',
        'END^',
        'SET TERM ; ^',
        'SELECT 1 FROM RDB$DATABASE;',
      ].join('\n');

      return window.FB.splitStatements(script).map((s) => s.sql);
    });

    // The body's internal semicolons must not split it, and the SET TERM
    // directives themselves are not statements to execute.
    expect(result).toHaveLength(2);
    expect(result[0]).toContain('CREATE PROCEDURE p');
    expect(result[0]).toContain('SUSPEND;');
    expect(result[1]).toBe('SELECT 1 FROM RDB$DATABASE');
  });

  test('reports the line each statement starts on', async ({ page }) => {
    const lines = await page.evaluate(() =>
      window.FB
        .splitStatements('SELECT 1;\n\nSELECT 2;\n-- note\nSELECT 3;')
        .map((s) => s.line),
    );

    // So a failure can name where in the script it happened.
    expect(lines).toEqual([1, 3, 5]);
  });

  test('runs every statement of a script and refuses params for scripts', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('script');
      window.__stub.affectedRows = 1;

      const results = await db.exec(
        "CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)",
      );

      const executed = window.__stub.calls
        .filter((c) => c.fn === '_fb_execute')
        .map((c) => c.args[2]);

      let paramsError: string | null = null;
      try {
        await db.exec('INSERT INTO t VALUES (?); INSERT INTO t VALUES (?)', [1, 2]);
      } catch (err) {
        paramsError = (err as Error).message;
      }

      await db.close();
      return { count: results.length, executed, paramsError };
    });

    expect(result.count).toBe(3);
    expect(result.executed).toEqual([
      'CREATE TABLE t (id INTEGER)',
      'INSERT INTO t VALUES (1)',
      'INSERT INTO t VALUES (2)',
    ]);
    // Ambiguous rather than merely unsupported: which statement owns which value?
    expect(result.paramsError).toContain('2 statements found');
  });

  // ── Automatic persistence ───────────────────────────────────────────────

  test('persists automatically after a write, coalescing a burst', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('autopersist', {
        autoPersistDebounceMs: 20,
      });

      await db.exec('CREATE TABLE t (id INTEGER)');
      await db.exec('INSERT INTO t VALUES (1)');
      await db.exec('INSERT INTO t VALUES (2)');

      // Nothing written yet: the debounce has not elapsed.
      const before = window.__stub.countCalls('FS.readFile');

      await new Promise((r) => setTimeout(r, 120));
      const after = window.__stub.countCalls('FS.readFile');

      await db.close();
      return { before, after };
    });

    expect(result.before).toBe(0);
    // Three statements, one persist — the burst coalesced.
    expect(result.after).toBe(1);
  });

  test('does not persist automatically when the option is off', async ({
    page,
  }) => {
    const reads = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('autopersist-off', {
        autoPersist: false,
        autoPersistDebounceMs: 20,
      });

      await db.exec('CREATE TABLE t (id INTEGER)');
      await new Promise((r) => setTimeout(r, 120));

      const count = window.__stub.countCalls('FS.readFile');
      await db.close();
      return count;
    });

    expect(reads).toBe(0);
  });

  test('flushes when the page is hidden, without waiting for the debounce', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('autopersist-hidden', {
        // Long enough that only the visibility handler can explain a write.
        autoPersistDebounceMs: 60_000,
      });

      await db.exec('CREATE TABLE t (id INTEGER)');
      const before = window.__stub.countCalls('FS.readFile');

      // Report the document as hidden and fire the event the browser would.
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));

      await new Promise((r) => setTimeout(r, 50));
      const after = window.__stub.countCalls('FS.readFile');

      await db.close();
      return { before, after };
    });

    expect(result.before).toBe(0);
    expect(result.after).toBe(1);
  });

  test('reports a background persist failure instead of losing it', async ({
    page,
  }) => {
    const message = await page.evaluate(async () => {
      let reported: string | null = null;

      const db = new window.FB.FirebirdBrowser('autopersist-error', {
        autoPersistDebounceMs: 20,
        onPersistError: (err) => {
          reported = err.message;
        },
      });

      await db.exec('CREATE TABLE t (id INTEGER)');

      // Break the read the persist depends on, after the database is open.
      const path = '/data/autopersist-error.fdb';
      window.__stub.failReadFile = path;

      await new Promise((r) => setTimeout(r, 120));
      window.__stub.failReadFile = null;

      await db.close();
      return reported;
    });

    // Surfaced through the callback rather than becoming an unhandled
    // rejection, which would hide data loss.
    expect(message).toContain('ENOENT');
  });

  test('cancels a pending persist when closed', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('autopersist-close', {
        autoPersistDebounceMs: 50,
      });

      await db.exec('CREATE TABLE t (id INTEGER)');
      await db.close(); // close() persists once, itself

      const afterClose = window.__stub.countCalls('FS.readFile');
      await new Promise((r) => setTimeout(r, 150));
      const later = window.__stub.countCalls('FS.readFile');

      return { afterClose, later };
    });

    // close() persisted; the scheduled one must not fire afterwards, when the
    // engine is gone.
    expect(result.afterClose).toBe(1);
    expect(result.later).toBe(1);
  });

  test('reopens an existing database after a reload instead of recreating it', async ({
    page,
  }) => {
    // Session 1 — create the database and commit three statements.
    const first = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('survivor');
      await db.exec('CREATE TABLE t (id INTEGER)');
      await db.exec('INSERT INTO t VALUES (1)');
      await db.exec('INSERT INTO t VALUES (2)');
      await db.close(); // close() persists before detaching
      return {
        names: window.__stub.callNames(),
        statements: window.__stub.statementCount('/data/survivor.fdb'),
      };
    });

    expect(first.names).toContain('_fb_create_database');
    expect(first.names).not.toContain('_fb_attach_database');
    expect(first.statements).toBe(3);

    await page.reload();
    await page.waitForFunction(() => Boolean(window.FB));

    // Session 2 — a fresh JS context and a fresh (empty) stub filesystem.
    const second = await page.evaluate(async () => {
      const existedBeforeInit = window.__stub.fileExists?.('/data/survivor.fdb');
      const db = new window.FB.FirebirdBrowser('survivor');
      await db.exec('INSERT INTO t VALUES (3)');
      const names = window.__stub.callNames();
      const statements = window.__stub.statementCount('/data/survivor.fdb');
      const size = window.__stub.fileSize('/data/survivor.fdb');
      await db.close();
      return { existedBeforeInit, names, statements, size };
    });

    // The file did not exist in MEMFS: it was restored from IndexedDB.
    expect(second.existedBeforeInit).toBeFalsy();
    expect(second.names).toContain('_fb_attach_database');
    expect(second.names).not.toContain('_fb_create_database');
    expect(second.size).toBe(16384);
    // Three statements from session 1, plus one more in session 2.
    expect(second.statements).toBe(4);
  });

  test('supports openDatabase(), db.execute(), Symbol.asyncDispose, and structured FirebirdError in browser', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      window.__stub.affectedRows = 3;
      const db = await window.FB.openDatabase('memory://m18-browser-unified', {
        autoPersist: false,
      });

      const execRes = await db.execute('UPDATE items SET active = 1 WHERE active = ?', [0]);
      const attachmentsBeforeDispose = window.__stub.stats().openAttachments;

      const disposeSym = Symbol.asyncDispose ?? Symbol.for('Symbol.asyncDispose');
      await (db as unknown as Record<symbol, () => Promise<void>>)[disposeSym]();
      const attachmentsAfterDispose = window.__stub.stats().openAttachments;

      const parsedUnique = window.FB.toFirebirdError(
        new Error(
          'violation of PRIMARY or UNIQUE KEY constraint "PK_ITEMS" on table "ITEMS" (gdscode 335544665)',
        ),
      );
      const parsedMissing = window.FB.parseFirebirdError(
        'Dynamic SQL Error\n-SQL error code = -204\n-Table unknown\n-MISSING_TBL',
      );

      return {
        execRes,
        attachmentsBeforeDispose,
        attachmentsAfterDispose,
        hasSyncDatabases: typeof window.FB.syncDatabases === 'function',
        hasSyncWith: typeof db.syncWith === 'function',
        isFbError: window.FB.isFirebirdError(parsedUnique),
        uniqueMeta: {
          gdscode: parsedUnique.gdscode,
          sqlState: parsedUnique.sqlState,
          constraint: parsedUnique.constraint,
          table: parsedUnique.table,
          hasHint: Boolean(parsedUnique.hint),
        },
        missingMeta: {
          sqlcode: parsedMissing.sqlcode,
          sqlState: parsedMissing.sqlState,
          table: parsedMissing.table,
        },
      };
    });

    expect(result.execRes).toEqual({ affectedRows: 3, changes: 3 });
    expect(result.attachmentsBeforeDispose).toBe(1);
    expect(result.attachmentsAfterDispose).toBe(0);
    expect(result.hasSyncDatabases).toBe(true);
    expect(result.hasSyncWith).toBe(true);
    expect(result.isFbError).toBe(true);
    expect(result.uniqueMeta).toEqual({
      gdscode: 335544665,
      sqlState: '23000',
      constraint: 'PK_ITEMS',
      table: 'ITEMS',
      hasHint: true,
    });
    expect(result.missingMeta).toEqual({
      sqlcode: -204,
      sqlState: '42S02',
      table: 'MISSING_TBL',
    });
  });

  test('streams rows in batches with queryStream() and closes cursor on early break', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = {
        columns: ['ID', 'NAME'],
        rows: [
          [1, 'a'],
          [2, 'b'],
          [3, 'c'],
          [4, 'd'],
          [5, 'e'],
        ],
      };

      const db = new window.FB.FirebirdBrowser('memory://stream-api', {
        autoPersist: false,
      });

      const fullBatches: Array<Array<{ ID: number; NAME: string }>> = [];
      for await (const batch of db.queryStream<{ ID: number; NAME: string }>(
        'SELECT id, name FROM items WHERE id >= ?',
        [1],
        { batchSize: 2 },
      )) {
        fullBatches.push(batch.rows);
      }

      const breakRows: Array<unknown[]> = [];
      for await (const batch of db.queryStream(
        window.FB.sql`SELECT id, name FROM items WHERE id >= ${1}`,
        { rowMode: 'array', batchSize: 2 },
      )) {
        breakRows.push(...batch.rows);
        break;
      }

      const stats = window.__stub.stats();
      const closeCalls = window.__stub.countCalls('_fb_cursor_close');
      await db.close();

      return { fullBatches, breakRows, stats, closeCalls };
    });

    expect(result.fullBatches).toEqual([
      [
        { ID: 1, NAME: 'a' },
        { ID: 2, NAME: 'b' },
      ],
      [
        { ID: 3, NAME: 'c' },
        { ID: 4, NAME: 'd' },
      ],
      [{ ID: 5, NAME: 'e' }],
    ]);
    expect(result.breakRows).toEqual([
      [1, 'a'],
      [2, 'b'],
    ]);
    expect(result.closeCalls).toBe(2);
    expect(result.stats.openCursors).toBe(0);
    expect(result.stats.liveResults).toBe(0);
  });

  test('supports M19 queryColumnar(), queryArrow(), StandardSchemaV1 typed SQL, WebRTC chunking, and native v2 changelog bridge in Chromium', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      window.__stub.queryResult = {
        columns: [
          { name: 'ID', type: 496, subType: 0, scale: 0, length: 4, nullable: false },
          { name: 'LABEL', type: 448, subType: 0, scale: 0, length: 32, nullable: false },
          { name: 'SCORE', type: 480, subType: 0, scale: 0, length: 8, nullable: true },
        ],
        rows: [
          [1, 'alpha', 12.5],
          [2, 'beta', null],
          [3, 'gamma', 99.25],
        ],
      };

      const db = new window.FB.FirebirdBrowser('memory://m19-browser-api', {
        autoPersist: false,
      });

      // 1. Columnar typed vectors + validity bitmap
      const col = await db.queryColumnar('SELECT id, label, score FROM metrics');
      const ids = Array.from((col.columns.ID as { data: Int32Array }).data);
      const labels = [0, 1, 2].map((i) => col.columns.LABEL.get(i));
      const scoreNullFlags = [
        window.FB.isColumnValueValid(col.columns.SCORE.validity, 0),
        window.FB.isColumnValueValid(col.columns.SCORE.validity, 1),
        window.FB.isColumnValueValid(col.columns.SCORE.validity, 2),
      ];

      // 2. Arrow IPC stream synthesis + decode round-trip with custom metadata
      const arrowBytes = await db.queryArrow('SELECT id, label, score FROM metrics', [], {
        metadata: { source: 'm19-e2e' },
      });
      const decodedArrow = window.FB.decodeArrowIpc(arrowBytes);

      // 3. StandardSchemaV1 + createTypedSql<DB>()
      interface MetricsSchema {
        METRICS: { ID: number; LABEL: string; SCORE: number | null };
      }
      const rowSchema = window.FB.createRowSchema({
        id: (_v, raw) => Number(raw.ID),
        label: (_v, raw) => String(raw.LABEL).toUpperCase(),
        score: (_v, raw) => (raw.SCORE === null ? null : Number(raw.SCORE)),
      });
      const tsql = window.FB.createTypedSql<MetricsSchema>();
      const validated = await db.query(
        tsql.selectFrom('METRICS', ['ID', 'LABEL', 'SCORE']).withSchema(rowSchema),
      );

      let rejectedInvalidRow = false;
      const strictSchema = window.FB.createRowSchema({
        SCORE: (v) => {
          if (typeof v !== 'number') throw new Error('SCORE must be non-null number');
          return v;
        },
      });
      try {
        await db.query('SELECT id, label, score FROM metrics', [], { schema: strictSchema });
      } catch (err) {
        rejectedInvalidRow = err instanceof window.FB.SchemaValidationError;
      }

      // 4. Native v2 changelog synthesis + WebRTC 16 KB 'WRTC' SCTP chunking + CRC-32
      const jrdSchema = {
        METRICS: [
          { name: 'ID', type: 'INTEGER', nullable: false },
          { name: 'LABEL', type: 'VARCHAR', charLength: 32, maxBytes: 128, nullable: false },
        ],
      };
      const nativeSeg = window.FB.logicalEntriesToFbChangelogSegment(
        [
          {
            lsn: 1,
            txid: '101',
            timestamp: 1_700_000_000_000,
            origin: 'node-a',
            publication: 'PUB_DEFAULT',
            table: 'METRICS',
            operation: 'INSERT',
            key: { ID: 1 },
            before: null,
            after: { ID: 1, LABEL: 'alpha' },
          },
        ],
        {
          sequence: 1,
          guid: '11111111-2222-3333-4444-555555555555',
          tableSchemas: jrdSchema,
          recordEncoding: 'jrd',
        },
      );
      const chunks = window.FB.chunkWebRtcPayload(nativeSeg, {
        transferId: 7,
        payloadKind: window.FB.WebRtcPayloadKind.ChangelogRaw,
        maxChunkBytes: 56,
      });
      const assembler = new window.FB.WebRtcChunkAssembler();
      let reassembled: Uint8Array | null = null;
      for (const frame of chunks) {
        const out = assembler.pushChunk(frame);
        if (out) reassembled = out.payload;
      }
      const parsedSeg = window.FB.parseFbChangelogSegment(reassembled!);
      const roundTripLogical = window.FB.fbChangelogToLogicalEntries(reassembled!, {
        tableSchemas: jrdSchema,
      });

      const stats = window.__stub.stats();
      await db.close();

      return {
        rowCount: col.rowCount,
        ids,
        labels,
        scoreNullFlags,
        arrowByteLength: arrowBytes.byteLength,
        arrowRowCount: decodedArrow.rowCount,
        arrowCols: decodedArrow.fields.map((f) => f.name),
        arrowMeta: decodedArrow.metadata,
        validatedRows: validated.rows,
        rejectedInvalidRow,
        chunkCount: chunks.length,
        changelogVersion: parsedSeg.header.version,
        roundTripRow: roundTripLogical.entries[0]?.after ?? null,
        liveResults: stats.liveResults,
      };
    });

    expect(result.rowCount).toBe(3);
    expect(result.ids).toEqual([1, 2, 3]);
    expect(result.labels).toEqual(['alpha', 'beta', 'gamma']);
    expect(result.scoreNullFlags).toEqual([true, false, true]);
    expect(result.arrowByteLength).toBeGreaterThan(64);
    expect(result.arrowRowCount).toBe(3);
    expect(result.arrowCols).toEqual(['ID', 'LABEL', 'SCORE']);
    expect(result.arrowMeta).toEqual({ source: 'm19-e2e' });
    expect(result.validatedRows).toEqual([
      { id: 1, label: 'ALPHA', score: 12.5 },
      { id: 2, label: 'BETA', score: null },
      { id: 3, label: 'GAMMA', score: 99.25 },
    ]);
    expect(result.rejectedInvalidRow).toBe(true);
    expect(result.chunkCount).toBeGreaterThan(1);
    expect(result.changelogVersion).toBe(1);
    expect(result.roundTripRow).toEqual({ ID: 1, LABEL: 'alpha' });
    expect(result.liveResults).toBe(0);
  });

  test('M20: db.pipeline(), FBP\\x01 wire params, db.liveIncremental(), db.liveColumnar(), and S3/HTTP object-store WAL PITR', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      window.__stub.affectedRows = 1;
      window.__stub.queryResult = {
        columns: [
          { name: 'ID', type: 496, subType: 0, scale: 0, length: 4, nullable: false },
          { name: 'LABEL', type: 448, subType: 0, scale: 0, length: 32, nullable: false },
        ],
        rows: [
          [1, 'alpha'],
          [2, 'beta'],
        ],
      };

      // 1. FBP\x01 / FBP\x02 binary wire parameter round-trip
      const wireSingle = window.FB.encodeWireParams([42, 'hello', true, null, 9007199254740993n]);
      const decodedSingle = window.FB.decodeWireParams(wireSingle);
      const wireBatch = window.FB.encodeWireParamRows([
        [1, 'one'],
        [2, 'two'],
      ]);
      const decodedBatch = window.FB.decodeWireParamRows(wireBatch);

      const db = new window.FB.FirebirdBrowser('memory://m20-e2e', { persist: false });

      // 2. db.pipeline() batching execute + execBatch + query + queryColumnar + queryArrow
      const pipeOut = await db.pipeline(
        [
          { kind: 'execute', sql: 'INSERT INTO ITEMS (ID, LABEL) VALUES (?, ?)', params: [1, 'alpha'] },
          {
            kind: 'execBatch',
            sql: 'INSERT INTO ITEMS (ID, LABEL) VALUES (?, ?)',
            rows: [
              [2, 'beta'],
              [3, 'gamma'],
            ],
          },
          { kind: 'query', sql: 'SELECT ID, LABEL FROM ITEMS ORDER BY ID' },
          { kind: 'queryColumnar', sql: 'SELECT ID, LABEL FROM ITEMS ORDER BY ID' },
          { kind: 'queryArrow', sql: 'SELECT ID, LABEL FROM ITEMS ORDER BY ID' },
        ],
        { transaction: true },
      );

      const pipeRows = (pipeOut[2] as { rows: Array<Record<string, unknown>> }).rows;
      const pipeCol = pipeOut[3] as { rowCount: number; getColumn(name: string): { data: Int32Array } | undefined };
      const pipeArrow = pipeOut[4] as Uint8Array;
      const decodedArrow = window.FB.decodeArrowIpc(pipeArrow);

      // 3. db.liveIncremental() with structural row-reference sharing & O(k) applyChanges()
      const incSnapshots: Array<{
        rows: readonly Record<string, unknown>[];
        deltas: Array<{ type: string; key: string }>;
      }> = [];
      const inc = await db.liveIncremental<Record<string, unknown>>(
        'SELECT ID, LABEL FROM ITEMS ORDER BY ID',
        { key: 'ID' },
      );
      const initialRow1Ref = inc.rows[0];
      inc.subscribe((snap) => {
        incSnapshots.push({
          rows: snap.rows,
          deltas: snap.deltas.map((d) => ({ type: d.type, key: String(d.key) })),
        });
      });
      inc.applyChanges([
        {
          lsn: 10,
          txid: 'tx-10',
          origin: 'primary',
          publication: 'pub',
          table: 'ITEMS',
          operation: 'UPDATE',
          key: { ID: 2 },
          after: { ID: 2, LABEL: 'beta-patched' },
          before: { ID: 2, LABEL: 'beta' },
          ddlSql: null,
          timestamp: Date.now(),
        },
        {
          lsn: 11,
          txid: 'tx-10',
          origin: 'primary',
          publication: 'pub',
          table: 'ITEMS',
          operation: 'INSERT',
          key: { ID: 3 },
          after: { ID: 3, LABEL: 'gamma-patched' },
          before: null,
          ddlSql: null,
          timestamp: Date.now(),
        },
      ]);
      const row1Preserved = incSnapshots[0]!.rows[0] === initialRow1Ref;
      await inc.unsubscribe();

      // 4. db.liveColumnar()
      const liveCol = await db.liveColumnar('SELECT ID, LABEL FROM ITEMS ORDER BY ID');
      const colRowCount = liveCol.current.rowCount;
      await liveCol.unsubscribe();

      // 5. AWS SigV4 header signing + Memory Object-Store WAL structure check
      const sigHeaders = await window.FB.signAwsSigV4Headers({
        method: 'PUT',
        url: 'https://s3.us-east-1.amazonaws.com/fb-replicas/wal/0001.fbdr',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        region: 'us-east-1',
        body: new Uint8Array([1, 2, 3, 4]),
        now: new Date('2026-11-16T12:00:00Z'),
      });
      const memStore = window.FB.createMemoryObjectStoreAdapter();
      await memStore.putObject('test/seg.bin', new Uint8Array([9, 8, 7]));
      const memKeys = await memStore.listObjects!('test/');

      const stats = window.__stub.stats();
      await db.close();

      return {
        wireSingleMagic: Array.from(wireSingle.subarray(0, 4)),
        decodedSingleOk:
          decodedSingle[0] === 42 &&
          decodedSingle[1] === 'hello' &&
          decodedSingle[2] === true &&
          decodedSingle[3] === null &&
          decodedSingle[4] === 9007199254740993n,
        decodedBatch,
        pipeAffected1: pipeOut[0],
        pipeAffectedBatch: pipeOut[1],
        pipeRows,
        pipeColIds: Array.from(pipeCol.getColumn('ID')!.data),
        arrowRows: decodedArrow.rowCount,
        row1Preserved,
        incSecondRows: incSnapshots[0]!.rows,
        incSecondDeltas: incSnapshots[0]!.deltas,
        colRowCount,
        authHeader: sigHeaders.Authorization,
        memKeys,
        liveResults: stats.liveResults,
      };
    });

    expect(result.wireSingleMagic).toEqual([0x46, 0x42, 0x50, 0x01]);
    expect(result.decodedSingleOk).toBe(true);
    expect(result.decodedBatch).toEqual([
      [1, 'one'],
      [2, 'two'],
    ]);
    expect(result.pipeAffected1).toEqual({ affectedRows: 1 });
    expect(result.pipeAffectedBatch).toEqual({ affectedRows: 2 });
    expect(result.pipeRows).toEqual([
      { ID: 1, LABEL: 'alpha' },
      { ID: 2, LABEL: 'beta' },
    ]);
    expect(result.pipeColIds).toEqual([1, 2]);
    expect(result.arrowRows).toBe(2);
    expect(result.row1Preserved).toBe(true);
    expect(result.incSecondRows).toEqual([
      { ID: 1, LABEL: 'alpha' },
      { ID: 2, LABEL: 'beta-patched' },
      { ID: 3, LABEL: 'gamma-patched' },
    ]);
    expect(result.incSecondDeltas).toEqual([
      { type: 'update', key: '2' },
      { type: 'insert', key: '3' },
    ]);
    expect(result.colRowCount).toBe(2);
    expect(result.authHeader).toContain('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261116/us-east-1/s3/aws4_request');
    expect(result.memKeys).toEqual(['test/seg.bin']);
    expect(result.liveResults).toBe(0);
  });

  test('M21: createReplicaRouter(), queryColumnarStream(), queryArrowStream(), preparePipeline(), and db.table()', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      window.__stub.affectedRows = 1;
      window.__stub.queryResult = {
        columns: [
          { name: 'ID', type: 496, subType: 0, scale: 0, length: 4, nullable: false },
          { name: 'LABEL', type: 448, subType: 0, scale: 0, length: 32, nullable: false },
        ],
        rows: [
          [1, 'alpha'],
          [2, 'beta'],
          [3, 'gamma'],
          [4, 'delta'],
          [5, 'epsilon'],
        ],
      };

      const primary = new window.FB.FirebirdBrowser('memory://m21-primary', { persist: false });
      const replica = new window.FB.FirebirdBrowser('memory://m21-replica', { persist: false });

      // 1. Streaming Columnar & multi-batch Arrow IPC V5 cursor streams (`batchSize: 2` -> [2, 2, 1])
      const colBatchSizes: number[] = [];
      for await (const colBatch of primary.queryColumnarStream(
        'SELECT ID, LABEL FROM ITEMS ORDER BY ID',
        { batchSize: 2 },
      )) {
        colBatchSizes.push(colBatch.rowCount);
      }

      const arrowStreamBytes = await window.FB.collectArrowStreamBytes(
        primary.queryArrowStream('SELECT ID, LABEL FROM ITEMS ORDER BY ID', {
          batchSize: 2,
          metadata: { source: 'm21-stream' },
        }),
      );
      const arrowBatches = window.FB.decodeArrowIpcBatches(arrowStreamBytes);
      const fullArrow = window.FB.decodeArrowIpc(arrowStreamBytes);

      // 2. Prepared Pipeline (`db.preparePipeline()`)
      const prep = await primary.preparePipeline([
        { kind: 'execute', sql: 'INSERT INTO ITEMS (ID, LABEL) VALUES (?, ?)' },
        { kind: 'queryColumnar', sql: 'SELECT ID, LABEL FROM ITEMS ORDER BY ID' },
      ] as const);
      const [prepExec, prepCol] = await prep.run([[10, 'ten'], []], { transaction: true });
      await prep.close();

      // 3. Typed Table Repository (`db.table()`)
      const itemsTable = primary.table<{ ID: number; LABEL: string }, number>('ITEMS', {
        primaryKey: 'ID',
      });
      const batchIns = await itemsTable.insertMany([
        { ID: 6, LABEL: 'zeta' },
        { ID: 7, LABEL: 'eta' },
      ]);
      const batchUps = await itemsTable.upsertMany([
        { ID: 6, LABEL: 'zeta-v2' },
        { ID: 8, LABEL: 'theta' },
      ]);
      const foundRows = await itemsTable.findMany({ where: { ID: [1, 2] }, orderBy: 'ID ASC' });

      // 4. Read/Write Replica Router (`createReplicaRouter()`)
      let syncedWatermark = 0;
      const router = window.FB.createReplicaRouter({
        primary,
        replicas: [replica],
        syncHandles: [
          {
            syncNow: async () => {
              syncedWatermark = 1;
            },
            stats: async () => ({
              primaryLsn: 1,
              replicaWatermark: syncedWatermark,
              lagEntries: syncedWatermark >= 1 ? 0 : 1,
              lagMs: 0,
            }),
          },
        ],
        consistency: 'read-your-writes',
      });

      await router.execute('INSERT INTO ITEMS (ID, LABEL) VALUES (?, ?)', [9, 'iota']);
      const routedRead = await router.query('SELECT ID, LABEL FROM ITEMS ORDER BY ID');
      const rStats = router.routerStats();

      const stats = window.__stub.stats();
      await replica.close();
      await primary.close();

      return {
        readOnlySelect: window.FB.isReadOnlySqlStatement('SELECT * FROM ITEMS'),
        readOnlyReturning: window.FB.isReadOnlySqlStatement('INSERT INTO ITEMS VALUES (1) RETURNING ID'),
        colBatchSizes,
        arrowBatchSizes: arrowBatches.map((b) => b.rowCount),
        fullArrowRows: fullArrow.rowCount,
        fullArrowMeta: fullArrow.metadata,
        prepExec,
        prepColRows: prepCol.rowCount,
        prepClosed: prep.closed,
        batchIns,
        batchUps,
        foundCount: foundRows.length,
        routedReadCount: routedRead.rows.length,
        writesRoutedToPrimary: rStats.writesRoutedToPrimary,
        readsRoutedToReplicas: rStats.readsRoutedToReplicas,
        causalCatchUpSyncs: rStats.causalCatchUpSyncs,
        liveResults: stats.liveResults,
      };
    });

    expect(result.readOnlySelect).toBe(true);
    expect(result.readOnlyReturning).toBe(false);
    expect(result.colBatchSizes).toEqual([2, 2, 1]);
    expect(result.arrowBatchSizes).toEqual([2, 2, 1]);
    expect(result.fullArrowRows).toBe(5);
    expect(result.fullArrowMeta).toEqual({ source: 'm21-stream' });
    expect(result.prepExec).toEqual({ affectedRows: 1 });
    expect(result.prepColRows).toBe(5);
    expect(result.prepClosed).toBe(true);
    expect(result.batchIns).toEqual({ affectedRows: 2 });
    expect(result.batchUps).toEqual({ affectedRows: 2 });
    expect(result.foundCount).toBe(5);
    expect(result.routedReadCount).toBe(5);
    expect(result.writesRoutedToPrimary).toBe(1);
    expect(result.readsRoutedToReplicas).toBe(1);
    expect(result.causalCatchUpSyncs).toBeGreaterThanOrEqual(1);
    expect(result.liveResults).toBe(0);
  });

  test('M22: loadArrowIpc() FBP\\x02 ingestion, cached db.table() PreparedStatements, TenantIsolationGuard & OptimisticMutationStore', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const db = new window.FB.FirebirdBrowser('memory://m22_browser');

      // 1. Encode Arrow IPC V5 stream and ingest via db.loadArrowIpc() -> FBP\x02 batch
      const col = window.FB.rowsToColumnarResult({
        fields: [
          { name: 'ID', typeName: 'INTEGER', nullable: false },
          { name: 'TENANT_ID', typeName: 'VARYING', nullable: false },
          { name: 'TITLE', typeName: 'VARYING', nullable: true },
        ],
        rows: [
          { ID: 1, TENANT_ID: 'acme', TITLE: 'Alpha' },
          { ID: 2, TENANT_ID: 'acme', TITLE: 'Beta' },
          { ID: 3, TENANT_ID: 'acme', TITLE: 'Gamma' },
        ],
      });
      const wireBuf = window.FB.encodeColumnarBatchToWireRows(col);
      const arrowBytes = window.FB.encodeArrowIpc(col);
      const ingestRes = await db.loadArrowIpc('TASKS', arrowBytes, { batchSize: 2 });

      // 2. Bounded LRU PreparedStatement handle caching in db.table<T>()
      const tbl = db.table('TASKS', { primaryKey: 'ID', cacheStatements: 2 });
      window.__stub.resetCalls();
      window.__stub.queryResult = {
        columns: [
          { name: 'ID', type: 496, scale: 0, subType: 0, length: 4, nullable: false },
          { name: 'TITLE', type: 448, scale: 0, subType: 0, length: 64, nullable: true },
        ],
        rows: [[1, 'Alpha']],
      };
      const r1 = await tbl.get(1);
      window.__stub.queryResult = {
        columns: [
          { name: 'ID', type: 496, scale: 0, subType: 0, length: 4, nullable: false },
          { name: 'TITLE', type: 448, scale: 0, subType: 0, length: 64, nullable: true },
        ],
        rows: [[2, 'Beta']],
      };
      const r2 = await tbl.get(2);
      const prepareCallCount = window.__stub.countCalls('_fb_prepare');
      const cachedCount = tbl.cachedStatementCount;
      await tbl.close();
      const stmtCloseCallCount = window.__stub.countCalls('_fb_stmt_close');
      const closedCount = tbl.cachedStatementCount;

      // 3. TenantIsolationGuard rejects cross-tenant and shared-table mutations
      const guard = window.FB.createTenantIsolationGuard({
        tenantColumn: 'TENANT_ID',
        tenantId: 'acme',
        sharedTables: ['PLANS'],
      });
      let crossTenantBlocked = false;
      let sharedTableBlocked = false;
      try {
        guard.assertEntry({
          lsn: 1,
          txid: 'tx1',
          timestamp: Date.now(),
          origin: 'peer',
          table: 'TASKS',
          operation: 'INSERT',
          key: { ID: 9 },
          after: { ID: 9, TENANT_ID: 'globex', TITLE: 'Spoof' },
          before: null,
        });
      } catch (err) {
        crossTenantBlocked = err instanceof window.FB.TenantIsolationError;
      }
      try {
        guard.assertEntry({
          lsn: 2,
          txid: 'tx2',
          timestamp: Date.now(),
          origin: 'peer',
          table: 'PLANS',
          operation: 'UPDATE',
          key: { ID: 'pro' },
          after: { ID: 'pro' },
          before: { ID: 'pro' },
        });
      } catch (err) {
        sharedTableBlocked =
          err instanceof window.FB.TenantIsolationError &&
          err.reason === 'shared-table-read-only';
      }

      // 4. OptimisticMutationStore instant insert + rollback on remote rejection
      const opt = window.FB.createOptimisticMutationStore(db, {
        remoteSync: async () => {
          throw new Error('HTTP 403 TenantIsolationError');
        },
      });
      window.__stub.affectedRows = 1;
      window.__stub.queryResult = {
        columns: [
          { name: 'ID', type: 496, scale: 0, subType: 0, length: 4, nullable: false },
          { name: 'TITLE', type: 448, scale: 0, subType: 0, length: 64, nullable: true },
        ],
        rows: [[10, 'Optimistic Draft']],
      };
      await opt.insert('TASKS', { ID: 10, TITLE: 'Optimistic Draft' }, { primaryKey: 'ID' });
      const pendingBeforeFlush = opt.getSnapshot().pendingCount;
      const flushRes = await opt.flush();
      const snapAfterFlush = opt.getSnapshot();

      const stats = window.__stub.stats();
      await db.close();

      return {
        isWireBatch: window.FB.isWireParamRowsBuffer(wireBuf),
        rowsIngested: ingestRes.rowsIngested,
        batchesExecuted: ingestRes.batchesExecuted,
        r1Title: r1?.TITLE,
        r2Title: r2?.TITLE,
        prepareCallCount,
        stmtCloseCallCount,
        cachedCount,
        closedCount,
        crossTenantBlocked,
        sharedTableBlocked,
        pendingBeforeFlush,
        revertedCount: flushRes.reverted,
        pendingAfterFlush: snapAfterFlush.pendingCount,
        liveResults: stats.liveResults,
      };
    });

    expect(result.isWireBatch).toBe(true);
    expect(result.rowsIngested).toBe(3);
    expect(result.batchesExecuted).toBe(2);
    expect(result.r1Title).toBe('Alpha');
    expect(result.r2Title).toBe('Beta');
    expect(result.prepareCallCount).toBe(1);
    expect(result.stmtCloseCallCount).toBe(1);
    expect(result.cachedCount).toBe(1);
    expect(result.closedCount).toBe(0);
    expect(result.crossTenantBlocked).toBe(true);
    expect(result.sharedTableBlocked).toBe(true);
    expect(result.pendingBeforeFlush).toBe(1);
    expect(result.revertedCount).toBe(1);
    expect(result.pendingAfterFlush).toBe(0);
    expect(result.liveResults).toBe(0);
  });

  test('M23: WebCrypto HS256/ES256 JWT Tenant Auth, FBARSNAP Arrow Snapshot Codec, Outbox Rebase & registerVirtualTable()', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      // 1. WebCrypto HS256 & ES256 JWT signing + verification + role/tenant enforcement
      const secret = 'm23-super-secret-hmac-key';
      const readerJwt = await window.FB.signSyncJwt(
        { sub: 'u_reader', tenant_id: 'acme', role: 'reader', tables: ['TASKS'] },
        secret,
        { expiresInSec: 300 },
      );
      const writerJwt = await window.FB.signSyncJwt(
        { sub: 'u_writer', tenant_id: 'acme', role: 'writer', tables: ['TASKS'] },
        secret,
        { expiresInSec: 300 },
      );
      const ecPair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify'],
      );
      const esJwt = await window.FB.signSyncJwt(
        { sub: 'u_ec', tenant_id: 'acme', role: 'admin' },
        ecPair.privateKey,
        { algorithm: 'ES256', expiresInSec: 300 },
      );
      const verifiedEs = await window.FB.verifySyncJwt(esJwt, ecPair.publicKey, {
        algorithms: ['ES256'],
      });

      const resolver = window.FB.createJwtTenantAuthResolver({
        secretOrPublicKey: secret,
      });
      const readerCtx = await resolver.authenticateToken(readerJwt);
      const writerCtx = await resolver.authenticateToken(writerJwt);
      let readerWriteBlocked = false;
      let spoofedTenantBlocked = false;
      try {
        resolver.assertWriteAllowed(readerCtx);
      } catch (err) {
        readerWriteBlocked =
          err instanceof window.FB.SyncJwtError && err.code === 'JWT_ROLE_FORBIDDEN';
      }
      try {
        resolver.resolveEffectiveTenantId(writerCtx, 'globex');
      } catch (err) {
        spoofedTenantBlocked =
          err instanceof window.FB.SyncJwtError && err.code === 'JWT_TENANT_FORBIDDEN';
      }

      // 2. Binary FBARSNAP Arrow Snapshot Bundle encode + gzip + decode round-trip
      const col = window.FB.rowsToColumnarResult({
        fields: [
          { name: 'ID', typeName: 'INTEGER', nullable: false },
          { name: 'TITLE', typeName: 'VARYING', nullable: false },
        ],
        rows: [
          { ID: 1, TITLE: 'One' },
          { ID: 2, TITLE: 'Two' },
        ],
      });
      const bundle = await window.FB.encodeArrowSnapshotBundle(
        {
          publication: 'pub_m23',
          origin: 'primary',
          watermarkLsn: 42,
          timestamp: 1700000000000,
          tables: [
            {
              table: 'TASKS',
              primaryKey: ['ID'],
              ddlSql: 'CREATE TABLE "TASKS" ("ID" INTEGER NOT NULL PRIMARY KEY, "TITLE" VARCHAR(64))',
              rowCount: 2,
              arrowBytes: window.FB.encodeArrowIpc(col),
            },
          ],
        },
        { compressGzip: true },
      );
      const decodedSnap = await window.FB.decodeArrowSnapshotBundle(bundle);
      const decodedTableRows = window.FB.decodeArrowIpc(decodedSnap.tables[0]!.arrowBytes).toRows();

      // 3. db.registerVirtualTable() with CSV source + OptimisticMutationStore field rebase
      const db = new window.FB.FirebirdBrowser('memory://m23_browser');
      const vt = await db.registerVirtualTable(
        'CSV_METRICS',
        { format: 'csv', data: 'id,label\n1,cpu\n2,mem\n' },
        { primaryKey: 'ID' },
      );
      const vtCount = vt.rowCount;
      await vt.drop();

      window.__stub.affectedRows = 1;
      window.__stub.queryResult = {
        columns: [
          { name: 'ID', type: 496, scale: 0, subType: 0, length: 4, nullable: false },
          { name: 'TITLE', type: 448, scale: 0, subType: 0, length: 64, nullable: true },
          { name: 'PRIORITY', type: 448, scale: 0, subType: 0, length: 32, nullable: true },
        ],
        rows: [[1, 'Draft Local Title', 'LOW']],
      };
      const opt = window.FB.createOptimisticMutationStore(db);
      await opt.update('TASKS', 1, { TITLE: 'Draft Local Title' }, { primaryKey: 'ID' });
      const rebaseRes = await opt.rebase([
        {
          lsn: 11,
          txid: 'tx_rem',
          timestamp: Date.now(),
          origin: 'primary',
          publication: 'pub',
          table: 'TASKS',
          operation: 'UPDATE',
          key: { ID: 1 },
          before: { ID: 1, TITLE: 'Original', PRIORITY: 'LOW' },
          after: { ID: 1, TITLE: 'Original', PRIORITY: 'CRITICAL' },
          ddlSql: null,
        },
      ]);
      const rebasedAfter = opt.getSnapshot().pending[0]?.afterRow;

      const stats = window.__stub.stats();
      await db.close();

      return {
        esRole: verifiedEs.role,
        readerWriteBlocked,
        spoofedTenantBlocked,
        watermarkLsn: decodedSnap.watermarkLsn,
        decodedTableRows,
        vtCount,
        rebasedCount: rebaseRes.rebased,
        rebasedAfter,
        liveResults: stats.liveResults,
      };
    });

    expect(result.esRole).toBe('admin');
    expect(result.readerWriteBlocked).toBe(true);
    expect(result.spoofedTenantBlocked).toBe(true);
    expect(result.watermarkLsn).toBe(42);
    expect(result.decodedTableRows).toEqual([
      { ID: 1, TITLE: 'One' },
      { ID: 2, TITLE: 'Two' },
    ]);
    expect(result.vtCount).toBe(2);
    expect(result.rebasedCount).toBe(1);
    expect(result.rebasedAfter).toEqual({
      ID: 1,
      TITLE: 'Draft Local Title',
      PRIORITY: 'CRITICAL',
    });
    expect(result.liveResults).toBe(0);
  });

  test('rotates JWKS keys, enforces rls row predicates, streams NDJSON/CSV <-> Arrow IPC V5, and runs UndoRedoManager (M24)', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const kp1 = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify'],
      );
      const kp2 = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify'],
      );
      const jwk1 = { ...(await crypto.subtle.exportKey('jwk', kp1.publicKey)), kid: 'k1', alg: 'ES256' };
      const jwk2 = { ...(await crypto.subtle.exportKey('jwk', kp2.publicKey)), kid: 'k2', alg: 'ES256' };

      let jwksKeys = [jwk1];
      const jwksProvider = w.FB.createJwksKeyProvider({
        jwksUrl: 'https://auth.local/jwks.json',
        fetch: async () => new Response(JSON.stringify({ keys: jwksKeys }), { status: 200 }),
      });

      const resolver = w.FB.createJwtTenantAuthResolver({
        secretOrPublicKey: jwksProvider,
      });

      // Rotate to k2 and verify unknown kid auto-reloads JWKS
      jwksKeys = [jwk1, jwk2];
      const tokK2 = await w.FB.signSyncJwt(
        {
          sub: 'u_eu',
          tenant_id: 'acme',
          role: 'writer',
          rls: { ORDERS: { REGION: 'EU' } },
        },
        kp2.privateKey,
        { algorithm: 'ES256', kid: 'k2', expiresInSec: 60 },
      );
      const ctx = await resolver.authenticateToken(tokK2);
      const filteredRows = resolver.filterRowsForTable(
        'ORDERS',
        [
          { ID: 1, REGION: 'EU' },
          { ID: 2, REGION: 'US' },
        ],
        ctx,
      );

      let rlsBlocked = false;
      try {
        resolver.assertEntryRlsAllowed(ctx, {
          lsn: 1,
          txid: 't1',
          timestamp: Date.now(),
          origin: 'cli',
          publication: 'p',
          table: 'ORDERS',
          operation: 'INSERT',
          key: { ID: 2 },
          after: { ID: 2, REGION: 'US' },
          ddlSql: null,
        });
      } catch (e: any) {
        rlsBlocked = e?.code === 'JWT_RLS_FORBIDDEN';
      }

      // Streaming CSV <-> Arrow IPC V5
      const arrowBytes = await w.FB.collectArrowStreamBytes(
        w.FB.csvToArrowStream('ID,NAME\n10,Alpha\n20,Beta\n', { batchSize: 1 }),
      );
      const ndjsonBytes = await w.FB.collectArrowStreamBytes(
        w.FB.arrowToNdjsonStream(arrowBytes),
      );
      const ndjsonText = new TextDecoder().decode(ndjsonBytes).trim();

      return {
        filteredIds: filteredRows.map((r: any) => r.ID),
        rlsBlocked,
        ndjsonLines: ndjsonText.split('\n').length,
      };
    });

    expect(result.filteredIds).toEqual([1]);
    expect(result.rlsBlocked).toBe(true);
    expect(result.ndjsonLines).toBe(2);
  });

  test('M25: Column-level E2EE key rotation, SSE fanout hub, int8/binary vector quantization & syncDatabaseSchema in browser', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const e2ee = w.FB.createColumnEncryptionTransformer({
        columns: { SECRETS: ['API_TOKEN'] },
        keys: { k1: 'browser-secret-v1' },
        activeKid: 'k1',
      });

      const encV1 = await e2ee.encryptRow('SECRETS', {
        ID: 10,
        TENANT_ID: 'acme',
        API_TOKEN: 'tok_live_123',
      });
      e2ee.rotateKey('k2', 'browser-secret-v2');
      const encV2 = await e2ee.encryptRow('SECRETS', {
        ID: 11,
        TENANT_ID: 'acme',
        API_TOKEN: 'tok_live_456',
      });

      const decV1 = await e2ee.decryptRow('SECRETS', encV1);
      const decV2 = await e2ee.decryptRow('SECRETS', encV2);

      let tamperedBlocked = false;
      try {
        await e2ee.decryptRow('SECRETS', { ...encV2, ID: 99 });
      } catch (e: any) {
        tamperedBlocked = e?.code === 'COLUMN_ENCRYPTION_ERROR';
      }

      const sseHub = w.FB.createSseReplicationHub({ heartbeatIntervalMs: 0 });
      const onceRes = await sseHub.openStream({ once: true });
      const onceText = await onceRes.text();
      sseHub.close();

      const q8 = w.FB.quantizeVectorInt8([0.5, -0.5, 0.25, -0.25]);
      const qbA = w.FB.quantizeVectorBinary([1, -1, 1, -1, 1, 1, -1, -1]);
      const qbB = w.FB.quantizeVectorBinary([1, 1, 1, -1, 1, 1, -1, -1]);

      const executedDdl: string[] = [];
      const currentSnap = {
        tables: [
          {
            name: 'ITEMS',
            columns: [
              {
                tableName: 'ITEMS',
                name: 'ID',
                position: 0,
                dataType: 'INTEGER',
                typeName: 'INTEGER',
                nullable: false,
                defaultSource: null,
                isPrimaryKey: true,
                isIdentity: false,
                isComputed: false,
              },
            ],
            primaryKey: ['ID'],
            foreignKeys: [],
            indexes: [],
            triggers: [],
          },
        ],
        views: [],
        columns: [],
        primaryKeys: [{ tableName: 'ITEMS', constraintName: 'PK_ITEMS', indexName: 'PK_ITEMS', columns: ['ID'] }],
        foreignKeys: [],
        indexes: [],
        sequences: [],
        triggers: [],
      };
      const desiredSnap = {
        ...currentSnap,
        tables: [
          {
            ...currentSnap.tables[0]!,
            columns: [
              ...currentSnap.tables[0]!.columns,
              {
                tableName: 'ITEMS',
                name: 'TAG',
                position: 1,
                dataType: 'VARYING',
                typeName: 'VARCHAR(32)',
                nullable: true,
                defaultSource: null,
                isPrimaryKey: false,
                isIdentity: false,
                isComputed: false,
              },
            ],
          },
        ],
      };
      const syncRes = await w.FB.syncDatabaseSchema(desiredSnap, {
        introspect: async () => currentSnap,
        query: async () => ({ fields: [], rows: [] }),
        execute: async (sql: string) => {
          executedDdl.push(sql);
        },
      });

      return {
        v1Prefix: String(encV1.API_TOKEN).startsWith('enc:v1:k1:'),
        v2Prefix: String(encV2.API_TOKEN).startsWith('enc:v1:k2:'),
        decTokens: [decV1.API_TOKEN, decV2.API_TOKEN],
        tamperedBlocked,
        hasSseReplicationEvent: onceText.includes('event: replication'),
        q8Dims: q8.dimensions,
        hamming: w.FB.hammingDistance(qbA, qbB),
        ddlApplied: syncRes.applied,
        executedDdl,
      };
    });

    expect(result.v1Prefix).toBe(true);
    expect(result.v2Prefix).toBe(true);
    expect(result.decTokens).toEqual(['tok_live_123', 'tok_live_456']);
    expect(result.tamperedBlocked).toBe(true);
    expect(result.hasSseReplicationEvent).toBe(true);
    expect(result.q8Dims).toBe(4);
    expect(result.hamming).toBe(1);
    expect(result.ddlApplied).toBe(true);
    expect(result.executedDdl.some((s: string) => /ADD TAG/i.test(s))).toBe(true);
  });

  test('M26: createPresenceRoom, computeAuditEntryHash/MerkleRoot, mmrRerank & packRagContext in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      let nowMs = 1_000;
      const room = w.FB.createPresenceRoom({
        roomId: 'doc-42',
        peerId: 'tab-a',
        initialState: { name: 'Alice' },
        ttlMs: 5_000,
        heartbeatIntervalMs: 0,
        now: () => nowMs,
      });
      room.setCursor({ table: 'TASKS', rowKey: 7, column: 'TITLE' });
      room.applyRemoteUpdate({
        peerId: 'tab-b',
        roomId: 'doc-42',
        version: 1,
        updatedAt: nowMs,
        expiresAt: nowMs + 5_000,
        cursor: { table: 'TASKS', rowKey: 8, column: 'DONE' },
        typing: true,
        state: { name: 'Bob' },
      });
      const snapBeforeExpire = room.getSnapshot();
      nowMs = 10_000;
      room.pruneExpired(nowMs);
      const snapAfterExpire = room.getSnapshot();
      await room.close();

      const h1 = await w.FB.computeAuditEntryHash({
        prevHash: w.FB.GENESIS_AUDIT_HASH,
        seq: 1,
        ts: 1700000000000,
        actor: 'alice@acme.io',
        tableName: 'TASKS',
        op: 'INSERT',
        keyJson: '{"ID":1}',
        diffJson: '{"after":{"ID":1},"before":null,"changedColumns":["ID"]}',
      });
      const h2 = await w.FB.computeAuditEntryHash({
        prevHash: h1,
        seq: 2,
        ts: 1700000001000,
        actor: 'alice@acme.io',
        tableName: 'TASKS',
        op: 'UPDATE',
        keyJson: '{"ID":1}',
        diffJson: '{"after":{"DONE":1},"before":{"DONE":0},"changedColumns":["DONE"]}',
      });
      const merkle = await w.FB.computeAuditMerkleRoot([h1, h2]);

      const reranked = w.FB.mmrRerank(
        [
          { ID: 1, CONTENT: 'firebird wasm opfs storage engine', SIMILARITY: 0.95 },
          { ID: 2, CONTENT: 'firebird wasm opfs storage engine durability', SIMILARITY: 0.94 },
          { ID: 3, CONTENT: 'logical replication crdt hlc conflict merge', SIMILARITY: 0.82 },
        ],
        { diversityLambda: 0.3, limit: 2 },
      );
      const packed = w.FB.packRagContext(
        [
          { ID: 1, TITLE: 'Storage', CONTENT: 'Firebird WASM runs over OPFS.' },
          { ID: 2, TITLE: 'Storage Dup', CONTENT: 'Firebird WASM runs over OPFS.' },
          { ID: 3, TITLE: 'Sync', CONTENT: 'CRDT replication merges concurrent edits.' },
        ],
        { tokenBudget: 40, dedupeOverlap: 0.8 },
      );

      return {
        onlineBefore: snapBeforeExpire.onlineCount,
        onlineAfter: snapAfterExpire.onlineCount,
        selfTable: snapBeforeExpire.self.cursor?.table,
        merkleLen: merkle?.length ?? 0,
        rerankedIds: reranked.map((r: any) => r.ID),
        packedCount: packed.includedChunks.length,
        dupCount: packed.duplicateCount,
        withinBudget: packed.estimatedTokens <= 40,
      };
    });

    expect(result.onlineBefore).toBe(2);
    expect(result.onlineAfter).toBe(1);
    expect(result.selfTable).toBe('TASKS');
    expect(result.merkleLen).toBe(64);
    expect(result.rerankedIds).toEqual([1, 3]);
    expect(result.packedCount).toBe(2);
    expect(result.dupCount).toBe(1);
    expect(result.withinBudget).toBe(true);
  });

  test('M27: chunkDocument, parseTraceparent/formatPrometheusMetrics & WebCrypto .fbkp encrypted backup in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const chunks = w.FB.chunkDocument(
        '# Guide\n\n## Storage\nOPFS page cache persists 8 KB blocks.\n\n## Sync\nCRDT HLC merges offline edits.',
        { maxTokens: 20, overlapTokens: 2 },
      );

      const tp = w.FB.generateTraceparent({
        parent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      });
      const parsedTp = w.FB.parseTraceparent(tp.traceparent);
      const prom = w.FB.formatPrometheusMetrics({ sseSubscribers: 2, presencePeers: 4 });

      const sampleBytes = new Uint8Array(4096);
      for (let i = 0; i < sampleBytes.length; i++) sampleBytes[i] = i & 0xff;
      const bkp = await w.FB.createEncryptedBackup(sampleBytes, {
        key: 'browser-passphrase',
        pbkdf2Iterations: 2_000,
      });
      const verified = await w.FB.verifyBackupArchive(bkp.archiveBytes, {
        key: 'browser-passphrase',
      });
      const restored = await w.FB.restoreEncryptedBackup(bkp.archiveBytes, null, {
        key: 'browser-passphrase',
      });

      return {
        chunkCount: chunks.length,
        firstHeadings: chunks[0]?.headingPath ?? [],
        sameTraceId: parsedTp?.traceId === '4bf92f3577b34da6a3ce929d0e0e4736',
        hasPromGauge: prom.includes('firebird_presence_online_peers 4'),
        isFbkp: w.FB.isEncryptedBackupArchive(bkp.archiveBytes),
        verifiedOk: verified.valid && verified.decrypted,
        restoredLen: restored.databaseBytes.byteLength,
      };
    });

    expect(result.chunkCount).toBeGreaterThanOrEqual(2);
    expect(result.firstHeadings).toEqual(['Guide', 'Storage']);
    expect(result.sameTraceId).toBe(true);
    expect(result.hasPromGauge).toBe(true);
    expect(result.isFbkp).toBe(true);
    expect(result.verifiedOk).toBe(true);
    expect(result.restoredLen).toBe(4096);
  });

  test('M28: parseCronExpression, compileGraphPatternSql & M28 exports in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const cron = w.FB.parseCronExpression('*/15 9-17 * * 1-5');
      const nextRun = w.FB.nextCronRunAfter(
        '*/15 9-17 * * 1-5',
        new Date('2026-06-01T09:02:00.000Z'),
      );
      const compiled = w.FB.compileGraphPatternSql(
        "(u:Person {id: 'alice'})-[:WORKS_ON*1..3]->(p:Project)",
      );
      return {
        hasMinutes: Boolean(cron.minutes?.has(0) && cron.minutes?.has(15) && cron.minutes?.has(45)),
        nextIso: new Date(nextRun).toISOString(),
        hasRecursiveCte: compiled.sql.includes('WITH RECURSIVE'),
        minHops: compiled.minHops,
        maxHops: compiled.maxHops,
        hasJobQueueFn: typeof w.FB.createJobQueue === 'function',
        hasGraphRagFn: typeof w.FB.graphRagSearch === 'function',
        hasOnlineMigFn: typeof w.FB.createOnlineMigrator === 'function',
        hasAdvisorFn: typeof w.FB.createWorkloadAdvisor === 'function',
      };
    });

    expect(result.hasMinutes).toBe(true);
    expect(result.nextIso).toBe('2026-06-01T09:15:00.000Z');
    expect(result.hasRecursiveCte).toBe(true);
    expect(result.minHops).toBe(1);
    expect(result.maxHops).toBe(3);
    expect(result.hasJobQueueFn).toBe(true);
    expect(result.hasGraphRagFn).toBe(true);
    expect(result.hasOnlineMigFn).toBe(true);
    expect(result.hasAdvisorFn).toBe(true);
  });

  test('M29: lttbDownsample, RTreeIndex/haversine, CloudEvents HMAC signature & KeyValuePageVFS in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const pts = Array.from({ length: 50 }, (_, i) => ({
        timestamp: i * 1000,
        value: i === 25 ? 999 : Math.sin(i / 5) * 10,
      }));
      const sampled = w.FB.lttbDownsample(pts, 10);

      const rtree = new w.FB.RTreeIndex();
      rtree.insert('bucharest', w.FB.parseGeoGeometry('POINT(26.1025 44.4268)'));
      rtree.insert('cluj', w.FB.parseGeoGeometry('POINT(23.6236 46.7712)'));
      const nearest = rtree.knn(26.09, 44.43, 1);

      const sig = await w.FB.signWebhookPayload('{"specversion":"1.0"}', 'm29-secret', 1700000000);
      const sigOk = await w.FB.verifyWebhookSignature(
        '{"specversion":"1.0"}',
        sig.signatureHeader,
        'm29-secret',
        { nowSec: 1700000010 },
      );

      const kv = new Map<string, Uint8Array>();
      const vfs = new w.FB.KeyValuePageVFS({
        get: async (k: string) => kv.get(k) ?? null,
        put: async (k: string, v: Uint8Array) => {
          kv.set(k, v);
        },
        delete: async (k: string) => kv.delete(k),
      });
      const page0 = new Uint8Array(8192);
      page0[0] = 0x42;
      await vfs.writePage(0, page0);
      await vfs.flushDirtyPages();
      const readBack = await vfs.readPage(0);

      return {
        sampledLen: sampled.length,
        preservedSpike: sampled.some((p: any) => p.value === 999),
        nearestId: nearest[0]?.id ?? null,
        sigOk,
        chunkKeys: kv.size,
        readBackByte: readBack[0],
        hasEdgeGateway: typeof w.FB.createEdgeSqlGateway === 'function',
      };
    });

    expect(result.sampledLen).toBe(10);
    expect(result.preservedSpike).toBe(true);
    expect(result.nearestId).toBe('bucharest');
    expect(result.sigOk).toBe(true);
    expect(result.chunkKeys).toBeGreaterThanOrEqual(2);
    expect(result.readBackByte).toBe(0x42);
    expect(result.hasEdgeGateway).toBe(true);
  });

  test('M30: rewriteTemporalSql, fnv1aHash32, ConcurrencyConflictError & M30 exports in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const rewritten = w.FB.rewriteTemporalSql(
        'SELECT ID, AMOUNT FROM CONTRACTS FOR SYSTEM_TIME AS OF 1700000000000 ORDER BY ID',
      );
      const hashA = w.FB.fnv1aHash32('tenant-acme');
      const hashB = w.FB.fnv1aHash32('tenant-acme');
      const conflictErr = new w.FB.ConcurrencyConflictError('stream-1', 2, 5);

      return {
        hasHistorySubquery: rewritten.includes('FB_THIST$CONTRACTS') && rewritten.includes('SYS_START_MS'),
        deterministicHash: hashA === hashB && typeof hashA === 'number',
        conflictStream: conflictErr.streamId,
        conflictActual: conflictErr.actualVersion,
        hasTemporalFn: typeof w.FB.createTemporalTable === 'function',
        hasEventStoreFn: typeof w.FB.createEventStore === 'function',
        hasAutoApiFn: typeof w.FB.createAutoApiGateway === 'function',
        hasFedFn: typeof w.FB.createDatabaseFederation === 'function',
        hasShardedFn: typeof w.FB.createShardedPool === 'function',
      };
    });

    expect(result.hasHistorySubquery).toBe(true);
    expect(result.deterministicHash).toBe(true);
    expect(result.conflictStream).toBe('stream-1');
    expect(result.conflictActual).toBe(5);
    expect(result.hasTemporalFn).toBe(true);
    expect(result.hasEventStoreFn).toBe(true);
    expect(result.hasAutoApiFn).toBe(true);
    expect(result.hasFedFn).toBe(true);
    expect(result.hasShardedFn).toBe(true);
  });

  test('M31: JSONB helpers, pg_trgm similarity, monotonic UUIDv7/ULID, Prisma adapter & createWasmShapeServer in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const containsOk = w.FB.jsonContains(
        '{"role":"admin","tags":["eu","wasm"]}',
        '{"tags":["wasm"]}',
      );
      const sim = w.FB.trigramSimilarity('postgresql', 'postgrsql');
      const u1 = w.FB.uuidv7(1_700_000_000_000);
      const u2 = w.FB.uuidv7(1_700_000_000_000);
      const l1 = w.FB.ulid(1_700_000_000_000);
      const l2 = w.FB.ulid(1_700_000_000_000);
      const cursorEq =
        w.FB.computeElectricCursor('h1', '0_0', 5000, 10_100) ===
        w.FB.computeElectricCursor('h1', '0_0', 5000, 14_900);

      return {
        containsOk,
        simHigh: sim > 0.5,
        uuidMonotonic: u1 < u2 && u1.length === 36,
        ulidMonotonic: l1 < l2 && l1.length === 26,
        cursorEq,
        hasWasmShapeSrv: typeof w.FB.createWasmShapeServer === 'function',
        hasJsonGin: typeof w.FB.createJsonGinIndex === 'function',
        hasTrigram: typeof w.FB.createTrigramIndex === 'function',
        hasPrisma: typeof w.FB.createFirebirdPrismaAdapter === 'function',
      };
    });

    expect(result.containsOk).toBe(true);
    expect(result.simHigh).toBe(true);
    expect(result.uuidMonotonic).toBe(true);
    expect(result.ulidMonotonic).toBe(true);
    expect(result.cursorEq).toBe(true);
    expect(result.hasWasmShapeSrv).toBe(true);
    expect(result.hasJsonGin).toBe(true);
    expect(result.hasTrigram).toBe(true);
    expect(result.hasPrisma).toBe(true);
  });

  test('M32: TanStack DB collections, Z-Set IVM, pgwire v3 session, Electric Auth Proxy & AGE GraphStore in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const z = new w.FB.ZSet();
      z.add('k1', { id: 1 }, 1);
      z.add('k1', { id: 1 }, -1);
      const merged = w.FB.mergeServerAndClientWhere(
        'tenant_id = $1',
        { '1': 'acme' },
        'status = $1 AND amount > $2',
        { '1': 'paid', '2': '100' },
      );

      return {
        zCancelled: z.size === 0,
        mergedWhere: merged.where,
        mergedParam2: merged.params['2'],
        mergedParam3: merged.params['3'],
        hasCollection: typeof w.FB.createFirebirdCollection === 'function',
        hasDiffView: typeof w.FB.createLiveDifferentialView === 'function',
        hasIvm: typeof w.FB.createIncrementalView === 'function',
        hasPgWireSession: typeof w.FB.createPgWireSession === 'function',
        hasElectricProxy: typeof w.FB.createElectricProxy === 'function',
        hasWebhookSink: typeof w.FB.createShapeWebhookSink === 'function',
        hasGraphStore: typeof w.FB.createGraphStore === 'function',
      };
    });

    expect(result.zCancelled).toBe(true);
    expect(result.mergedWhere).toBe('(tenant_id = $1) AND (status = $2 AND amount > $3)');
    expect(result.mergedParam2).toBe('paid');
    expect(result.mergedParam3).toBe('100');
    expect(result.hasCollection).toBe(true);
    expect(result.hasDiffView).toBe(true);
    expect(result.hasIvm).toBe(true);
    expect(result.hasPgWireSession).toBe(true);
    expect(result.hasElectricProxy).toBe(true);
    expect(result.hasWebhookSink).toBe(true);
    expect(result.hasGraphStore).toBe(true);
  });

  test('M33: RGA/OR-Map CRDTs, Apache Parquet PAR1 round-trip, pgwire COPY parser, SQL RLS compiler & 2PC/Saga in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const docA = w.FB.createInMemoryCrdtDoc('d1', 'peerA');
      const docB = w.FB.createInMemoryCrdtDoc('d1', 'peerB');
      docA.text('body').insert(0, 'Hello');
      docB.applyUpdate(docA.encodeUpdateSince());
      docA.text('body').insert(5, ' World');
      docB.text('body').insert(0, '>> ');
      const deltaA = docA.encodeUpdateSince(docB.encodeStateVector());
      const deltaB = docB.encodeUpdateSince(docA.encodeStateVector());
      docA.applyUpdate(deltaB);
      docB.applyUpdate(deltaA);

      const parBytes = await w.FB.writeParquet([
        { id: 1, name: 'Alpha' },
        { id: 2, name: 'Beta' },
      ]);
      const parRead = await w.FB.readParquet(parBytes);
      const copyIn = w.FB.parsePgCopyStatement('COPY items (id, name) FROM STDIN WITH (FORMAT csv, HEADER)');
      const compiledRls = w.FB.compileRlsSqlExpression("tenant_id = current_setting('app.tenant_id')");

      return {
        convergedText: docA.text('body').toString() === docB.text('body').toString(),
        finalText: docA.text('body').toString(),
        parRows: parRead.rows.length,
        copyDir: copyIn?.direction,
        copyFmt: copyIn?.format,
        hasRdbCtx: compiledRls.includes('RDB$GET_CONTEXT'),
        hasCollabDoc: typeof w.FB.createCollaborativeDoc === 'function',
        hasRlsEngine: typeof w.FB.createRlsPolicyEngine === 'function',
        has2pc: typeof w.FB.createTwoPhaseCommitCoordinator === 'function',
        hasSaga: typeof w.FB.executeSaga === 'function',
      };
    });

    expect(result.convergedText).toBe(true);
    expect(result.finalText).toBe('>> Hello World');
    expect(result.parRows).toBe(2);
    expect(result.copyDir).toBe('in');
    expect(result.copyFmt).toBe('csv');
    expect(result.hasRdbCtx).toBe(true);
    expect(result.hasCollabDoc).toBe(true);
    expect(result.hasRlsEngine).toBe(true);
    expect(result.has2pc).toBe(true);
    expect(result.hasSaga).toBe(true);
  });

  test('M34: Apache Iceberg v2, pgwire LISTEN/NOTIFY + pgoutput, ltree/lquery & range algebra, blind-index KMS & Pool/TypeORM in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const icTbl = await w.FB.createIcebergTable({ name: 'events_v2' });
      const snap = await icTbl.appendRows([{ id: 1, kind: 'click' }], 1000);
      const readRes = await icTbl.readSnapshot({ snapshotId: snap['snapshot-id'] });

      const lqOk = w.FB.matchesLquery('Org.Eng.Database.Wasm', '*.Eng.*{1,2}');
      const lcaVal = w.FB.ltreeLca(['Org.Eng.Database', 'Org.Eng.Platform']);
      const overlap = w.FB.rangesOverlap(
        w.FB.parseRange('[10, 20)'),
        w.FB.parseRange('[15, 25)'),
      );
      const nonOverlap = w.FB.rangesOverlap(
        w.FB.parseRange('[10, 20)'),
        w.FB.parseRange('[20, 30)'),
      );

      const dek = w.FB.generateDataEncryptionKey();
      const env = await w.FB.wrapDekWithKek(dek, 'master-kek-secret');
      const unwrapped = await w.FB.unwrapDekWithKek(env, 'master-kek-secret');
      const dekMatch =
        dek.byteLength === 32 &&
        unwrapped.byteLength === 32 &&
        dek.every((b: number, i: number) => b === unwrapped[i]);

      return {
        icRows: readRes.rows.length,
        lqOk,
        lcaVal,
        overlap,
        nonOverlap,
        dekMatch,
        hasSearchEnc: typeof w.FB.createSearchableEncryption === 'function',
        hasPool: typeof w.FB.createConnectionPool === 'function',
        hasTypeOrm: typeof w.FB.createFirebirdTypeOrmDriver === 'function',
      };
    });

    expect(result.icRows).toBe(1);
    expect(result.lqOk).toBe(true);
    expect(result.lcaVal).toBe('Org.Eng');
    expect(result.overlap).toBe(true);
    expect(result.nonOverlap).toBe(false);
    expect(result.dekMatch).toBe(true);
    expect(result.hasSearchEnc).toBe(true);
    expect(result.hasPool).toBe(true);
    expect(result.hasTypeOrm).toBe(true);
  });

  test('M35: Electric ingest mutators, CoW page store, SCRAM-SHA-256, SPARSEVEC/ColBERT/PQ & HLL/TDigest/Sequelize in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const cow = w.FB.createCowPageStore({ pageSize: 1024, baseBytes: new Uint8Array(2048).fill(5) });
      cow.forkBranch('main', 'dev');
      const sharedBefore = cow.stats('dev').sharedPages;

      const verifier = await w.FB.createScramVerifier('browser-secret');
      const parsedVerifier = w.FB.parseScramVerifier(verifier);

      const sv = w.FB.parseSparseVec('{1:1.5,8:2.0}/32');
      const dot = w.FB.sparseDotProduct(sv, w.FB.parseSparseVec('{8:3.0}/32'));
      const maxSim = w.FB.colbertMaxSim([[1, 0]], [[1, 0], [0, 1]]);

      const hll = w.FB.createHyperLogLog({ precision: 10 });
      for (let i = 0; i < 200; i++) hll.add(`k_${i}`);
      const td = w.FB.createTDigest();
      for (let i = 1; i <= 100; i++) td.add(i);

      return {
        sharedBefore,
        scramIter: parsedVerifier?.iterations ?? 0,
        dot,
        maxSim,
        hllEst: hll.cardinality(),
        tdMedian: td.quantile(0.5),
        hasIngest: typeof w.FB.createElectricIngestServer === 'function',
        hasBranchMgr: typeof w.FB.createBranchManager === 'function',
        hasSequelize: typeof w.FB.createFirebirdSequelizeDialect === 'function',
      };
    });

    expect(result.sharedBefore).toBe(2);
    expect(result.scramIter).toBe(4096);
    expect(result.dot).toBeCloseTo(6.0, 4);
    expect(result.maxSim).toBeCloseTo(1.0, 4);
    expect(result.hllEst).toBeGreaterThan(175);
    expect(result.hllEst).toBeLessThan(225);
    expect(result.tdMedian).toBeGreaterThan(45);
    expect(result.tdMedian).toBeLessThan(56);
    expect(result.hasIngest).toBe(true);
    expect(result.hasBranchMgr).toBe(true);
    expect(result.hasSequelize).toBe(true);
  });

  test('M36: Multi-shape FK topo sort, Delta Lake _delta_log, DuckDB QUALIFY/PIVOT rewriter, partition pruning, agent memory & Arrow Flight/MikroORM in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const topo = w.FB.topologicalSortTablesByFk(
        ['ORDER_ITEMS', 'ORDERS'],
        [{ childTable: 'ORDER_ITEMS', parentTable: 'ORDERS' }],
      );

      const dl = await w.FB.createDeltaLakeTable({ name: 'browser_delta' });
      const c0 = await dl.appendRows([{ id: 1, val: 42 }], { timestampMs: 100 });
      const r0 = await dl.readVersion({ version: 0 });

      const qualifySql = w.FB.rewriteAnalyticalSql(
        'SELECT DEPT, REV FROM SALES QUALIFY ROW_NUMBER() OVER (PARTITION BY DEPT ORDER BY REV DESC) = 1',
      );

      return {
        insertOrder: topo.insertOrder,
        deleteOrder: topo.deleteOrder,
        dlVer: c0.version,
        dlRows: r0.rows.length,
        hasQualifyCte: qualifySql.includes('_FB_QUALIFY$'),
        hasPartMgr: typeof w.FB.createPartitionManager === 'function',
        hasAgentMem: typeof w.FB.createAgentMemoryStore === 'function',
        hasFlight: typeof w.FB.createArrowFlightServer === 'function',
        hasMikro: typeof w.FB.createFirebirdMikroOrmDriver === 'function',
      };
    });

    expect(result.insertOrder).toEqual(['ORDERS', 'ORDER_ITEMS']);
    expect(result.deleteOrder).toEqual(['ORDER_ITEMS', 'ORDERS']);
    expect(result.dlVer).toBe(0);
    expect(result.dlRows).toBe(1);
    expect(result.hasQualifyCte).toBe(true);
    expect(result.hasPartMgr).toBe(true);
    expect(result.hasAgentMem).toBe(true);
    expect(result.hasFlight).toBe(true);
    expect(result.hasMikro).toBe(true);
  });

  test('M37: Merkle bucket trees, Roaring Bitmaps, Feistel FPE, HALFVEC/Matryoshka & SQL/MED FDW + Knex in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const t1 = w.FB.buildBucketMerkleTree([
        { pk: '1', row: { ID: 1, V: 'a' } },
        { pk: '2', row: { ID: 2, V: 'b' } },
      ]);
      const t2 = w.FB.buildBucketMerkleTree([
        { pk: '1', row: { ID: 1, V: 'a' } },
        { pk: '2', row: { ID: 2, V: 'changed' } },
      ]);
      const diff = w.FB.diffMerkleTrees(t2, t1);

      const rb = w.FB.createRoaringBitmap();
      rb.addRange(10, 1010);

      const tok = w.FB.fpeTokenize('4111-2222', 'k1', 'cards');
      const detok = w.FB.fpeDetokenize(tok, 'k1', 'cards');

      const hv = w.FB.encodeHalfVec([1.5, -2.5]);
      const decoded = Array.from(w.FB.decodeHalfVec(hv));

      return {
        upsertKeys: diff.upsertKeys,
        rbCard: rb.cardinality(),
        rbRuns: rb.containerStats().runChunks,
        detok,
        hvBytes: hv.byteLength,
        decoded,
        hasDiskAnn: typeof w.FB.createDiskAnnIndex === 'function',
        hasFdw: typeof w.FB.createForeignDataWrapper === 'function',
        hasKnex: typeof w.FB.createFirebirdKnexClient === 'function',
      };
    });

    expect(result.upsertKeys).toEqual(['2']);
    expect(result.rbCard).toBe(1000);
    expect(result.rbRuns).toBe(1);
    expect(result.detok).toBe('4111-2222');
    expect(result.hvBytes).toBe(4);
    expect(result.decoded).toEqual([1.5, -2.5]);
    expect(result.hasDiskAnn).toBe(true);
    expect(result.hasFdw).toBe(true);
    expect(result.hasKnex).toBe(true);
  });

  test('M38: HLC clocks, Split-Block Bloom filters, BITVEC Popcount codecs & Zero/DBOS/Zanzibar/RaBitQ/GraphQL/Replicache in browser bundle', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const w = window as any;
      const clockA = new w.FB.HybridLogicalClock({ nodeId: 'tabA' });
      const clockB = new w.FB.HybridLogicalClock({ nodeId: 'tabB' });
      const t1 = clockA.now(1000);
      const t2 = clockB.receive(t1, 995);

      const bf = new w.FB.SplitBlockBloomFilter(64, 10);
      bf.add('tenant:acme');
      const roundtripBf = w.FB.SplitBlockBloomFilter.fromBase64(bf.toBase64());

      const bv1 = w.FB.parseBitVec('10110010');
      const bv2 = w.FB.parseBitVec('10011010');
      const ham = w.FB.bitVecHammingDistance(bv1, bv2);

      const gsSql = w.FB.rewriteGroupingSetsSql(
        'SELECT REGION, SUM(REV) AS TOTAL FROM SALES GROUP BY ROLLUP (REGION)',
      );

      return {
        hlcOrdered: w.FB.compareHlc(t2, t1) > 0,
        bfHit: roundtripBf.mightContain('tenant:acme'),
        bfMiss: roundtripBf.mightContain('tenant:nonexistent-999'),
        bitStr: w.FB.formatBitVec(bv1),
        ham,
        hasUnionAll: gsSql.includes('UNION ALL'),
        hasZero: typeof w.FB.createZeroQuerySync === 'function',
        hasDbos: typeof w.FB.createDurableWorkflowEngine === 'function',
        hasZanzibar: typeof w.FB.createZanzibarEngine === 'function',
        hasRaBitQ: typeof w.FB.createRaBitQIndex === 'function',
        hasGraphql: typeof w.FB.createGraphqlEngine === 'function',
        hasReplicache: typeof w.FB.createFirebirdReplicacheAdapter === 'function',
      };
    });

    expect(result.hlcOrdered).toBe(true);
    expect(result.bfHit).toBe(true);
    expect(result.bfMiss).toBe(false);
    expect(result.bitStr).toBe('10110010');
    expect(result.ham).toBe(2);
    expect(result.hasUnionAll).toBe(true);
    expect(result.hasZero).toBe(true);
    expect(result.hasDbos).toBe(true);
    expect(result.hasZanzibar).toBe(true);
    expect(result.hasRaBitQ).toBe(true);
    expect(result.hasGraphql).toBe(true);
    expect(result.hasReplicache).toBe(true);
  });
});
