/**
 * demo.spec.ts – the published demo site, served the way GitHub Pages serves it.
 *
 * The server behind this config sends no COOP/COEP headers, so the page is not
 * cross-origin isolated and `SharedArrayBuffer` is withheld.  The demo runs the
 * engine's build without threads there, which needs neither; it used to rely
 * on a service worker to synthesise isolation, and these tests are what keep
 * it working on a host that sends nothing.
 *
 * The engine is the real compiled artifact, so the suite skips without it.
 */

import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

const WASM_BIN = path.resolve(
  __dirname,
  '../../packages/firebird-wasm/dist/wasm/firebird-embedded-st.wasm',
);
const wasmAvailable = fs.existsSync(WASM_BIN);

/** Creating a database is slow: the engine writes the whole system catalogue. */
const BOOT_TIMEOUT = 180_000;

/** Load the demo and wait for the engine to be ready. */
async function openDemo(page: Page): Promise<void> {
  // './' not '/'.  A leading slash resolves against the *origin*, which on a
  // GitHub project site (https://user.github.io/repo/) lands on the user's own
  // page rather than the demo.
  await page.goto('./');
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'ready', {
    timeout: BOOT_TIMEOUT,
  });
}

/** Click an example in the sidebar and run it. */
async function runExample(page: Page, id: string): Promise<void> {
  await page.locator(`.example[data-id="${id}"]`).click();
  await page.locator('#run').click();
  // The status returns to "ready" only after the run settles, whether it
  // succeeded or failed — so waiting on it cannot mask an error.
  await expect(page.locator('#status')).toHaveAttribute('data-state', 'ready', {
    timeout: BOOT_TIMEOUT,
  });
}

/** Fail loudly with the engine's message rather than a bare timeout. */
async function expectNoError(page: Page): Promise<void> {
  // allTextContents() resolves against whatever is there now.  textContent()
  // waits for the locator, so it can hang for the full timeout on an element
  // that was re-rendered between the count and the read.
  const messages = await page.locator('.message.error').allTextContents();
  if (messages.length > 0) {
    throw new Error(`demo reported an error: ${messages.join(' / ')}`);
  }
}

/** The rendered result table, as `{ columns, rows }`. */
async function readTable(
  page: Page,
): Promise<{ columns: string[]; rows: string[][] }> {
  await expectNoError(page);
  await expect(page.locator('#result table')).toBeVisible();

  return page.evaluate(() => {
    const table = document.querySelector('#result table')!;
    const columns = Array.from(table.querySelectorAll('thead th')).map(
      // The header carries a type caption in a child span; take only the name.
      (th) => (th.childNodes[0]?.textContent ?? '').trim(),
    );
    const rows = Array.from(table.querySelectorAll('tbody tr')).map((tr) =>
      Array.from(tr.querySelectorAll('td')).map((td) => td.textContent ?? ''),
    );
    return { columns, rows };
  });
}

test.describe('Demo site', () => {
  test.skip(!wasmAvailable, 'WASM binary not built – run npm run build:wasm first');

  test('runs on a host that sends no COOP/COEP, with nothing to supply them', async ({
    page,
  }) => {
    // Prove the premise: if the test server started sending the headers
    // itself, this would pass on the threaded build too.
    const response = await page.request.get('./');
    expect(response.headers()['cross-origin-opener-policy']).toBeUndefined();
    expect(response.headers()['cross-origin-embedder-policy']).toBeUndefined();

    await openDemo(page);

    expect(await page.evaluate(async () => ({
      isolated: globalThis.crossOriginIsolated,
      sab: typeof SharedArrayBuffer,
      serviceWorkers: (await navigator.serviceWorker.getRegistrations()).length,
    }))).toEqual({ isolated: false, sab: 'undefined', serviceWorkers: 0 });
    await expect(page.locator('#isolation-note')).toContainText('build without threads');
  });

  test('retires the service worker that earlier visits registered', async ({ page }) => {
    // A visitor from before still has coi-serviceworker.js registered; the
    // browser fetches it again, gets the retired version, which unregisters
    // itself instead of isolating the page.
    await page.goto('./');
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('./coi-serviceworker.js');
    });
    await expect.poll(
      () => page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length)),
      { timeout: 20_000 },
    ).toBe(0);

    await openDemo(page);
    expect(await page.evaluate(() => globalThis.crossOriginIsolated)).toBe(false);
  });

  test('reports the engine version it is actually running', async ({ page }) => {
    await openDemo(page);

    // Not a fixed string: this reads whatever the compiled engine reports, so
    // it keeps working across Firebird versions while still proving the query
    // reached a real engine rather than a stub.
    const status = await page.locator('#status-text').textContent();
    expect(status).toMatch(/^Firebird \d+\.\d+/);
  });

  test('creates the schema and seeds it', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await expectNoError(page);

    // 2 RECREATEs + 3 departments + 8 employees.
    await expect(page.locator('.message.ok')).toContainText('13 statements');
    await expect(page.locator('.message.ok')).toContainText('11 rows affected');
  });

  test('runs the schema example twice without failing', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');

    // Visitors will click it again.  RECREATE rather than CREATE is what makes
    // that work, so pin it: a switch to CREATE TABLE breaks here, not in
    // someone's browser.
    await runExample(page, 'schema');
    await expectNoError(page);
  });

  test('filters and sorts', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'filter');

    const { columns, rows } = await readTable(page);
    expect(columns).toEqual(['NAME', 'SALARY', 'HIRED']);
    expect(rows.map((r) => r[0])).toEqual([
      'Ada Lovelace',
      'Grace Hopper',
      'Alan Turing',
      'Radia Perlman',
      'Susan Kare',
    ]);
    // Dates arrive as ISO-8601, salaries as exact decimals.
    expect(rows[0]![1]).toBe('148000.00');
    expect(rows[0]![2]).toContain('2016-03-01');
  });

  test('joins and aggregates', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'join');

    const { columns, rows } = await readTable(page);
    expect(columns).toEqual(['DEPARTMENT', 'HEADCOUNT', 'PAYROLL', 'AVERAGE']);

    // HAVING COUNT(*) > 1 drops nothing here — all three departments qualify.
    expect(rows).toHaveLength(3);
    expect(rows[0]![0]).toBe('Engineering');
    expect(rows[0]![1]).toBe('4');
    expect(rows[0]![2]).toBe('500250.75');
  });

  test('binds parameters instead of concatenating them', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'params');

    const { rows } = await readTable(page);
    expect(rows.map((r) => r[0])).toEqual([
      'Ada Lovelace',
      'Grace Hopper',
      'Alan Turing',
    ]);

    // Change a bound value and the result set changes with it — the query text
    // is untouched, which is the point of the example.
    await page.locator('#params').fill('[2, 0]');
    await page.locator('#run').click();
    await expect(page.locator('#status')).toHaveAttribute('data-state', 'ready');

    const second = await readTable(page);
    expect(second.rows.map((r) => r[0])).toEqual(['Susan Kare', 'Paul Rand']);
  });

  test('keeps numbers exact that a double could not hold', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'numbers');

    const { columns, rows } = await readTable(page);
    expect(columns).toEqual([
      'BEYOND_DOUBLE',
      'EXACT_DECIMAL',
      'ONE_THIRD',
      'TENTH_PLUS_FIFTH',
    ]);

    // 9007199254740993 is 2^53 + 1: a JavaScript number rounds it to
    // ...992.  Arriving as a string is what keeps it intact, and this
    // assertion is the reason the example exists.
    expect(rows[0]![0]).toBe('9007199254740993');
    expect(rows[0]![1]).toBe('123456789.12345678');
    expect(rows[0]![2]).toBe('0.33333333');
    // 0.1 + 0.2 in DECFLOAT is 0.3 exactly, unlike binary floating point.
    expect(rows[0]![3]).toBe('0.3');
  });

  test('shows the column type, not just the column name', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'numbers');

    // Without this caption an exact NUMERIC rendered as "123456789.12345678"
    // is indistinguishable from a VARCHAR holding the same characters.
    const captions = await page.locator('#result thead .coltype').allTextContents();
    expect(captions[0]).toBe('BIGINT');
    expect(captions[1]).toContain('NUMERIC');
  });

  test('walks a recursive CTE', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'recursive');

    const { rows } = await readTable(page);
    expect(rows).toHaveLength(8);
    expect(rows[0]).toEqual(['1', 'Ada Lovelace']); // the only one with no manager
    // Depth 3 is reached only by following the chain twice: each of these
    // reports to someone who reports to Ada.
    expect(rows.filter((r) => r[0] === '3').map((r) => r[1]).sort()).toEqual([
      'Katherine Johnson',
      'Paul Rand',
      'Radia Perlman',
    ]);
  });

  test('runs PSQL through EXECUTE BLOCK', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'psql');

    const { columns, rows } = await readTable(page);
    expect(columns).toEqual(['N', 'FIBONACCI']);
    expect(rows).toHaveLength(20);
    expect(rows[0]).toEqual(['0', '0']);
    expect(rows[19]).toEqual(['19', '4181']);
  });

  test('reads the system catalogue', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'catalogue');

    const { rows } = await readTable(page);
    const tables = rows.map((r) => r[0]);
    expect(tables).toContain('DEPARTMENTS');
    expect(tables).toContain('EMPLOYEES');
    expect(rows.find((r) => r[0] === 'EMPLOYEES')?.[1]).toBe('6');
  });

  test('rolls a transaction back', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'rollback');

    const { rows } = await readTable(page);
    const steps = Object.fromEntries(rows.map((r) => [r[0], r[1]]));

    // The delete is visible inside the transaction and gone after it: the
    // rollback undid real work rather than never having done any.
    expect(steps['inside the transaction']).toBe('0');
    expect(steps['before']).toBe('8');
    expect(steps['after rollback']).toBe('8');
  });

  test('reports a SQL error without breaking the page', async ({ page }) => {
    await openDemo(page);

    await page.locator('#sql').fill('SELECT * FROM no_such_table');
    await page.locator('#run').click();
    await expect(page.locator('.message.error')).toBeVisible();
    await expect(page.locator('.message.error')).toContainText(/NO_SUCH_TABLE/i);

    // Still usable afterwards — an error must not leave the engine wedged.
    await page.locator('#sql').fill("SELECT 1 AS one FROM RDB$DATABASE");
    await page.locator('#run').click();
    const { rows } = await readTable(page);
    expect(rows).toEqual([['1']]);
  });

  test('survives a reload, because the database is in IndexedDB', async ({
    page,
  }) => {
    await openDemo(page);
    await runExample(page, 'schema');

    // Auto-persist is on a debounce; a reload during that window would be
    // testing the timer rather than the persistence.
    await page.waitForTimeout(1500);
    await page.reload();
    await expect(page.locator('#status')).toHaveAttribute('data-state', 'ready', {
      timeout: BOOT_TIMEOUT,
    });

    // Not the schema example: the data has to have come from IndexedDB.
    await runExample(page, 'filter');
    const { rows } = await readTable(page);
    expect(rows).toHaveLength(5);
    expect(rows[0]![0]).toBe('Ada Lovelace');
  });

  test('deletes the database when asked', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await page.waitForTimeout(1500);

    await page.locator('#reset').click();

    // Wait for the delete to start before waiting for it to finish.  "ready"
    // is already true from before the click, so waiting on it alone passes
    // instantly and the next query races the reload — which is exactly how
    // this test passed locally while the site was untested.
    await expect(page.locator('#status')).toHaveAttribute('data-state', 'booting');
    await expect(page.locator('#status')).toHaveAttribute('data-state', 'ready', {
      timeout: BOOT_TIMEOUT,
    });

    // The tables are gone, so the query that worked a moment ago now fails.
    await runExample(page, 'filter');
    await expect(page.locator('.message.error')).toContainText(/EMPLOYEES/i);
  });
  // These four examples are JavaScript rather than SQL, so a broken one is a
  // syntax error inside a string that nothing else parses — the demo boots,
  // the example "runs", and the grid is silently empty. Every one of them is
  // therefore executed here and read for its actual output.

  test('runs the live-query example, which refreshes itself', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'live');

    const { rows } = await readTable(page);
    const steps = rows.map((r) => r[0]);
    const values = Object.fromEntries(rows.map((r) => [r[0], r[1]]));

    // One immediate call, then one per insert while subscribed.
    expect(steps.filter((s) => s === 'refreshed')).toHaveLength(2);
    expect(Number(values['initial'])).toBeGreaterThan(0);
    // The counts climb: the query really re-ran against new data.
    const refreshed = rows.filter((r) => r[0] === 'refreshed').map((r) => Number(r[1]));
    expect(refreshed[1]).toBe(refreshed[0]! + 1);
    // And the insert after unsubscribing produced no further call.
    expect(steps[steps.length - 1]).toBe('after unsubscribe');
  });

  test('runs the injection example, and the table survives', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'sql-tag');

    const { rows } = await readTable(page);
    const values = Object.fromEntries(rows.map((r) => [r[0], r[1]]));

    // The hostile text was bound, so the statement carries a placeholder and
    // no DELETE, and every employee is still there.
    expect(values['statement sent']).toContain('WHERE name = ?');
    expect(values['statement sent']).not.toContain('DELETE');
    expect(values['rows matching that name']).toBe('0');
    expect(values['employees still here']).toBe('8');
    expect(values['via sql.identifier']).toBe('8');
    expect(values['IN list']).toContain('Ada Lovelace');
  });

  test('runs the describe example without executing anything', async ({ page }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'describe');

    const { rows } = await readTable(page);
    const values = Object.fromEntries(rows.map((r) => [r[0], r[1]]));

    expect(values['statement type']).toBe('SELECT');
    expect(values['columns']).toContain('SALARY NUMERIC');
    // The row count is unchanged either side of describing an INSERT.
    expect(values['rows before / after describing it']).toBe('8 / 8');
  });

  test('runs the rowMode example, showing what object mode cannot keep', async ({
    page,
  }) => {
    await openDemo(page);
    await runExample(page, 'schema');
    await runExample(page, 'rowmode');

    const { rows } = await readTable(page);
    const values = Object.fromEntries(rows.map((r) => [r[0], r[1]]));

    expect(values['array mode']).toBe('[1,"Ada Lovelace"]');
    // Two columns named ID collapse to one in an object and survive as an array.
    expect(values['object mode, colliding names']).toBe('{"ID":1}');
    expect(values['array mode keeps both']).toBe('[2,1]');
  });

  test('runs the multi-threaded console under ./multithreaded/ via scoped COOP/COEP service worker without isolating root ./', async ({
    page,
  }) => {
    test.setTimeout(BOOT_TIMEOUT);

    // Host sends no COOP/COEP headers on ./multithreaded/ either — just like GitHub Pages.
    const rawResp = await page.request.get('./multithreaded/');
    expect(rawResp.headers()['cross-origin-opener-policy']).toBeUndefined();
    expect(rawResp.headers()['cross-origin-embedder-policy']).toBeUndefined();

    // Navigating to ./multithreaded/ installs ./multithreaded/coi-sw.js, reloads once
    // with COOP/COEP, and boots the multi-threaded (-pthread) Firebird WASM engine.
    await page.goto('./multithreaded/');
    await expect(page.locator('#status')).toHaveAttribute('data-state', 'ready', {
      timeout: BOOT_TIMEOUT,
    });
    await expect(page.locator('#status-text')).toContainText('(multi-threaded)');

    const mtEnv = await page.evaluate(() => ({
      isolated: globalThis.crossOriginIsolated,
      sab: typeof SharedArrayBuffer,
    }));
    expect(mtEnv).toEqual({ isolated: true, sab: 'function' });
    await expect(page.locator('#coi-badge')).toHaveText('crossOriginIsolated: true');
    await expect(page.locator('#sab-badge')).toHaveText('SharedArrayBuffer: enabled');

    // Run both multi-threaded showcase examples (SuperServer MON$ + pthread events & FBDF page diff).
    await runExample(page, 'mt-runtime');
    const runtimeTable = await readTable(page);
    const runtimeMap = Object.fromEntries(runtimeTable.rows.map((r) => [r[0], r[1]]));
    expect(runtimeMap['crossOriginIsolated']).toBe('true');
    expect(runtimeMap['SharedArrayBuffer']).toContain('enabled');
    expect(runtimeMap['engine binary']).toContain('firebird-embedded.wasm');

    await runExample(page, 'mt-events-diff');
    const diffTable = await readTable(page);
    const diffMap = Object.fromEntries(diffTable.rows.map((r) => [r[0], r[1]]));
    expect(Number(diffMap['pthread POST_EVENT count'])).toBeGreaterThanOrEqual(1);
    expect(diffMap['FBDF binary page diff']).toMatch(/^\d+ bytes$/);
    expect(diffMap['restored to pre-burst snapshot']).toBe('clean');

    await runExample(page, 'mt-preempt');
    const preemptTable = await readTable(page);
    const preemptMap = Object.fromEntries(preemptTable.rows.map((r) => [r[0], r[1]]));
    expect(preemptMap['timeoutMs armed']).toBe('60 ms');
    expect(preemptMap['cancelled with']).toContain('TimeoutError');
    expect(preemptMap['committed row after respawn']).toBe('committed-before-timeout');

    // Navigating back to root ./ must remain NOT cross-origin isolated because
    // coi-sw.js is strictly scoped to /multithreaded/.
    await openDemo(page);
    expect(await page.evaluate(() => globalThis.crossOriginIsolated)).toBe(false);
  });
});
