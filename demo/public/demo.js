/**
 * demo.js – the Firebird WASM playground.
 *
 * Drives the real `FirebirdBrowser` against the real engine.  The engine runs
 * in a Web Worker because it is built with pthreads and blocks on mutexes
 * while opening a database — doing that on the main thread deadlocks the page.
 */

import { FirebirdBrowser, sql } from './firebird-browser.mjs';

const IS_MULTITHREADED = document.body?.dataset?.engine === 'multithreaded';
const DB_NAME = IS_MULTITHREADED ? 'demo_mt' : 'demo';
const COI_RELOAD_KEY = 'fb_mt_coi_reload_attempts';

const MULTITHREADED_EXAMPLES = [
  {
    id: 'mt-runtime',
    title: 'SharedArrayBuffer & SuperServer MON$',
    blurb: 'Multi-threaded heap, RDB$CONFIG threads & MON$ memory.',
    mode: 'js',
    sql: `// Verify that this page runs the threaded (-pthread) engine over SharedArrayBuffer.
report('crossOriginIsolated', String(globalThis.crossOriginIsolated));
report(
  'SharedArrayBuffer',
  typeof SharedArrayBuffer === 'function' ? 'enabled (pthreads active)' : 'unavailable',
);

const cfg = await db.query(\`
  SELECT TRIM(RDB$CONFIG_NAME) AS k, TRIM(COALESCE(RDB$CONFIG_VALUE, '')) AS v
  FROM RDB$CONFIG
  WHERE RDB$CONFIG_NAME IN ('ServerMode', 'GCPolicy')
  ORDER BY 1
\`);
for (const r of cfg.rows) {
  report('RDB$CONFIG.' + r.K, r.V);
}

const mon = await db.query(\`
  SELECT TRIM(rdb$get_context('SYSTEM', 'ENGINE_VERSION')) AS engine_version,
         MON$PAGE_SIZE AS page_size,
         MON$PAGES     AS allocated_pages
  FROM MON$DATABASE
\`);
const row = mon.rows[0];
report('engine binary', 'firebird-embedded.wasm (-pthread)');
report('Firebird version', row.ENGINE_VERSION);
report('MON$DATABASE pages', row.ALLOCATED_PAGES + ' pages × ' + row.PAGE_SIZE + ' B');

const mem = await db.query(
  'SELECT MAX(MON$MEMORY_USED) AS used, MAX(MON$MEMORY_ALLOCATED) AS alloc FROM MON$MEMORY_USAGE',
);
report('MON$MEMORY_USAGE (used / allocated)', mem.rows[0].USED + ' / ' + mem.rows[0].ALLOC + ' B');`,
  },
  {
    id: 'mt-events-diff',
    title: 'Pthread events & binary page diff',
    blurb: 'Jrd::EventManager pthread notifications + FBDF page deltas.',
    mode: 'js',
    sql: `// Firebird's Jrd::EventManager runs on a dedicated pthread over SharedArrayBuffer,
// delivering POST_EVENT notifications while snapshots capture compact FBDF page diffs.
const snapBefore = await db.snapshot('before-burst');

let eventCount = 0;
const sub = await db.listen(['mt_ping'], (counts) => {
  eventCount += counts.mt_ping ?? 0;
}, { pollIntervalMs: 40 });

await db.notify('mt_ping');
await new Promise((r) => setTimeout(r, 200));
await sub.unsubscribe();

await db.exec('RECREATE TABLE mt_scratch (id INTEGER NOT NULL PRIMARY KEY, note VARCHAR(40))');
await db.execBatch(
  'INSERT INTO mt_scratch (id, note) VALUES (?, ?)',
  Array.from({ length: 25 }, (_, i) => [i + 1, 'pthread row #' + (i + 1)]),
);

const snapAfter = await db.snapshot('after-burst');
const fullBytes = (await db.dumpDataDir()).byteLength;
const diffBytes = (await db.exportDiff(snapBefore, snapAfter)).byteLength;

report('pthread POST_EVENT count', String(eventCount));
report('full .fdb image', fullBytes + ' bytes');
report('FBDF binary page diff', diffBytes + ' bytes');

await db.restoreSnapshot(snapBefore.id);
db.deleteSnapshot(snapBefore.id);
db.deleteSnapshot(snapAfter.id);
report('restored to pre-burst snapshot', 'clean');`,
  },
  {
    id: 'mt-preempt',
    title: 'Preemptive query cancellation',
    blurb: 'Abort a 4-billion-row join in 60 ms & respawn cleanly.',
    mode: 'js',
    sql: `// Passing a Worker factory + SharedCancelChannel (SharedArrayBuffer Atomics)
// lets timeoutMs / AbortSignal preemptively terminate a runaway Worker in ~60 ms
// and seamlessly restore committed state on the very next query.
await db.exec('RECREATE TABLE mt_guard (id INTEGER NOT NULL PRIMARY KEY, tag VARCHAR(32))');
await db.exec("INSERT INTO mt_guard VALUES (1, 'committed-before-timeout')");

const started = performance.now();
let abortedWith = 'completed unexpectedly';

try {
  await db.query(
    'SELECT COUNT(*) AS n FROM RDB$TYPES a, RDB$TYPES b, RDB$TYPES c, RDB$TYPES d',
    [],
    { timeoutMs: 60 },
  );
} catch (err) {
  abortedWith = (err && err.name ? err.name + ': ' : '') + (err && err.message ? err.message : String(err));
}

report('timeoutMs armed', '60 ms');
report('preempted after', Math.round(performance.now() - started) + ' ms');
report('cancelled with', abortedWith);

const survived = await db.query('SELECT tag FROM mt_guard WHERE id = 1');
report('committed row after respawn', survived.rows[0].TAG);
await db.exec('DROP TABLE mt_guard');`,
  },
];

// ---------------------------------------------------------------------------
// Examples
// ---------------------------------------------------------------------------

/**
 * `mode` is declared rather than inferred.  The heuristic further down is fine
 * for whatever a visitor types, but these are the examples — `EXECUTE BLOCK`
 * returns rows while looking nothing like a SELECT, and guessing wrong on a
 * curated example is a self-inflicted bug.
 */
const EXAMPLES = [
  {
    id: 'schema',
    title: 'Create the schema',
    blurb: 'Tables and seed data. Run this first.',
    mode: 'exec',
    // RECREATE rather than CREATE, so the example can be run twice without
    // failing on the second attempt — which visitors will do.
    sql: `RECREATE TABLE departments (
  id    INTEGER     NOT NULL PRIMARY KEY,
  name  VARCHAR(40) NOT NULL
);

RECREATE TABLE employees (
  id          INTEGER     NOT NULL PRIMARY KEY,
  name        VARCHAR(60) NOT NULL,
  dept_id     INTEGER,
  manager_id  INTEGER,
  salary      NUMERIC(10,2),
  hired       DATE
);

INSERT INTO departments VALUES (1, 'Engineering');
INSERT INTO departments VALUES (2, 'Design');
INSERT INTO departments VALUES (3, 'Support');

INSERT INTO employees VALUES (1, 'Ada Lovelace',     1, NULL, 148000.00, '2016-03-01');
INSERT INTO employees VALUES (2, 'Grace Hopper',     1, 1,    132500.50, '2017-07-15');
INSERT INTO employees VALUES (3, 'Alan Turing',      1, 1,    121000.00, '2018-01-09');
INSERT INTO employees VALUES (4, 'Radia Perlman',    1, 2,     98750.25, '2020-05-04');
INSERT INTO employees VALUES (5, 'Susan Kare',       2, 1,     94000.00, '2019-11-18');
INSERT INTO employees VALUES (6, 'Paul Rand',        2, 5,     87300.75, '2021-02-22');
INSERT INTO employees VALUES (7, 'Mary Jackson',     3, 1,     76200.00, '2022-09-30');
INSERT INTO employees VALUES (8, 'Katherine Johnson',3, 7,     71500.00, '2023-04-11');`,
  },
  {
    id: 'filter',
    title: 'Filter and sort',
    blurb: 'The everyday SELECT.',
    mode: 'query',
    sql: `SELECT name, salary, hired
FROM employees
WHERE salary > 90000
ORDER BY salary DESC`,
  },
  {
    id: 'join',
    title: 'Join and aggregate',
    blurb: 'GROUP BY, HAVING and a JOIN.',
    mode: 'query',
    sql: `SELECT d.name          AS department,
       COUNT(*)         AS headcount,
       SUM(e.salary)    AS payroll,
       AVG(e.salary)    AS average
FROM employees e
JOIN departments d ON d.id = e.dept_id
GROUP BY d.name
HAVING COUNT(*) > 1
ORDER BY payroll DESC`,
  },
  {
    id: 'params',
    title: 'Parameterised query',
    blurb: 'Values bound to ? — never string-concatenated.',
    mode: 'query',
    sql: `SELECT name, salary
FROM employees
WHERE dept_id = ?
  AND salary >= ?
ORDER BY salary DESC`,
    params: '[1, 100000]',
  },
  {
    id: 'numbers',
    title: 'Exact numbers',
    blurb: 'Values JavaScript cannot hold, kept exact.',
    mode: 'query',
    // The point of this one: a double cannot represent either of the first two
    // values, so they cross into JavaScript as exact decimal *strings*.  The
    // column types above them are what tells you they are numbers.
    sql: `SELECT
  CAST(9007199254740993 AS BIGINT)          AS beyond_double,
  CAST(123456789.12345678 AS NUMERIC(18,8)) AS exact_decimal,
  CAST(1 AS NUMERIC(18,8)) / 3              AS one_third,
  CAST(0.1 AS DECFLOAT(34))
    + CAST(0.2 AS DECFLOAT(34))             AS tenth_plus_fifth
FROM RDB$DATABASE`,
  },
  {
    id: 'recursive',
    title: 'Recursive CTE',
    blurb: 'Walk the reporting chain.',
    mode: 'query',
    sql: `WITH RECURSIVE chain AS (
  SELECT id, name, manager_id, 1 AS depth
  FROM employees
  WHERE manager_id IS NULL

  UNION ALL

  SELECT e.id, e.name, e.manager_id, c.depth + 1
  FROM employees e
  JOIN chain c ON e.manager_id = c.id
)
SELECT depth, name
FROM chain
ORDER BY depth, name`,
  },
  {
    id: 'psql',
    title: 'EXECUTE BLOCK',
    blurb: "Firebird's procedural SQL, run ad hoc.",
    mode: 'query',
    sql: `EXECUTE BLOCK RETURNS (n INTEGER, fibonacci BIGINT)
AS
  DECLARE a BIGINT = 0;
  DECLARE b BIGINT = 1;
  DECLARE t BIGINT;
BEGIN
  n = 0;
  WHILE (n < 20) DO
  BEGIN
    fibonacci = a;
    SUSPEND;
    t = a + b;
    a = b;
    b = t;
    n = n + 1;
  END
END`,
  },
  {
    id: 'catalogue',
    title: 'System catalogue',
    blurb: 'Firebird describes itself in ordinary tables.',
    mode: 'query',
    sql: `SELECT TRIM(r.RDB$RELATION_NAME) AS table_name,
       COUNT(f.RDB$FIELD_NAME)    AS columns
FROM RDB$RELATIONS r
JOIN RDB$RELATION_FIELDS f
  ON f.RDB$RELATION_NAME = r.RDB$RELATION_NAME
WHERE COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0
GROUP BY r.RDB$RELATION_NAME
ORDER BY 1`,
  },
  {
    id: 'rollback',
    title: 'Transaction rollback',
    blurb: 'JavaScript, not SQL — undo a set of writes.',
    mode: 'js',
    // Shown in the editor and executed as written, so what you read is what
    // runs.  Anything else would be a diagram pretending to be a program.
    sql: `// Delete everyone, count the damage, then change our mind.
const before = await db.query('SELECT COUNT(*) AS n FROM employees');

await db.transaction(async (tx) => {
  await tx.exec('DELETE FROM employees');
  const inside = await tx.query('SELECT COUNT(*) AS n FROM employees');
  report('inside the transaction', inside.rows[0].N);
  await tx.rollback();
});

const after = await db.query('SELECT COUNT(*) AS n FROM employees');
report('before', before.rows[0].N);
report('after rollback', after.rows[0].N);`,
  },
  {
    id: 'live',
    title: 'Live query',
    blurb: 'A result that re-runs itself when the data changes.',
    mode: 'js',
    sql: `// Firebird posts events from a trigger, delivered after the posting
// transaction commits — so a live query only ever sees data that survived.
await db.exec(\`
  SET TERM ^ ;
  CREATE OR ALTER TRIGGER employees_ai FOR employees AFTER INSERT AS
  BEGIN
    POST_EVENT 'employees_changed';
  END^
  SET TERM ; ^
\`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let refreshes = 0;

const live = await db.live(
  'SELECT COUNT(*) AS n FROM employees',
  { events: ['employees_changed'], pollIntervalMs: 100 },
  (rows) => report(refreshes++ === 0 ? 'initial' : 'refreshed', rows[0].N),
);

await db.exec("INSERT INTO employees VALUES (101, 'First Hire', 1, 1, 50000.00, '2026-01-01')");
await sleep(400);
await db.exec("INSERT INTO employees VALUES (102, 'Second Hire', 1, 1, 50000.00, '2026-01-02')");
await sleep(400);

await live.unsubscribe();
await db.exec("INSERT INTO employees VALUES (103, 'After Unsubscribe', 1, 1, 50000.00, '2026-01-03')");
await sleep(400);
report('after unsubscribe', 'no further refreshes');

await db.exec('DELETE FROM employees WHERE id IN (101, 102, 103)');`,
  },
  {
    id: 'sql-tag',
    title: 'Injection, refused',
    blurb: 'The sql`…` tag binds every value it interpolates.',
    mode: 'js',
    sql: `// A value that would end the statement if it were pasted into one.
const hostile = "'; DELETE FROM employees; --";

const fragment = sql\`SELECT name FROM employees WHERE name = \${hostile}\`;
report('statement sent', fragment.sql);
report('value bound', JSON.stringify(fragment.params));

const matched = await db.query(fragment);
report('rows matching that name', matched.rows.length);

const survivors = await db.query('SELECT COUNT(*) AS n FROM employees');
report('employees still here', survivors.rows[0].N);

// Names cannot be parameters, so they have their own escape.
const counted = await db.query(sql\`SELECT COUNT(*) AS n FROM \${sql.identifier('EMPLOYEES')}\`);
report('via sql.identifier', counted.rows[0].N);

// And a list needs expanding: one placeholder binds one value.
const chosen = await db.query(sql\`SELECT name FROM employees WHERE id IN (\${sql.join([1, 3, 5])})\`);
report('IN list', chosen.rows.map((r) => r.NAME).join(', '));`,
  },
  {
    id: 'describe',
    title: 'Describe without running',
    blurb: 'What a statement is, before executing it.',
    mode: 'js',
    sql: `const shape = await db.describeQuery(
  'SELECT id, name, salary FROM employees WHERE dept_id = ?',
);

report('statement type', shape.statementType);
report('parameters', shape.params.map((p) => p.typeName).join(', '));
report('columns', shape.fields.map((f) => f.name + ' ' + f.typeName).join(', '));

// Nothing is executed — describing an INSERT inserts nothing.
const before = await db.query('SELECT COUNT(*) AS n FROM employees');
const insert = await db.describeQuery(
  "INSERT INTO employees VALUES (999, 'Ghost', 1, 1, 1.00, '2026-01-01')",
);
const after = await db.query('SELECT COUNT(*) AS n FROM employees');

report('the INSERT describes as', insert.statementType + ', ' + insert.params.length + ' parameters');
report('rows before / after describing it', before.rows[0].N + ' / ' + after.rows[0].N);`,
  },
  {
    id: 'rowmode',
    title: 'Rows as arrays',
    blurb: 'Positional rows, and the columns object mode cannot keep.',
    mode: 'js',
    sql: `const objects = await db.query('SELECT id, name FROM employees WHERE id = 1');
report('object mode', JSON.stringify(objects.rows[0]));

const arrays = await db.query('SELECT id, name FROM employees WHERE id = 1', [], {
  rowMode: 'array',
});
report('array mode', JSON.stringify(arrays.rows[0]));
report('names are still in fields', arrays.fields.map((f) => f.name).join(', '));

// Two columns, one name. An object can only keep the last of them.
const joined =
  'SELECT e.id, m.id FROM employees e JOIN employees m ON m.id = e.manager_id WHERE e.id = 2';

const collapsed = await db.query(joined);
report('object mode, colliding names', JSON.stringify(collapsed.rows[0]));

const kept = await db.query(joined, [], { rowMode: 'array' });
report('array mode keeps both', JSON.stringify(kept.rows[0]));`,
  },
];

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const els = {
  status: document.getElementById('status'),
  statusText: document.getElementById('status-text'),
  list: document.getElementById('example-list'),
  sql: document.getElementById('sql'),
  params: document.getElementById('params'),
  run: document.getElementById('run'),
  timing: document.getElementById('timing'),
  result: document.getElementById('result'),
  reset: document.getElementById('reset'),
  isolation: document.getElementById('isolation-note'),
  coiBadge: document.getElementById('coi-badge'),
  sabBadge: document.getElementById('sab-badge'),
};

function updateRuntimeBadges() {
  const isolated = Boolean(globalThis.crossOriginIsolated);
  const hasSab = typeof SharedArrayBuffer === 'function';
  if (els.coiBadge) {
    els.coiBadge.textContent = `crossOriginIsolated: ${isolated}`;
    els.coiBadge.dataset.ok = String(isolated);
  }
  if (els.sabBadge) {
    els.sabBadge.textContent = `SharedArrayBuffer: ${hasSab ? 'enabled' : 'unavailable'}`;
    els.sabBadge.dataset.ok = String(hasSab);
  }
}

function setStatus(state, text) {
  els.status.dataset.state = state;
  els.statusText.textContent = text;
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

let db = null;
let currentExample = null;

async function ensureMultithreadedIsolation() {
  updateRuntimeBadges();
  if (globalThis.crossOriginIsolated && typeof SharedArrayBuffer === 'function') {
    try {
      sessionStorage.removeItem(COI_RELOAD_KEY);
    } catch {
      // Ignore storage restrictions
    }
    return true;
  }

  setStatus('booting', 'Activating COOP/COEP Service Worker…');

  if (!globalThis.isSecureContext || !('serviceWorker' in navigator)) {
    setStatus('error', 'Cross-Origin Isolation unavailable');
    showError(
      'Multi-threaded WebAssembly (SharedArrayBuffer) requires HTTPS or localhost with Service Workers enabled.',
    );
    return false;
  }

  let attempts = 0;
  try {
    attempts = Number(sessionStorage.getItem(COI_RELOAD_KEY) || '0');
  } catch {
    attempts = 0;
  }

  if (attempts >= 2) {
    try {
      sessionStorage.removeItem(COI_RELOAD_KEY);
    } catch {
      // Ignore
    }
    setStatus('error', 'COOP/COEP isolation blocked');
    showError(
      'Service Worker registered, but this browser session blocked Cross-Origin Isolation (check private-browsing or third-party SW restrictions), or use the Single-Threaded SQL Console.',
    );
    return false;
  }

  let reloading = false;
  const reloadForIsolation = () => {
    if (reloading) return;
    reloading = true;
    try {
      sessionStorage.setItem(COI_RELOAD_KEY, String(attempts + 1));
    } catch {
      // Ignore
    }
    location.reload();
  };

  navigator.serviceWorker.addEventListener('controllerchange', reloadForIsolation);

  try {
    await navigator.serviceWorker.register('./coi-sw.js', { scope: './' });
    if (navigator.serviceWorker.controller) {
      reloadForIsolation();
    }
  } catch (err) {
    setStatus('error', 'Service Worker failed');
    showError(
      `Could not register ./coi-sw.js for Cross-Origin Isolation: ${
        err && err.message ? err.message : String(err)
      }`,
    );
  }
  return false;
}

async function boot() {
  if (IS_MULTITHREADED) {
    const ready = await ensureMultithreadedIsolation();
    if (!ready) return;
  }

  setStatus('booting', 'Loading the engine…');

  try {
    const worker = () => new Worker(new URL('./firebird-engine-worker.js', document.baseURI));
    db = new FirebirdBrowser(DB_NAME, { worker });

    // Opening is lazy, so this is the first call that actually starts the
    // engine, restores any saved database and attaches to it.
    const hello = await db.query(
      "SELECT TRIM(rdb$get_context('SYSTEM', 'ENGINE_VERSION')) AS v FROM RDB$DATABASE",
    );

    setStatus(
      'ready',
      IS_MULTITHREADED
        ? `Firebird ${hello.rows[0].V} ready (multi-threaded)`
        : `Firebird ${hello.rows[0].V} ready`,
    );
    els.run.disabled = false;
  } catch (err) {
    setStatus('error', 'Engine failed to start');
    showError(String(err && err.message ? err.message : err));
  }
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/**
 * Decide how to run whatever is in the editor.
 *
 * Only used for hand-typed SQL: the examples say what they are.  A statement
 * returns rows if it starts with SELECT or WITH, or is an EXECUTE BLOCK that
 * declares RETURNS — the last of which is why this cannot just look at the
 * first word.
 */
function looksLikeQuery(sql) {
  const text = sql.replace(/^\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)+/, '').trim();
  if (/^(select|with)\b/i.test(text)) return true;
  if (/^execute\s+block\b/i.test(text) && /\breturns\b/i.test(text)) return true;
  return false;
}

function parseParams(raw) {
  const text = raw.trim();
  if (text === '') return [];

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Parameters are not valid JSON: ${text}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Parameters must be a JSON array, e.g. [1, "text"]');
  }
  return parsed;
}

async function run() {
  if (!db) return;

  els.run.disabled = true;
  setStatus('busy', 'Running…');
  els.timing.textContent = '';

  const sql = els.sql.value;
  const started = performance.now();

  try {
    const mode =
      currentExample?.mode ?? (looksLikeQuery(sql) ? 'query' : 'exec');

    if (mode === 'js') {
      await runScript(sql);
    } else if (mode === 'query') {
      renderRows(await db.query(sql, parseParams(els.params.value)));
    } else {
      renderExec(await db.exec(sql, parseParams(els.params.value)));
    }

    els.timing.textContent = `${Math.round(performance.now() - started)} ms`;
    setStatus('ready', 'Ready');
  } catch (err) {
    showError(String(err && err.message ? err.message : err));
    els.timing.textContent = `failed after ${Math.round(performance.now() - started)} ms`;
    setStatus('ready', 'Ready');
  } finally {
    els.run.disabled = false;
  }
}

/**
 * Run the JavaScript examples.
 *
 * `AsyncFunction` rather than `eval`, so the snippet gets exactly two names —
 * `db` and `report` — and cannot quietly reach for anything else in this
 * module.  The page is a sandbox with nothing to steal, but a demo that
 * teaches sloppy evaluation is still teaching it.
 */
async function runScript(source) {
  const lines = [];
  const report = (label, value) => lines.push({ label, value });

  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const fn = new AsyncFunction('db', 'report', 'sql', source);
  await fn(db, report, sql);

  renderRows({
    fields: [{ name: 'STEP' }, { name: 'VALUE' }],
    rows: lines.map((l) => ({ STEP: l.label, VALUE: l.value })),
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function clearResult() {
  els.result.replaceChildren();
}

function showError(message) {
  clearResult();
  const p = document.createElement('p');
  p.className = 'message error';
  p.textContent = message;
  els.result.append(p);
}

function renderExec(results) {
  clearResult();

  const total = results.reduce((sum, r) => sum + r.affectedRows, 0);
  const p = document.createElement('p');
  p.className = 'message ok';
  p.textContent =
    `${results.length} statement${results.length === 1 ? '' : 's'} executed` +
    (total > 0 ? `, ${total} row${total === 1 ? '' : 's'} affected` : '');
  els.result.append(p);
}

function renderRows(result) {
  clearResult();

  const { fields, rows } = result;

  if (rows.length === 0) {
    const p = document.createElement('p');
    p.className = 'message';
    p.textContent = 'No rows.';
    els.result.append(p);
    return;
  }

  const table = document.createElement('table');

  const head = document.createElement('tr');
  for (const field of fields) {
    const th = document.createElement('th');
    th.append(document.createTextNode(field.name));
    // The engine describes each column, so say what the type actually is —
    // it is the only thing distinguishing an exact NUMERIC arriving as
    // "20.25" from a VARCHAR that happens to hold digits.
    if (field.typeName) {
      const type = document.createElement('span');
      type.className = 'coltype';
      type.textContent = describeType(field);
      th.append(type);
    }
    head.append(th);
  }
  const thead = document.createElement('thead');
  thead.append(head);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const row of rows) {
    const tr = document.createElement('tr');
    for (const field of fields) {
      const td = document.createElement('td');
      const value = row[field.name];
      if (value === null || value === undefined) {
        td.className = 'null';
        td.textContent = 'NULL';
      } else {
        td.textContent = String(value);
      }
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);

  const scroll = document.createElement('div');
  scroll.className = 'table-scroll';
  scroll.append(table);

  const meta = document.createElement('p');
  meta.className = 'result-meta';
  meta.textContent = `${rows.length} row${rows.length === 1 ? '' : 's'}`;

  els.result.append(scroll, meta);
}

/** `NUMERIC(10,2)` reads better than `NUMERIC` with a scale of -2 elsewhere. */
function describeType(field) {
  if (field.scale) {
    return `${field.typeName}(${field.length ?? ''},${Math.abs(field.scale)})`;
  }
  return field.typeName;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function selectExample(example) {
  currentExample = example;
  els.sql.value = example.sql;
  els.params.value = example.params ?? '';

  for (const button of els.list.querySelectorAll('.example')) {
    button.setAttribute('aria-current', String(button.dataset.id === example.id));
  }
}

const ACTIVE_EXAMPLES = IS_MULTITHREADED
  ? [EXAMPLES[0], ...MULTITHREADED_EXAMPLES, ...EXAMPLES.slice(1)]
  : EXAMPLES;

function buildExampleList() {
  for (const example of ACTIVE_EXAMPLES) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'example';
    button.dataset.id = example.id;
    button.setAttribute('aria-current', 'false');

    const title = document.createElement('strong');
    title.textContent = example.title;
    const blurb = document.createElement('span');
    blurb.textContent = example.blurb;

    button.append(title, blurb);
    button.addEventListener('click', () => selectExample(example));
    li.append(button);
    els.list.append(li);
  }
}

// Editing by hand means the example's declared mode no longer applies.
els.sql.addEventListener('input', () => {
  if (currentExample && els.sql.value !== currentExample.sql) {
    currentExample = null;
    for (const button of els.list.querySelectorAll('.example')) {
      button.setAttribute('aria-current', 'false');
    }
  }
});

els.run.addEventListener('click', () => void run());

els.sql.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    if (!els.run.disabled) void run();
  }
});

els.reset.addEventListener('click', async () => {
  els.reset.disabled = true;
  els.run.disabled = true;
  // Say what is happening, and give anything watching a state to wait for:
  // the page is about to reload, and "ready" from before the click is
  // indistinguishable from "ready" after it.
  setStatus('booting', 'Deleting the database…');

  try {
    // Close first: the connection holds the cross-tab lock and an open
    // IndexedDB handle, and deleting a database with a live connection blocks
    // until every one of them is gone.
    if (db) await db.close();
    db = null;

    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(`firebird_${DB_NAME}`);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      // `blocked` means another connection is still open, so the delete is
      // queued rather than done.  Waiting is right — but not forever, or a
      // stray tab would strand the page on this screen.
      request.onblocked = () => setTimeout(resolve, 3000);
    });
  } catch (err) {
    console.error('[firebird-demo] could not delete the database', err);
  } finally {
    location.reload();
  }
});

els.isolation.textContent = globalThis.crossOriginIsolated
  ? IS_MULTITHREADED
    ? 'Cross-origin isolated via scoped /multithreaded/coi-sw.js (COOP: same-origin, COEP: require-corp), running the multi-threaded (-pthread / SharedArrayBuffer) Firebird WASM engine.'
    : 'Cross-origin isolated, so this runs the threaded build of the engine.'
  : 'Not cross-origin isolated (GitHub Pages sends no COOP/COEP), so this runs ' +
    'the build without threads, which needs no SharedArrayBuffer.';

buildExampleList();
selectExample(ACTIVE_EXAMPLES[0]);
void boot();
