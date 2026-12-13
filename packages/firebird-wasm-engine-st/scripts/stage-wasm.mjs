import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcWasmDir = path.resolve(pkgDir, '../firebird-wasm/dist/wasm');
const destDir = path.join(pkgDir, 'wasm');
const licenseSrc = path.resolve(pkgDir, '../firebird-wasm/LICENSE');

if (fs.existsSync(licenseSrc) && !fs.existsSync(path.join(pkgDir, 'LICENSE'))) {
  fs.copyFileSync(licenseSrc, path.join(pkgDir, 'LICENSE'));
}

fs.mkdirSync(destDir, { recursive: true });
for (const file of ['firebird-embedded-st.js', 'firebird-embedded-st.wasm']) {
  const src = path.join(srcWasmDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(destDir, file));
  }
}
