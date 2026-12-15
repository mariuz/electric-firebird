/**
 * generate-api-docs.mjs – Zero-dependency TypeScript `.d.ts` + TSDoc static HTML
 * API Reference generator (`npm run docs:api` -> `demo/dist/api/index.html`).
 *
 * Published to GitHub Pages alongside the interactive SQL Console and Replication
 * Simulator so consumers can browse every subpath, stability tier, JSDoc summary,
 * and TypeScript signature at `/api/`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { SUBPATH_STABILITY } from './check-api-surface.mjs';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.resolve(pkgDir, '..', '..');
const defaultOutDir = path.join(repoDir, 'demo', 'dist', 'api');

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function classifyFlags(flags) {
  if (flags & ts.SymbolFlags.Function) return 'function';
  if (flags & ts.SymbolFlags.Class) return 'class';
  if (flags & ts.SymbolFlags.Enum) return 'enum';
  if (flags & ts.SymbolFlags.Variable) return 'const';
  if (flags & ts.SymbolFlags.Interface) return 'interface';
  if (flags & ts.SymbolFlags.TypeAlias) return 'type';
  return 'export';
}

export function generateApiDocs({ outDir = defaultOutDir, quiet = false } = {}) {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const version = pkgJson.version;
  const exportMap = pkgJson.exports ?? {};

  const dtsEntries = [];
  const keyByPath = new Map();

  for (const [key, meta] of Object.entries(SUBPATH_STABILITY)) {
    const target = exportMap[key];
    const typesRel = typeof target === 'object' && target !== null ? target.types : null;
    if (!typesRel) continue;
    const abs = path.resolve(pkgDir, typesRel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing ${typesRel} for ${meta.importPath} — run npm run build first.`);
    }
    dtsEntries.push(abs);
    keyByPath.set(path.normalize(abs), key);
  }

  const program = ts.createProgram(dtsEntries, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    strict: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();

  const sections = [];
  let totalSymbols = 0;

  for (const abs of dtsEntries) {
    const key = keyByPath.get(path.normalize(abs));
    const meta = SUBPATH_STABILITY[key];
    const sf = program.getSourceFile(abs);
    const modSym = sf ? checker.getSymbolAtLocation(sf) : undefined;
    const exportsList = modSym ? checker.getExportsOfModule(modSym) : [];
    const sorted = [...exportsList].sort((a, b) => a.getName().localeCompare(b.getName()));

    const items = sorted.map((sym) => {
      const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
      const eff = target && target.name !== 'unknown' ? target : sym;
      const kind = classifyFlags(eff.flags);
      const doc = ts.displayPartsToString(eff.getDocumentationComment(checker)).trim();
      const decl = eff.valueDeclaration ?? eff.declarations?.[0];
      const t =
        decl && (kind === 'function' || kind === 'const' || kind === 'enum')
          ? checker.getTypeOfSymbolAtLocation(eff, decl)
          : checker.getDeclaredTypeOfSymbol(eff);
      const sig = checker
        .typeToString(t, sf, ts.TypeFormatFlags.NoTruncation)
        .replace(/import\("[^"]+"\)\./g, '');
      return { name: sym.getName(), kind, sig, doc };
    });

    totalSymbols += items.length;
    sections.push({ key, ...meta, items });
  }

  const navLinks = sections
    .map((s) => {
      const id = s.importPath.replace(/[^a-z0-9]+/gi, '-');
      return `<a href="#${id}" class="nav-item" data-tier="${s.tier}"><span>${escapeHtml(s.importPath)}</span><span class="badge tier-${s.tier}">${s.tier}</span></a>`;
    })
    .join('\n');

  const bodySections = sections
    .map((s) => {
      const id = s.importPath.replace(/[^a-z0-9]+/gi, '-');
      const cards = s.items
        .map(
          (it) => `<div class="sym-card" data-name="${escapeHtml(it.name.toLowerCase())}">
  <div class="sym-head"><span class="kind kind-${it.kind}">${it.kind}</span><code>${escapeHtml(it.name)}</code></div>
  <pre class="sig">${escapeHtml(it.sig)}</pre>
  ${it.doc ? `<p class="doc">${escapeHtml(it.doc)}</p>` : ''}
</div>`,
        )
        .join('\n');
      return `<section id="${id}" class="subpath-sec">
  <div class="sec-head">
    <h2><code>${escapeHtml(s.importPath)}</code></h2>
    <span class="badge tier-${s.tier}">${s.tier.toUpperCase()}</span>
    <span class="count">${s.items.length} exports</span>
  </div>
  <p class="sec-summary">${escapeHtml(s.summary)}</p>
  <div class="sym-list">${cards}</div>
</section>`;
    })
    .join('\n');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>firebird-wasm v${escapeHtml(version)} — TypeScript API Reference</title>
  <style>
    :root { --bg:#0d1117; --panel:#161b22; --border:#30363d; --fg:#e6edf3; --muted:#8b949e; --accent:#58a6ff; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--fg); display:flex; min-height:100vh; }
    aside { width:310px; border-right:1px solid var(--border); background:var(--panel); padding:16px; position:sticky; top:0; height:100vh; overflow-y:auto; flex-shrink:0; }
    main { flex:1; padding:28px 36px; max-width:1100px; }
    h1 { font-size:1.35rem; margin:0 0 6px; }
    .meta { color:var(--muted); font-size:0.85rem; margin-bottom:14px; }
    #search { width:100%; padding:8px 10px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--fg); margin-bottom:12px; }
    .nav-item { display:flex; justify-content:space-between; align-items:center; padding:6px 8px; border-radius:6px; color:var(--fg); text-decoration:none; font-size:0.82rem; margin-bottom:2px; }
    .nav-item:hover { background:#21262d; }
    .badge { font-size:0.68rem; padding:2px 6px; border-radius:10px; font-weight:600; text-transform:uppercase; }
    .tier-stable { background:#1f6feb33; color:#58a6ff; border:1px solid #1f6feb88; }
    .tier-beta { background:#9e6a0333; color:#d29922; border:1px solid #9e6a0388; }
    .tier-experimental { background:#8957e533; color:#bc8cff; border:1px solid #8957e588; }
    .subpath-sec { margin-bottom:42px; border-bottom:1px solid var(--border); padding-bottom:28px; }
    .sec-head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
    .sec-head h2 { margin:0; font-size:1.2rem; }
    .count { color:var(--muted); font-size:0.82rem; }
    .sec-summary { color:var(--muted); margin:8px 0 16px; }
    .sym-card { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:12px 14px; margin-bottom:10px; }
    .sym-head { display:flex; align-items:center; gap:8px; font-size:0.95rem; font-weight:600; }
    .kind { font-size:0.7rem; padding:1px 6px; border-radius:4px; background:#30363d; color:var(--muted); font-weight:500; }
    .sig { margin:8px 0 0; padding:8px 10px; background:var(--bg); border-radius:6px; overflow-x:auto; font-size:0.8rem; color:#a5d6ff; }
    .doc { margin:8px 0 0; font-size:0.85rem; color:var(--muted); white-space:pre-line; }
    .top-links a { color:var(--accent); text-decoration:none; font-size:0.85rem; margin-right:14px; }
  </style>
</head>
<body>
  <aside>
    <h1>firebird-wasm</h1>
    <div class="meta">v${escapeHtml(version)} · ${sections.length} subpaths · ${totalSymbols} exports</div>
    <div class="top-links" style="margin-bottom:12px;">
      <a href="../index.html">SQL Console (ST)</a>
      <a href="../multithreaded/">SQL Console (MT)</a>
      <a href="../replication.html">Replication</a>
    </div>
    <input id="search" type="search" placeholder="Filter symbols (e.g. openDatabase)..." />
    <nav>${navLinks}</nav>
  </aside>
  <main>
    ${bodySections}
  </main>
  <script>
    const input = document.getElementById('search');
    input.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase();
      for (const card of document.querySelectorAll('.sym-card')) {
        card.style.display = !q || card.dataset.name.includes(q) ? '' : 'none';
      }
    });
  </script>
</body>
</html>
`;

  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'index.html');
  fs.writeFileSync(outFile, html, 'utf8');
  if (!quiet) {
    console.log(
      `docs:api: generated ${path.relative(repoDir, outFile)} (${sections.length} subpaths, ${totalSymbols} symbols)`,
    );
  }
  return { outFile, subpathCount: sections.length, symbolCount: totalSymbols };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const outFlagIdx = process.argv.indexOf('--out');
  const outDir =
    outFlagIdx >= 0 && process.argv[outFlagIdx + 1]
      ? path.resolve(process.argv[outFlagIdx + 1])
      : defaultOutDir;
  generateApiDocs({ outDir });
}
