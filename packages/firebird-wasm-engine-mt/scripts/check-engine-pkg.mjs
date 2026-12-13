import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

for (const rel of ['index.js', 'index.d.ts', 'LICENSE', 'README.md', 'wasm/firebird-embedded.js', 'wasm/firebird-embedded.wasm']) {
  const full = path.join(pkgDir, rel);
  if (!fs.existsSync(full)) {
    problems.push(`missing ${rel}`);
  }
}

const wasmPath = path.join(pkgDir, 'wasm/firebird-embedded.wasm');
if (fs.existsSync(wasmPath)) {
  const mb = fs.statSync(wasmPath).size / (1024 * 1024);
  if (mb < 1) problems.push(`wasm/firebird-embedded.wasm is truncated (${mb.toFixed(2)} MB)`);
}

if (problems.length > 0) {
  console.error('Refusing to publish firebird-wasm-engine-mt:\n  • ' + problems.join('\n  • '));
  process.exit(1);
}
console.log('firebird-wasm-engine-mt publish check passed.');
