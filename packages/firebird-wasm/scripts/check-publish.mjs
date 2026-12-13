/**
 * check-publish.mjs – refuse to publish a package that cannot work.
 *
 * Runs from `prepublishOnly`, so it fires on `npm publish` and `npm pack`.
 *
 * The failure it exists to prevent is specific: `npm run build` compiles the
 * TypeScript but does not produce `firebird-embedded.wasm`, which comes from a
 * separate hour-long Emscripten build. Publish after a plain `build` and the
 * tarball looks complete, installs cleanly, and then 404s the engine in every
 * consumer's browser. Nothing about that is visible at publish time, so it is
 * checked here.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

/** Every file a consumer needs in the core `firebird-wasm` package, and why. */
const REQUIRED = [
  ['dist/index.js', 'Node CJS entry point — run `npm run build`'],
  ['dist/esm/index.js', 'Node/Bundler ESM entry point — run `npm run build`'],
  ['dist/esm/package.json', 'ESM module scope marker — run `npm run build`'],
  ['dist/index.d.ts', 'Node type declarations — run `npm run build`'],
  ['dist/browser/index.js', 'browser CJS entry point — run `npm run build`'],
  ['dist/esm/browser/index.js', 'browser ESM entry point — run `npm run build`'],
  ['dist/browser/index.d.ts', 'browser type declarations — run `npm run build`'],
  ['LICENSE', 'required by the declared licence'],
  ['README.md', 'shown on the npm package page'],
];

for (const [file, why] of REQUIRED) {
  if (!fs.existsSync(path.join(pkgDir, file))) {
    problems.push(`missing ${file}  (${why})`);
  }
}

// Verify split optional engine packages are staged and version-locked (M40).
const corePkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
if (!Array.isArray(corePkg.files) || !corePkg.files.includes('!dist/wasm/**')) {
  problems.push('package.json "files" must exclude "!dist/wasm/**" so WASM binaries ship only via split optional engine packages');
}
if (corePkg.optionalDependencies?.['firebird-wasm-engine-st'] !== corePkg.version) {
  problems.push(
    `optionalDependencies["firebird-wasm-engine-st"] (${corePkg.optionalDependencies?.['firebird-wasm-engine-st']}) must match package version (${corePkg.version})`,
  );
}

for (const [engPkgName, files] of [
  ['firebird-wasm-engine-st', ['firebird-embedded-st.js', 'firebird-embedded-st.wasm']],
  ['firebird-wasm-engine-mt', ['firebird-embedded.js', 'firebird-embedded.wasm']],
]) {
  const engDir = path.resolve(pkgDir, '..', engPkgName);
  const engPkgJsonPath = path.join(engDir, 'package.json');
  if (!fs.existsSync(engPkgJsonPath)) {
    problems.push(`missing sibling engine package ${engPkgName}`);
    continue;
  }
  const engPkg = JSON.parse(fs.readFileSync(engPkgJsonPath, 'utf8'));
  if (engPkg.version !== corePkg.version) {
    problems.push(`${engPkgName} version (${engPkg.version}) does not match firebird-wasm (${corePkg.version}) — run \`npm run build\``);
  }
  for (const name of files) {
    const staged = path.join(engDir, 'wasm', name);
    if (!fs.existsSync(staged)) {
      problems.push(`missing ${engPkgName}/wasm/${name} — run \`npm run build:wasm && npm run build\``);
      continue;
    }
    if (name.endsWith('.wasm')) {
      const mb = fs.statSync(staged).size / 1024 / 1024;
      if (mb < 1) {
        problems.push(`${engPkgName}/wasm/${name} is only ${mb.toFixed(2)} MB; expected ~9 MB — truncated build`);
      }
    }
  }
}

// Compiled tests in the tarball are dead weight and confuse consumers reading
// the package. tsconfig.build.json should have excluded them.
const shippedTests = path.join(pkgDir, 'dist/__tests__');
if (fs.existsSync(shippedTests)) {
  problems.push(
    'dist/__tests__ exists — build with tsconfig.build.json so tests stay ' +
      'out of the published package',
  );
}

// The files being there is not the engine working: 0.20.1 shipped a pair of the
// right names and sizes that could not open a database (check-engine.mjs). With
// every file present, each build is run through a database's life before publish.
if (problems.length === 0) {
  const { checkEngine } = await import('./check-engine.mjs');
  for (const r of await checkEngine()) {
    if (r.skipped) console.log(`publish check: the ${r.name} build not run here (${r.skipped})`);
    else if (!r.ok) {
      problems.push(
        `dist/wasm/${r.file} (the ${r.name} build) does not work: ${r.problem}. ` +
          'Rebuild it (`npm run build:wasm`) or take the CI build from the release',
      );
    }
  }

  const { checkBundlesAndDualExports } = await import('./check-bundle-size.mjs');
  const bundleCheck = await checkBundlesAndDualExports({ quiet: true });
  if (!bundleCheck.ok) {
    for (const p of bundleCheck.problems) problems.push(p);
  }

  const { checkApiSurface } = await import('./check-api-surface.mjs');
  const apiCheck = await checkApiSurface({ quiet: true });
  if (!apiCheck.ok) {
    for (const p of apiCheck.problems) problems.push(p);
  }
}

if (problems.length > 0) {
  console.error('\nRefusing to publish:\n');
  for (const problem of problems) console.error(`  • ${problem}`);
  console.error(
    '\nA full release build is:\n' +
      '  npm run clean -w packages/firebird-wasm\n' +
      '  npm run build:wasm -w packages/firebird-wasm   # writes dist/wasm\n' +
      '  npm run build -w packages/firebird-wasm        # writes dist/*.js\n' +
      '\nThat order matters: `clean` removes dist, including the artifact.\n',
  );
  process.exit(1);
}

console.log('publish check: all required files present, and the engine runs');
