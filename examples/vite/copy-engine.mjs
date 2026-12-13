// Copy installed Firebird WASM engine binaries out of node_modules (resolving
// split optional engine packages `firebird-wasm-engine-st` / `-mt` first, with
// fallback to local monorepo `dist/wasm`). Usage: node copy-engine.mjs <dir>
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';

const target = process.argv[2];
const require = createRequire(import.meta.url);
const fallbackWasmDir = path.join(path.dirname(require.resolve('firebird-wasm/package.json')), 'dist/wasm');

function resolveArtifact(pkgName, file) {
  try {
    return require.resolve(`${pkgName}/wasm/${file}`);
  } catch {
    const candidate = path.join(fallbackWasmDir, file);
    return fs.existsSync(candidate) ? candidate : null;
  }
}

fs.mkdirSync(target, { recursive: true });
const copied = [];
for (const [pkg, files] of [
  ['firebird-wasm-engine-st', ['firebird-embedded-st.js', 'firebird-embedded-st.wasm']],
  ['firebird-wasm-engine-mt', ['firebird-embedded.js', 'firebird-embedded.wasm']],
]) {
  for (const file of files) {
    const src = resolveArtifact(pkg, file);
    if (src) {
      fs.copyFileSync(src, path.join(target, file));
      copied.push(file);
    }
  }
}
if (copied.length === 0) {
  throw new Error('No Firebird WASM engine package or dist/wasm build found.');
}
console.log(`engine copied to ${target}/ (${copied.join(', ')})`);
