import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

for (const rel of ['index.js', 'index.d.ts', 'LICENSE', 'README.md', 'wasm/firebird-embedded-st.js', 'wasm/firebird-embedded-st.wasm']) {
  const full = path.join(pkgDir, rel);
  if (!fs.existsSync(full)) {
    problems.push(`missing ${rel}`);
  }
}

const wasmPath = path.join(pkgDir, 'wasm/firebird-embedded-st.wasm');
if (fs.existsSync(wasmPath)) {
  const mb = fs.statSync(wasmPath).size / (1024 * 1024);
  if (mb < 1) problems.push(`wasm/firebird-embedded-st.wasm is truncated (${mb.toFixed(2)} MB)`);
}

// The files being on disk is not the files being in the tarball: npm 12 left
// them out of 1.0.0-rc.1 and 1.0.0 because of a nested wasm/.gitignore. Ask npm
// itself what it would publish.
if (problems.length === 0) {
  try {
    const out = execSync('npm pack --dry-run --json --ignore-scripts', { cwd: pkgDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    // npm <= 11 prints an array of packages, npm 12 an object keyed by package name.
    const parsed = JSON.parse(out);
    const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
    if (!Array.isArray(entry?.files)) throw new Error('unexpected output from npm pack --json');
    const packed = new Set(entry.files.map((f) => f.path));
    for (const rel of ['wasm/firebird-embedded-st.js', 'wasm/firebird-embedded-st.wasm']) {
      if (!packed.has(rel)) problems.push(`${rel} exists but npm would not pack it (an ignore file is excluding it)`);
    }
  } catch (err) {
    problems.push(`could not list the tarball with npm pack --dry-run: ${err?.message ?? err}`);
  }
}

if (problems.length > 0) {
  console.error('Refusing to publish firebird-wasm-engine-st:\n  • ' + problems.join('\n  • '));
  process.exit(1);
}
console.log('firebird-wasm-engine-st publish check passed.');
