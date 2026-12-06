/**
 * browser-repl.spec.ts – the <firebird-repl> element (firebird-wasm/repl)
 * driven by the keyboard, against the real engine.
 *
 * The build without threads on the page thread, as in
 * browser-frameworks.spec.ts, whose harness and bundle this shares.
 */

import { test, expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

const ST_JS = path.resolve(__dirname, '../../packages/firebird-wasm/dist/wasm/firebird-embedded-st.js');
const stAvailable = fs.existsSync(ST_JS);

/* eslint-disable @typescript-eslint/no-explicit-any */

async function openRepl(page: Page, name: string): Promise<Locator> {
  await page.goto('/no-isolation/browser-harness-frameworks-st');
  await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));
  await page.evaluate((dbName) => {
    const w = window as any;
    w.Frameworks.FBRepl.defineFirebirdRepl();
    const repl = document.createElement('firebird-repl') as any;
    repl.db = new w.FB.FirebirdBrowser(dbName);
    w.runs = [];
    repl.addEventListener('firebird-repl-run', (e: CustomEvent) => w.runs.push(e.detail.length));
    document.getElementById('app')!.replaceChildren(repl);
  }, name);
  return page.locator('firebird-repl');
}

/** Type `sql` into the editor and run it with Ctrl+Enter. */
async function runTyped(repl: Locator, sql: string): Promise<void> {
  const editor = repl.locator('textarea');
  await editor.fill(sql);
  await editor.press('Control+Enter');
}

test.describe('<firebird-repl>', () => {
  test.skip(!stAvailable, 'firebird-embedded-st not built – run npm run build:wasm first');
  test.setTimeout(120_000);

  test('runs a script statement by statement, and shows rows as a table', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-script');
    await runTyped(repl, [
      'CREATE TABLE t (id INTEGER, name VARCHAR(20), note VARCHAR(20));',
      "INSERT INTO t VALUES (1, 'alpha', NULL);",
      "INSERT INTO t VALUES (2, 'beta', 'b');",
      'SELECT id, name, note FROM t ORDER BY id;',
    ].join('\n'));

    await expect(repl.locator('.entry')).toHaveCount(4);
    await expect(repl.locator('.entry .meta').nth(0)).toContainText('done');
    await expect(repl.locator('.entry .meta').nth(1)).toContainText('1 row affected');
    await expect(repl.locator('.entry .meta').nth(3)).toContainText('2 rows');
    await expect(repl.locator('th')).toHaveText(['ID', 'NAME', 'NOTE']);
    await expect(repl.locator('tbody tr')).toHaveCount(2);
    await expect(repl.locator('tbody tr').nth(0).locator('td')).toHaveText(['1', 'alpha', 'NULL']);
    await expect(repl.locator('td.null')).toHaveCount(1);
    // The editor empties once its text has run.
    await expect(repl.locator('textarea')).toHaveValue('');
  });

  test('stops a script at its first error, and shows it', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-error');
    await runTyped(repl, 'CREATE TABLE t (id INTEGER);\nSELECT * FROM missing;\nINSERT INTO t VALUES (1);');

    await expect(repl.locator('.entry')).toHaveCount(2);
    await expect(repl.locator('.error')).toContainText(/MISSING/i);

    // The INSERT after the error never ran.
    const rows = await repl.evaluate(async (el: any) => (await el.run('SELECT COUNT(*) FROM t'))[0].rows);
    expect(rows).toEqual([[0]]);
  });

  test('runs PSQL written with SET TERM', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-psql');
    await runTyped(repl, [
      'SET TERM ^ ;',
      'CREATE PROCEDURE twice (n INTEGER) RETURNS (r INTEGER) AS',
      'BEGIN',
      '  r = n * 2;',
      '  SUSPEND;',
      'END^',
      'SET TERM ; ^',
      'SELECT r FROM twice(21);',
    ].join('\n'));

    await expect(repl.locator('.entry')).toHaveCount(2);
    await expect(repl.locator('tbody td')).toHaveText(['42']);
  });

  test('walks the history with ArrowUp and ArrowDown', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-history');
    const editor = repl.locator('textarea');
    // Each run finished before the next is typed: a Ctrl+Enter while one is
    // running is ignored, and its text stays in the editor.
    await runTyped(repl, 'SELECT 1 FROM RDB$DATABASE');
    await expect(repl.locator('.entry')).toHaveCount(1);
    await runTyped(repl, 'SELECT 2 FROM RDB$DATABASE');
    await expect(repl.locator('.entry')).toHaveCount(2);

    await editor.fill('draft');
    await editor.press('ArrowUp');
    await expect(editor).toHaveValue('SELECT 2 FROM RDB$DATABASE');
    await editor.press('ArrowUp');
    await expect(editor).toHaveValue('SELECT 1 FROM RDB$DATABASE');
    await editor.press('ArrowDown');
    await editor.press('ArrowDown');
    await expect(editor).toHaveValue('draft');
  });

  test('writes values as text: markup in a row stays markup', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-markup');
    const payload = '<img src=x onerror="window.injected=1">';
    await repl.evaluate(async (el: any, value) => {
      await el.db.exec('CREATE TABLE t (v VARCHAR(100))');
      await el.db.exec('INSERT INTO t VALUES (?)', [value]);
    }, payload);
    await runTyped(repl, 'SELECT v FROM t');

    await expect(repl.locator('tbody td')).toHaveText([payload]);
    await expect(repl.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).injected)).toBeUndefined();
  });

  test('explains queries with the Explain button and repl.explain() without executing them', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-explain');
    await runTyped(repl, [
      'CREATE TABLE items (id INTEGER NOT NULL PRIMARY KEY, name VARCHAR(20));',
      "INSERT INTO items VALUES (1, 'alpha');",
    ].join('\n'));
    await expect(repl.locator('.entry')).toHaveCount(2);

    const editor = repl.locator('textarea');
    await editor.fill("SELECT id, name FROM items WHERE id = 1;\nINSERT INTO items VALUES (2, 'beta');");
    await repl.locator('button.explain').click();

    await expect(repl.locator('.entry')).toHaveCount(4);
    await expect(repl.locator('.entry .plan').nth(0)).toContainText(/PLAN\s*\(.*ITEMS"?\s+INDEX/i);
    await expect(repl.locator('.entry .meta').nth(2)).toContainText('plan');

    // Detailed plan via repl.explain(script, { detailed: true })
    const detailed = await repl.evaluate(async (el: any) => {
      const entries = await el.explain('SELECT id, name FROM items', { detailed: true });
      return entries[0].plan;
    });
    expect(detailed).toMatch(/Select Expression/i);
    expect(detailed).toMatch(/ITEMS/i);

    // Explaining INSERT INTO items VALUES (2, 'beta') did not insert row 2
    const rows = await repl.evaluate(async (el: any) => (await el.run('SELECT COUNT(*) FROM items'))[0].rows);
    expect(rows).toEqual([[1]]);
  });

  test('inspects database diagnostics with the Info button and repl.info()', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-info');
    await runTyped(repl, 'CREATE TABLE info_test (id INTEGER)');
    await expect(repl.locator('.entry')).toHaveCount(1);

    await repl.locator('button.info').click();
    await expect(repl.locator('.entry')).toHaveCount(2);
    await expect(repl.locator('.entry .meta').nth(1)).toContainText('info');
    await expect(repl.locator('.entry').nth(1).locator('tbody')).toContainText('Page size');
    await expect(repl.locator('.entry').nth(1).locator('tbody')).toContainText('8192');
    await expect(repl.locator('.entry').nth(1).locator('tbody')).toContainText('Oldest active (OAT)');

    const info = await repl.evaluate(async (el: any) => (await el.info()).info);
    expect(info.pageSize).toBe(8192);
    expect(info.allocatedPages).toBeGreaterThan(0);
    expect(info.databaseSizeBytes).toBe(info.pageSize * info.allocatedPages);
  });

  test('sweeps the database with the Sweep button and repl.sweep()', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-sweep');
    await runTyped(repl, [
      'CREATE TABLE sweep_test (id INTEGER NOT NULL PRIMARY KEY, val VARCHAR(40));',
      "INSERT INTO sweep_test VALUES (1, 'v1');",
      "UPDATE sweep_test SET val = 'v2' WHERE id = 1;",
    ].join('\n'));
    await expect(repl.locator('.entry')).toHaveCount(3);

    await repl.locator('button.sweep').click();
    await expect(repl.locator('.entry')).toHaveCount(4);
    await expect(repl.locator('.entry .meta').nth(3)).toContainText('sweep');
    await expect(repl.locator('.entry').nth(3).locator('tbody')).toContainText('Tables scanned');
    await expect(repl.locator('.entry').nth(3).locator('tbody')).toContainText('OIT (before → after)');

    const sweep = await repl.evaluate(async (el: any) => (await el.sweep()).sweep);
    expect(sweep.tablesScanned).toBeGreaterThanOrEqual(1);
    expect(sweep.after.pageSize).toBe(8192);
    expect(sweep.durationMs).toBeGreaterThanOrEqual(0);
  });

  test('opens the interactive Schema Inspector & Migration Viewer with Schema and Migrations buttons', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-schema-inspector');
    await repl.evaluate(async (el: any) => {
      await el.db.migrate([
        {
          version: 1,
          name: 'create_authors',
          up: 'CREATE TABLE authors (id INTEGER NOT NULL PRIMARY KEY, name VARCHAR(60) NOT NULL)',
        },
        {
          version: 2,
          name: 'add_author_idx',
          up: 'CREATE INDEX idx_authors_name ON authors (name)',
        },
      ]);
    });

    await repl.locator('button.schema').click();
    await expect(repl.locator('.inspector')).toBeVisible();
    await expect(repl.locator('.inspector .schema-table-name')).toHaveText(['AUTHORS']);
    await expect(repl.locator('.inspector .schema-indexes')).toContainText('IDX_AUTHORS_NAME');

    await repl.locator('.inspector button.schema-query-btn').click();
    await expect(repl.locator('textarea')).toHaveValue('SELECT * FROM AUTHORS;');

    await repl.locator('button.migrations').click();
    await expect(repl.locator('.inspector .inspector-migrations')).toContainText('Current version: 2 · 2 applied');
    await expect(repl.locator('.inspector .migration-item')).toHaveCount(2);
    await expect(repl.locator('.inspector .migration-item').nth(0)).toContainText('create_authors');
    await expect(repl.locator('.inspector .migration-item').nth(1)).toContainText('add_author_idx');
  });

  test('inspects Arrow IPC vector layouts and live sync status with the Arrow button, repl.inspectArrow(), and repl.syncHandle', async ({ page }) => {
    const repl = await openRepl(page, 'memory://repl-arrow-sync');
    await runTyped(repl, [
      'CREATE TABLE metrics (id INTEGER NOT NULL PRIMARY KEY, label VARCHAR(30), val DOUBLE PRECISION);',
      "INSERT INTO metrics VALUES (1, 'cpu', 42.5);",
      "INSERT INTO metrics VALUES (2, 'mem', NULL);",
    ].join('\n'));
    await expect(repl.locator('.entry')).toHaveCount(3);

    await repl.evaluate((el: any) => {
      el.syncHandle = {
        mode: 'native',
        stats: async () => ({
          primaryLsn: 18,
          replicaWatermark: 18,
          lagEntries: 0,
          conflictsResolved: 1,
        }),
      };
    });

    const editor = repl.locator('textarea');
    await editor.fill('SELECT id, label, val FROM metrics ORDER BY id');
    await repl.locator('button.arrow').click();

    await expect(repl.locator('.inspector')).toBeVisible();
    await expect(repl.locator('.inspector .inspector-arrow')).toContainText('Apache Arrow IPC V5 & Columnar Vectors');
    await expect(repl.locator('.inspector .inspector-arrow')).toContainText('2 rows · 3 vectors');
    await expect(repl.locator('.inspector .inspector-arrow')).toContainText('int32 (INTEGER)');
    await expect(repl.locator('.inspector .inspector-arrow')).toContainText('float64 (DOUBLE)');
    await expect(repl.locator('.inspector .inspector-arrow')).toContainText('ONLINE (native) · LSN 18/18 · lag 0');
    await expect(repl.locator('.inspector button.arrow-export-btn')).toBeVisible();
    await expect(repl.locator('.inspector button.arrow-import-btn')).toBeVisible();

    // Round-trip Arrow IPC V5 export & zero-copy import into a new table via repl.exportArrow() + repl.importArrow()
    const roundTrip = await repl.evaluate(async (el: any) => {
      const arrowBytes = await el.exportArrow('SELECT id, label, val FROM metrics ORDER BY id');
      const importRes = await el.importArrow('METRICS_COPY', arrowBytes, {
        createTable: true,
        primaryKey: 'ID',
      });
      const entries = await el.run('SELECT id, label, val FROM METRICS_COPY ORDER BY id');
      return {
        exportedBytes: arrowBytes.byteLength,
        rowsIngested: importRes.rowsIngested,
        tableCreated: importRes.tableCreated,
        copiedRows: entries[0].rows,
      };
    });

    expect(roundTrip.exportedBytes).toBeGreaterThan(64);
    expect(roundTrip.rowsIngested).toBe(2);
    expect(roundTrip.tableCreated).toBe(true);
    expect(roundTrip.copiedRows).toEqual([
      [1, 'cpu', 42.5],
      [2, 'mem', null],
    ]);
  });

  test('edits result cells optimistically, renders pending row badges, and inspects/reverts the Outbox', async ({
    page,
  }) => {
    const repl = await openRepl(page, 'memory://repl-outbox');

    await repl.evaluate(async (el: any) => {
      const w = window as any;
      await el.run(
        "CREATE TABLE tasks (id INTEGER NOT NULL PRIMARY KEY, title VARCHAR(64)); INSERT INTO tasks VALUES (1, 'Initial Title');",
      );
      el.optimisticStore = w.FB.createOptimisticMutationStore(el.db, {
        persist: true,
      });
      el.editableTable = { table: 'TASKS', primaryKey: 'ID' };
    });

    await repl.evaluate(async (el: any) => {
      await el.editCell('TASKS', 1, 'TITLE', 'Optimistic Edited Title', 'ID');
      await el.run('SELECT id, title FROM tasks ORDER BY id');
    });

    await expect(repl.locator('tr.fb-repl-row-optimistic')).toHaveCount(1);
    await expect(repl.locator('.fb-repl-optimistic-badge')).toContainText('pending');
    await expect(repl.locator('tr.fb-repl-row-optimistic')).toContainText('Optimistic Edited Title');

    await repl.locator('button.outbox').click();
    await expect(repl.locator('.inspector .inspector-outbox')).toContainText('1 pending');
    await expect(repl.locator('.inspector .outbox-item')).toContainText('UPDATE TASKS');

    await repl.locator('.inspector button.outbox-revert-all-btn').click();
    await expect(repl.locator('.inspector .inspector-outbox')).toContainText('0 pending');

    const afterRevert = await repl.evaluate(async (el: any) => {
      const entries = await el.run('SELECT id, title FROM tasks ORDER BY id');
      return entries[0].rows;
    });
    expect(afterRevert).toEqual([[1, 'Initial Title']]);
  });

  test('supports local-first Undo/Redo toolbar controls and inspects/refreshes Materialized Views', async ({
    page,
  }) => {
    const repl = await openRepl(page, 'memory://repl-m24');

    await repl.evaluate(async (el: any) => {
      const w = window as any;
      await el.run(
        "CREATE TABLE tasks (id INTEGER NOT NULL PRIMARY KEY, title VARCHAR(64)); INSERT INTO tasks VALUES (1, 'Original');",
      );
      await el.db.createMaterializedView(
        'MV_TASK_COUNT',
        'SELECT CAST(COUNT(*) AS INTEGER) AS TOTAL_TASKS FROM tasks',
        { refreshStrategy: 'manual' },
      );
      const opt = w.FB.createOptimisticMutationStore(el.db);
      el.optimisticStore = opt;
      el.undoRedoManager = w.FB.createUndoRedoManager(el.db, { optimisticStore: opt });
      el.editableTable = { table: 'TASKS', primaryKey: 'ID' };
    });

    await repl.evaluate(async (el: any) => {
      await el.editCell('TASKS', 1, 'TITLE', 'Edited Once', 'ID');
    });

    await expect(repl.locator('button.undo')).toBeEnabled();
    await repl.locator('button.undo').click();
    await expect(repl.locator('button.redo')).toBeEnabled();

    const afterUndo = await repl.evaluate(async (el: any) => {
      const res = await el.run('SELECT id, title FROM tasks WHERE id = 1');
      return res[0].rows;
    });
    expect(afterUndo).toEqual([[1, 'Original']]);

    await repl.locator('button.redo').click();
    const afterRedo = await repl.evaluate(async (el: any) => {
      const res = await el.run('SELECT id, title FROM tasks WHERE id = 1');
      return res[0].rows;
    });
    expect(afterRedo).toEqual([[1, 'Edited Once']]);

    // Insert a second row and refresh Materialized View from Schema Inspector
    await repl.evaluate(async (el: any) => {
      await el.run("INSERT INTO tasks VALUES (2, 'Second Task')");
    });
    await repl.locator('button.schema').click();
    await expect(repl.locator('.inspector .schema-matview')).toContainText('MV_TASK_COUNT');
    await repl.locator('.inspector button.matview-refresh-btn').click();
    await expect(repl.locator('.inspector .schema-matview')).toContainText('1 rows');

    const mvCount = await repl.evaluate(async (el: any) => {
      const res = await el.run('SELECT TOTAL_TASKS FROM MV_TASK_COUNT');
      return res[0].rows;
    });
    expect(mvCount).toEqual([[2]]);
  });

  test('M25: inspects persisted HNSW/BM25 search indexes and previews/applies declarative schema diff in <firebird-repl>', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m25', { types: { binary: true } });
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      await db.execute(
        'CREATE TABLE DOCS (ID INTEGER NOT NULL PRIMARY KEY, TITLE VARCHAR(100), EMB VARBINARY(12))',
      );
      await db.execute('INSERT INTO DOCS VALUES (?, ?, ?)', [
        1,
        'Vector FTS Inspector Doc',
        w.FB.encodeVector([1, 0, 0]),
      ]);

      await w.FB.createVectorIndex(db, {
        table: 'DOCS',
        column: 'EMB',
        quantization: 'int8',
        persist: true,
      });
      await w.FB.createFtsIndex(db, {
        table: 'DOCS',
        columns: ['TITLE'],
        persist: true,
      });

      const indexes = await repl.searchIndexes();
      const diffPreview = await repl.previewSchemaDiff(
        'CREATE TABLE DOCS (ID INTEGER NOT NULL PRIMARY KEY, TITLE VARCHAR(100), EMB VARBINARY(12), CATEGORY VARCHAR(32));',
      );
      const inspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';
      await repl.applySchemaPush(
        'CREATE TABLE DOCS (ID INTEGER NOT NULL PRIMARY KEY, TITLE VARCHAR(100), EMB VARBINARY(12), CATEGORY VARCHAR(32));',
      );
      const afterCols = (await db.introspect()).tables[0]?.columns.map((c: any) => c.name);
      await db.close();

      return {
        indexCount: indexes.length,
        previewStatements: diffPreview?.statements ?? [],
        inspectorText,
        afterCols,
      };
    });

    expect(outcome.indexCount).toBe(2);
    expect(outcome.previewStatements.some((s: string) => /ADD CATEGORY/i.test(s))).toBe(true);
    expect(outcome.inspectorText).toContain('Search Indexes (Vector HNSW & BM25 FTS)');
    expect(outcome.inspectorText).toContain('int8');
    expect(outcome.afterCols).toEqual(['ID', 'TITLE', 'EMB', 'CATEGORY']);
  });

  test('M26: renders collaborative presence badges and verifies cryptographic FB_AUDIT_LOG$ hash chain', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m26');
      repl.db = db;

      const room = w.FB.createPresenceRoom({
        roomId: 'repl-collab',
        peerId: 'editor-1',
        initialState: { name: 'Alice' },
        heartbeatIntervalMs: 0,
      });
      room.setCursor({ table: 'NOTES', rowKey: 1, column: 'BODY' });
      room.applyRemoteUpdate({
        peerId: 'editor-2',
        roomId: 'repl-collab',
        version: 1,
        updatedAt: Date.now(),
        expiresAt: Date.now() + 30_000,
        cursor: { table: 'NOTES', rowKey: 2, column: 'BODY' },
        typing: true,
        state: { name: 'Bob' },
      });
      repl.presenceRoom = room;
      document.getElementById('app')!.replaceChildren(repl);

      await db.execute('CREATE TABLE NOTES (ID INTEGER NOT NULL PRIMARY KEY, BODY VARCHAR(100))');
      const audit = w.FB.createAuditLog(db, { actorResolver: () => 'alice@acme.io' });
      const notesRepo = audit.wrapTable(db.table('NOTES'));
      await notesRepo.insert({ ID: 1, BODY: 'Signed genesis note' });
      await notesRepo.update(1, { BODY: 'Updated audited note' });

      const validReport = await repl.verifyAuditChain();
      const validInspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';
      const badgeCount = repl.shadowRoot?.querySelectorAll('.presence-peer-badge').length ?? 0;

      // Tamper with SEQ 1 directly in SQL and verify detection
      await db.execute(`UPDATE "FB_AUDIT_LOG$" SET ACTOR = 'mallory@evil.io' WHERE SEQ = 1`);
      const tamperedReport = await repl.verifyAuditChain();
      const tamperedInspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';

      await room.close();
      await db.close();

      return {
        validOk: validReport?.valid,
        checkedCount: validReport?.checkedCount,
        badgeCount,
        validInspectorText,
        tamperedOk: tamperedReport?.valid,
        tamperedSeq: tamperedReport?.tamperedAtSeq,
        tamperedInspectorText,
      };
    });

    expect(outcome.validOk).toBe(true);
    expect(outcome.checkedCount).toBe(2);
    expect(outcome.badgeCount).toBe(2);
    expect(outcome.validInspectorText).toContain('Alice (editor-1)');
    expect(outcome.validInspectorText).toContain('Bob (editor-2)');
    expect(outcome.validInspectorText).toContain('VALID · 2 records');
    expect(outcome.tamperedOk).toBe(false);
    expect(outcome.tamperedSeq).toBe(1);
    expect(outcome.tamperedInspectorText).toContain('TAMPERED at SEQ #1');
  });

  test('M27: inspects MCP Agent tools & exports OpenMetrics / Prometheus telemetry in <firebird-repl>', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m27');
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      await repl.run('CREATE TABLE M27_ITEMS (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(40))');
      await repl.run("INSERT INTO M27_ITEMS VALUES (1, 'mcp-otel')");

      const roTools = repl.mcpTools().map((t: any) => t.name);
      const rwTools = repl.mcpTools({ allowWrites: true }).map((t: any) => t.name);
      const promText = await repl.prometheusMetrics();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';
      const badgeCount = repl.shadowRoot?.querySelectorAll('.mcp-tool-badge').length ?? 0;

      await db.close();
      return { roTools, rwTools, promText, inspectorText, badgeCount };
    });

    expect(outcome.roTools).toEqual([
      'list_tables',
      'describe_table',
      'read_query',
      'explain_query',
      'hybrid_search',
    ]);
    expect(outcome.rwTools).toContain('write_query');
    expect(outcome.badgeCount).toBe(5);
    expect(outcome.promText).toContain('firebird_queries_total');
    expect(outcome.inspectorText).toContain('MCP Agent Tools');
    expect(outcome.inspectorText).toContain('OpenTelemetry & Prometheus /metrics');
  });

  test('M28: runs Adaptive Index Advisor & inspects Durable Job Queue (FB_JOB_QUEUE$) in <firebird-repl>', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m28');
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      await repl.run('CREATE TABLE TENANTS (ID INTEGER NOT NULL PRIMARY KEY)');
      await repl.run(
        'CREATE TABLE M28_ORDERS (ID INTEGER NOT NULL PRIMARY KEY, CUSTOMER_EMAIL VARCHAR(80), TENANT_ID INTEGER)',
      );
      await repl.run("INSERT INTO M28_ORDERS VALUES (1, 'ada@acme.io', 42)");

      const emptyJq = await repl.jobQueueStats();
      const queue = w.FB.createJobQueue(db);
      await queue.enqueue('email.send', { to: 'ada@acme.io' });
      const activeJq = await repl.jobQueueStats();

      const report = await repl.adviseWorkload([
        "SELECT * FROM M28_ORDERS WHERE CUSTOMER_EMAIL = 'ada@acme.io'",
      ]);
      const inspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';
      const ddlBtn = repl.shadowRoot?.querySelector('.advisor-load-ddl-btn') as HTMLButtonElement | null;
      ddlBtn?.click();
      const loadedEditorVal = repl.value;

      await db.close();
      return {
        emptyPending: emptyJq?.pending ?? -1,
        activePending: activeJq?.pending ?? -1,
        recKinds: (report?.recommendations ?? []).map((r: any) => r.kind),
        inspectorText,
        loadedEditorVal,
      };
    });

    expect(outcome.emptyPending).toBe(0);
    expect(outcome.activePending).toBe(1);
    expect(outcome.recKinds).toContain('MISSING_FILTER_INDEX');
    expect(outcome.recKinds).toContain('UNINDEXED_FOREIGN_KEY');
    expect(outcome.inspectorText).toContain('Adaptive Index & Workload Advisor');
    expect(outcome.inspectorText).toContain('Durable Job Queue (FB_JOB_QUEUE$)');
    expect(outcome.loadedEditorVal).toContain('CREATE INDEX');
  });

  test('M29: inspects Spatial R-Tree Indexes (FB_SPATIAL_INDEX$) & Time-Series Policies (FB_TS_POLICIES$) in <firebird-repl>', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m29');
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      await repl.run(
        'CREATE TABLE SENSORS (ID INTEGER NOT NULL PRIMARY KEY, TS_MS BIGINT NOT NULL, TEMP DOUBLE PRECISION NOT NULL, GEOM VARCHAR(128))',
      );
      await repl.run("INSERT INTO SENSORS VALUES (1, 1000, 22.5, 'POINT(26.1025 44.4268)')");

      const emptySpatial = await repl.spatialIndexes();
      const emptyTs = await repl.timeSeriesPolicies();

      const spIdx = await w.FB.createSpatialIndex(db, {
        table: 'SENSORS',
        column: 'GEOM',
        keyColumn: 'ID',
      });
      spIdx.dispose();

      const tsStore = w.FB.createTimeSeriesStore(db);
      await tsStore.registerPolicy({
        name: 'sensor_1m_rollup',
        table: 'SENSORS',
        timeColumn: 'TS_MS',
        valueColumn: 'TEMP',
        bucketInterval: '1m',
        retention: '7d',
      });

      await repl.schema();
      const activeSpatial = await repl.spatialIndexes();
      const activeTs = await repl.timeSeriesPolicies();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';

      await db.close();
      return {
        emptySpatialLen: emptySpatial.length,
        emptyTsLen: emptyTs.length,
        activeSpatialCount: activeSpatial[0]?.itemCount ?? 0,
        activeTsName: activeTs[0]?.name ?? '',
        inspectorText,
      };
    });

    expect(outcome.emptySpatialLen).toBe(0);
    expect(outcome.emptyTsLen).toBe(0);
    expect(outcome.activeSpatialCount).toBe(1);
    expect(outcome.activeTsName).toBe('sensor_1m_rollup');
    expect(outcome.inspectorText).toContain('Spatial R-Tree Indexes (FB_SPATIAL_INDEX$)');
    expect(outcome.inspectorText).toContain('Time-Series Policies (FB_TS_POLICIES$)');
  });

  test('M30: inspects System-Versioned Temporal Tables (FB_TEMPORAL_META$) & CQRS Event Projections (FB_EVENT_PROJECTIONS$) in <firebird-repl>', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m30');
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      await repl.run('CREATE TABLE LEDGER (ID INTEGER NOT NULL PRIMARY KEY, BALANCE INTEGER NOT NULL)');
      await repl.run('INSERT INTO LEDGER VALUES (1, 500)');

      const emptyTemporal = await repl.temporalTables();
      const emptyProj = await repl.eventProjections();

      const tmp = w.FB.createTemporalTable(db, { table: 'LEDGER', primaryKey: 'ID', initialNowMs: 1000 });
      await tmp.enable();

      const evStore = w.FB.createEventStore(db);
      await evStore.appendToStream('acct-1', [{ type: 'Credited', payload: { amount: 50 } }]);
      evStore.registerProjection({
        name: 'ledger_summary',
        handler: async () => {},
      });
      await evStore.runProjections();
      evStore.dispose();

      await repl.schema();
      const activeTemporal = await repl.temporalTables();
      const activeProj = await repl.eventProjections();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';

      await db.close();
      return {
        emptyTemporalLen: emptyTemporal.length,
        emptyProjLen: emptyProj.length,
        activeTemporalTbl: activeTemporal[0]?.tableName ?? '',
        activeTemporalVersions: activeTemporal[0]?.versionCount ?? 0,
        activeProjName: activeProj[0]?.name ?? '',
        activeProjProcessed: activeProj[0]?.processedCount ?? 0,
        inspectorText,
      };
    });

    expect(outcome.emptyTemporalLen).toBe(0);
    expect(outcome.emptyProjLen).toBe(0);
    expect(outcome.activeTemporalTbl).toBe('LEDGER');
    expect(outcome.activeTemporalVersions).toBe(1);
    expect(outcome.activeProjName).toBe('ledger_summary');
    expect(outcome.activeProjProcessed).toBe(1);
    expect(outcome.inspectorText).toContain('System-Versioned Temporal Tables (FB_TEMPORAL_META$)');
    expect(outcome.inspectorText).toContain('CQRS Event Projections (FB_EVENT_PROJECTIONS$)');
  });

  test('M31: inspects JSONB GIN Indexes (FB_JSON_GIN$) & Fuzzy Trigram Indexes (FB_TRGM_INDEX$) in <firebird-repl>', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m31');
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      await repl.run(
        'CREATE TABLE DOCS (ID INTEGER NOT NULL PRIMARY KEY, META VARCHAR(512) NOT NULL, TITLE VARCHAR(128) NOT NULL)',
      );
      await repl.run(
        `INSERT INTO DOCS VALUES (1, '{"role":"admin","tags":["wasm"]}', 'Electric Postgres Sync')`,
      );

      const emptyGin = await repl.jsonGinIndexes();
      const emptyTrgm = await repl.trigramIndexes();

      const gin = await w.FB.createJsonGinIndex(db, {
        table: 'DOCS',
        column: 'META',
        keyColumn: 'ID',
      });
      gin.dispose();

      const trgm = await w.FB.createTrigramIndex(db, {
        table: 'DOCS',
        column: 'TITLE',
        keyColumn: 'ID',
      });
      trgm.dispose();

      await repl.schema();
      const activeGin = await repl.jsonGinIndexes();
      const activeTrgm = await repl.trigramIndexes();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';

      await db.close();
      return {
        emptyGinLen: emptyGin.length,
        emptyTrgmLen: emptyTrgm.length,
        activeGinDocs: activeGin[0]?.docCount ?? 0,
        activeTrgmDocs: activeTrgm[0]?.docCount ?? 0,
        inspectorText,
      };
    });

    expect(outcome.emptyGinLen).toBe(0);
    expect(outcome.emptyTrgmLen).toBe(0);
    expect(outcome.activeGinDocs).toBe(1);
    expect(outcome.activeTrgmDocs).toBe(1);
    expect(outcome.inspectorText).toContain('JSONB GIN Indexes (FB_JSON_GIN$)');
    expect(outcome.inspectorText).toContain('Fuzzy Trigram Indexes (FB_TRGM_INDEX$)');
  });

  test('M32: inspects Z-Set Incremental Views (FB_IVM_VIEWS$) & AGE Property Graphs (FB_AGE_GRAPHS$) in <firebird-repl>', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m32');
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      await repl.run(
        'CREATE TABLE ORDERS (ID INTEGER NOT NULL PRIMARY KEY, REGION VARCHAR(32) NOT NULL, TOTAL INTEGER NOT NULL)',
      );
      await repl.run(`INSERT INTO ORDERS VALUES (1, 'EU', 150)`);

      const emptyIvm = await repl.incrementalViews();
      const emptyGraphs = await repl.graphs();

      const ivm = await w.FB.createIncrementalView(db, {
        name: 'orders_by_region',
        sourceTable: 'ORDERS',
        sourceKey: 'ID',
        groupBy: {
          columns: ['REGION'],
          aggregates: [{ alias: 'TOTAL_SUM', op: 'SUM', column: 'TOTAL' }],
        },
      });
      await ivm.dispose();

      const graph = await w.FB.createGraphStore(db, { graphName: 'social' });
      await graph.upsertNode({ id: 'u1', labels: ['User'], properties: { name: 'Ada' } });
      await graph.upsertNode({ id: 'u2', labels: ['User'], properties: { name: 'Grace' } });
      await graph.upsertEdge({ srcId: 'u1', dstId: 'u2', label: 'FOLLOWS' });

      await repl.schema();
      const activeIvm = await repl.incrementalViews();
      const activeGraphs = await repl.graphs();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';

      await db.close();
      return {
        emptyIvmLen: emptyIvm.length,
        emptyGraphsLen: emptyGraphs.length,
        activeIvmRows: activeIvm[0]?.rowCount ?? 0,
        activeGraphNodes: activeGraphs[0]?.nodeCount ?? 0,
        activeGraphEdges: activeGraphs[0]?.edgeCount ?? 0,
        inspectorText,
      };
    });

    expect(outcome.emptyIvmLen).toBe(0);
    expect(outcome.emptyGraphsLen).toBe(0);
    expect(outcome.activeIvmRows).toBe(1);
    expect(outcome.activeGraphNodes).toBe(2);
    expect(outcome.activeGraphEdges).toBe(1);
    expect(outcome.inspectorText).toContain('Incremental Views — Z-Set IVM (FB_IVM_VIEWS$)');
    expect(outcome.inspectorText).toContain('Property Graphs — AGE (FB_AGE_GRAPHS$)');
  });

  test('M33: inspects Row-Level Security Policies (FB_RLS_POLICIES$) & Collaborative CRDT Docs (FB_CRDT_DOCS$) in <firebird-repl>', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m33');
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      await repl.run(
        'CREATE TABLE NOTES (ID INTEGER NOT NULL PRIMARY KEY, TENANT_ID VARCHAR(32) NOT NULL, BODY VARCHAR(256) NOT NULL)',
      );

      const emptyRls = await repl.rlsPolicies();
      const emptyCrdt = await repl.crdtDocs();

      const rls = await w.FB.createRlsPolicyEngine(db);
      await rls.createPolicy({
        name: 'tenant_isolation',
        table: 'NOTES',
        command: 'ALL',
        usingExpr: "TENANT_ID = current_setting('app.tenant_id')",
      });

      const doc = await w.FB.createCollaborativeDoc(db, {
        docId: 'spec-note-1',
        peerId: 'tab-a',
      });
      doc.text('content').insert(0, 'Hello CRDT');
      await doc.save();

      await repl.schema();
      const activeRls = await repl.rlsPolicies();
      const activeCrdt = await repl.crdtDocs();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';

      await db.close();
      return {
        emptyRlsLen: emptyRls.length,
        emptyCrdtLen: emptyCrdt.length,
        activeRlsName: activeRls[0]?.name ?? '',
        activeCrdtLen: activeCrdt[0]?.textLength ?? 0,
        inspectorText,
      };
    });

    expect(outcome.emptyRlsLen).toBe(0);
    expect(outcome.emptyCrdtLen).toBe(0);
    expect(outcome.activeRlsName).toBe('tenant_isolation');
    expect(outcome.activeCrdtLen).toBe(10);
    expect(outcome.inspectorText).toContain('Row-Level Security Policies (FB_RLS_POLICIES$)');
    expect(outcome.inspectorText).toContain('Collaborative CRDT Documents (FB_CRDT_DOCS$)');
  });

  test('M34: inspects Apache Iceberg v2 Tables (FB_ICEBERG_TABLES$) & Hierarchical ltree Indexes (FB_LTREE_INDEX$) in <firebird-repl>', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));

    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl();
      const repl = document.createElement('firebird-repl') as any;
      const db = new w.FB.FirebirdBrowser('memory://repl-m34');
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      await repl.run(
        'CREATE TABLE ORG_TREE (ID INTEGER NOT NULL PRIMARY KEY, PATH VARCHAR(256) NOT NULL)',
      );
      await repl.run(`INSERT INTO ORG_TREE VALUES (1, 'Org.Eng.Database')`);

      const emptyIc = await repl.icebergTables();
      const emptyLt = await repl.ltreeIndexes();

      const icTbl = await w.FB.createIcebergTable({
        name: 'lake_orders',
        catalogDb: db,
      });
      await icTbl.appendRows([{ id: 1, total: 99 }]);

      const ltIdx = await w.FB.createLtreeIndex(db, {
        table: 'ORG_TREE',
        column: 'PATH',
        keyColumn: 'ID',
      });
      ltIdx.dispose();

      await repl.schema();
      const activeIc = await repl.icebergTables();
      const activeLt = await repl.ltreeIndexes();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector')?.textContent ?? '';

      await db.close();
      return {
        emptyIcLen: emptyIc.length,
        emptyLtLen: emptyLt.length,
        activeIcName: activeIc[0]?.tableName ?? '',
        activeIcRecords: activeIc[0]?.totalRecords ?? 0,
        activeLtNodes: activeLt[0]?.nodeCount ?? 0,
        activeLtDepth: activeLt[0]?.maxDepth ?? 0,
        inspectorText,
      };
    });

    expect(outcome.emptyIcLen).toBe(0);
    expect(outcome.emptyLtLen).toBe(0);
    expect(outcome.activeIcName).toBe('lake_orders');
    expect(outcome.activeIcRecords).toBe(1);
    expect(outcome.activeLtNodes).toBe(1);
    expect(outcome.activeLtDepth).toBe(3);
    expect(outcome.inspectorText).toContain('Apache Iceberg v2 Tables (FB_ICEBERG_TABLES$)');
    expect(outcome.inspectorText).toContain('Hierarchical ltree Indexes (FB_LTREE_INDEX$)');
  });

  test('M35: <firebird-repl> branches() and sketches() inspect FB_BRANCHES$ and FB_SKETCHES$', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));
    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl('firebird-repl-m35');
      const db = new w.FB.FirebirdBrowser('memory://repl-m35');
      await db.exec('CREATE TABLE T_ITEMS (ID INT NOT NULL PRIMARY KEY, NAME VARCHAR(40))');
      await db.exec("INSERT INTO T_ITEMS VALUES (1, 'alpha')");

      const repl = document.createElement('firebird-repl-m35') as any;
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      const emptyBr = await repl.branches();
      const emptySk = await repl.sketches();

      const mgr = await w.FB.createBranchManager(db);
      await mgr.createBranch('feat/repl-test');

      const skStore = await w.FB.createSketchStore(db);
      const hll = w.FB.createHyperLogLog({ precision: 10 });
      hll.add('u1');
      hll.add('u2');
      await skStore.upsertHll('uv_hll', hll, 2);

      await repl.toggleInspector('schema');
      const activeBr = await repl.branches();
      const activeSk = await repl.sketches();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector-body')?.textContent ?? '';

      await db.close();
      return {
        emptyBrLen: emptyBr.length,
        emptySkLen: emptySk.length,
        branchNames: activeBr.map((b: any) => b.name),
        sketchName: activeSk[0]?.name ?? '',
        inspectorText,
      };
    });

    expect(outcome.emptyBrLen).toBe(0);
    expect(outcome.emptySkLen).toBe(0);
    expect(outcome.branchNames).toEqual(['main', 'feat/repl-test']);
    expect(outcome.sketchName).toBe('uv_hll');
    expect(outcome.inspectorText).toContain('Copy-on-Write Database Branches (FB_BRANCHES$)');
    expect(outcome.inspectorText).toContain('Probabilistic OLAP Sketches (FB_SKETCHES$)');
  });

  test('M36: <firebird-repl> deltaTables() and partitions() inspect FB_DELTA_TABLES$ and FB_PARTITIONS$', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));
    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl('firebird-repl-m36');
      const db = new w.FB.FirebirdBrowser('memory://repl-m36');

      const repl = document.createElement('firebird-repl-m36') as any;
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      const emptyDl = await repl.deltaTables();
      const emptyPt = await repl.partitions();

      const dl = await w.FB.createDeltaLakeTable({ name: 'events_delta', catalogDb: db });
      await dl.appendRows([{ id: 1, tag: 'hit' }]);

      const pm = await w.FB.createPartitionManager(db);
      await pm.createPartitionedTable({
        table: 'LOGS_PART',
        columns: [
          { name: 'ID', type: 'INTEGER', primaryKey: true },
          { name: 'DAY_NO', type: 'INTEGER', notNull: true },
        ],
        partitionBy: { strategy: 'range', column: 'DAY_NO' },
        partitions: [
          { childTable: 'LOGS_PART_P0', bound: { kind: 'range', lowerBound: 0, upperBound: 7 } },
        ],
      });

      await repl.toggleInspector('schema');
      const activeDl = await repl.deltaTables();
      const activePt = await repl.partitions();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector-body')?.textContent ?? '';

      await db.close();
      return {
        emptyDlLen: emptyDl.length,
        emptyPtLen: emptyPt.length,
        dlName: activeDl[0]?.tableName ?? '',
        ptChild: activePt[0]?.childTable ?? '',
        inspectorText,
      };
    });

    expect(outcome.emptyDlLen).toBe(0);
    expect(outcome.emptyPtLen).toBe(0);
    expect(outcome.dlName).toBe('events_delta');
    expect(outcome.ptChild).toBe('LOGS_PART_P0');
    expect(outcome.inspectorText).toContain('Delta Lake Tables (FB_DELTA_TABLES$)');
    expect(outcome.inspectorText).toContain('Declarative Table Partitions (FB_PARTITIONS$)');
  });

  test('M37: <firebird-repl> foreignTables() and maskingPolicies() inspect FB_FDW_TABLES$ and FB_MASKING_POLICIES$', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));
    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl('firebird-repl-m37');
      const db = new w.FB.FirebirdBrowser('memory://repl-m37');
      await db.exec('CREATE TABLE USERS_PII (ID INT NOT NULL PRIMARY KEY, EMAIL VARCHAR(80))');

      const repl = document.createElement('firebird-repl-m37') as any;
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      const emptyFdw = await repl.foreignTables();
      const emptyMp = await repl.maskingPolicies();

      const fdw = await w.FB.createForeignDataWrapper(db);
      await fdw.executeDdl("CREATE SERVER api_srv FOREIGN DATA WRAPPER rest_fdw OPTIONS (base_url 'http://local')");
      await fdw.executeDdl("CREATE FOREIGN TABLE EXT_EVENTS (ID INTEGER, KIND VARCHAR(32)) SERVER api_srv OPTIONS (endpoint '/events')");

      const priv = await w.FB.createDataPrivacyEngine(db);
      await priv.addMaskingPolicy({
        name: 'mask_user_email',
        table: 'USERS_PII',
        column: 'EMAIL',
        strategy: 'email',
        exemptRoles: ['admin'],
      });

      await repl.toggleInspector('schema');
      const activeFdw = await repl.foreignTables();
      const activeMp = await repl.maskingPolicies();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector-body')?.textContent ?? '';

      await db.close();
      return {
        emptyFdwLen: emptyFdw.length,
        emptyMpLen: emptyMp.length,
        fdwName: activeFdw[0]?.tableName ?? '',
        mpName: activeMp[0]?.name ?? '',
        inspectorText,
      };
    });

    expect(outcome.emptyFdwLen).toBe(0);
    expect(outcome.emptyMpLen).toBe(0);
    expect(outcome.fdwName).toBe('EXT_EVENTS');
    expect(outcome.mpName).toBe('mask_user_email');
    expect(outcome.inspectorText).toContain('SQL/MED Foreign Tables (FB_FDW_TABLES$)');
    expect(outcome.inspectorText).toContain('Dynamic Data Masking Policies (FB_MASKING_POLICIES$)');
  });

  test('M38: <firebird-repl> workflows() and zanzibarTuples() inspect FB_DBOS_WORKFLOWS$ and FB_ZANZIBAR_TUPLES$', async ({
    page,
  }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));
    const outcome = await page.evaluate(async () => {
      const w = window as any;
      w.Frameworks.FBRepl.defineFirebirdRepl('firebird-repl-m38');
      const db = new w.FB.FirebirdBrowser('memory://repl-m38');

      const repl = document.createElement('firebird-repl-m38') as any;
      repl.db = db;
      document.getElementById('app')!.replaceChildren(repl);

      const emptyWf = await repl.workflows();
      const emptyZn = await repl.zanzibarTuples();

      const wfEngine = await w.FB.createDurableWorkflowEngine(db);
      await wfEngine.runWorkflow(
        { workflowId: 'order-42', workflowName: 'checkoutSaga' },
        async (ctx: any) => {
          const r1 = await ctx.step('reserveInventory', () => ({ reserved: true }));
          const r2 = await ctx.step('chargeCard', () => ({ charged: 99 }));
          return { ...r1, ...r2 };
        },
      );

      const zanzibar = await w.FB.createZanzibarEngine(db);
      await zanzibar.writeTuples([
        { object: 'doc:roadmap', relation: 'viewer', user: 'user:alice' },
      ]);

      await repl.toggleInspector('schema');
      const activeWf = await repl.workflows();
      const activeZn = await repl.zanzibarTuples();
      const inspectorText = repl.shadowRoot?.querySelector('.inspector-body')?.textContent ?? '';

      await db.close();
      return {
        emptyWfLen: emptyWf.length,
        emptyZnLen: emptyZn.length,
        wfId: activeWf[0]?.workflowId ?? '',
        wfSteps: activeWf[0]?.completedSteps ?? 0,
        znObj: activeZn[0]?.object ?? '',
        inspectorText,
      };
    });

    expect(outcome.emptyWfLen).toBe(0);
    expect(outcome.emptyZnLen).toBe(0);
    expect(outcome.wfId).toBe('order-42');
    expect(outcome.wfSteps).toBe(2);
    expect(outcome.znObj).toBe('doc:roadmap');
    expect(outcome.inspectorText).toContain('Durable DBOS Workflows (FB_DBOS_WORKFLOWS$)');
    expect(outcome.inspectorText).toContain('Zanzibar ReBAC Tuples (FB_ZANZIBAR_TUPLES$)');
  });

  test('takes a db property set before it was defined, and reports runs', async ({ page }) => {
    await page.goto('/no-isolation/browser-harness-frameworks-st');
    await page.waitForFunction(() => Boolean((window as any).FB && (window as any).Frameworks));
    const outcome = await page.evaluate(async () => {
      const w = window as any;
      // As a framework renders: the element, then its property, then the definition.
      const repl = document.createElement('firebird-early') as any;
      repl.db = new w.FB.FirebirdBrowser('memory://repl-early');
      document.getElementById('app')!.replaceChildren(repl);
      w.Frameworks.FBRepl.defineFirebirdRepl('firebird-early');
      let reported = 0;
      repl.addEventListener('firebird-repl-run', (e: CustomEvent) => { reported = e.detail.length; });
      const entries = await repl.run('SELECT 1 AS one FROM RDB$DATABASE');
      return { rows: entries[0].rows, error: entries[0].error?.message, reported };
    });
    expect(outcome).toEqual({ rows: [[1]], error: undefined, reported: 1 });
  });
});
