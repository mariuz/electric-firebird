#!/usr/bin/env node
/**
 * cleanup-npm-tags.mjs – Audit (and optionally fix with `--apply`) stale npm
 * `next` dist-tags and deprecated early `1.0.0` / `1.0.0-rc.1` releases across
 * `firebird-wasm`, `firebird-wasm-engine-st`, and `firebird-wasm-engine-mt` (`M41`).
 *
 * Usage:
 *   node packages/firebird-wasm/scripts/cleanup-npm-tags.mjs           # dry-run audit
 *   node packages/firebird-wasm/scripts/cleanup-npm-tags.mjs --apply   # run npm commands
 */

import { execFileSync } from 'node:child_process';

const PACKAGES = [
  'firebird-wasm',
  'firebird-wasm-engine-st',
  'firebird-wasm-engine-mt',
];

const DEPRECATIONS = [
  {
    version: '1.0.0-rc.1',
    reason: 'Superseded by 1.0.3+ (1.0.0-rc.1 engine packages omitted .wasm binaries)',
  },
  {
    version: '1.0.0',
    reason: 'Repaired in 1.0.2+ (1.0.0 engine packages omitted .wasm binaries)',
  },
];

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(String(v || '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
  };
}

/** Return `< 0` when `a < b`, `0` when equal, `> 0` when `a > b`. */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease !== null && pb.prerelease === null) return -1;
  if (pa.prerelease === null && pb.prerelease !== null) return 1;
  return String(pa.prerelease).localeCompare(String(pb.prerelease));
}

async function fetchPackageMeta(pkg) {
  const res = await fetch(`https://registry.npmjs.org/${pkg}`);
  if (!res.ok) {
    throw new Error(`Registry HTTP ${res.status} for ${pkg}`);
  }
  return res.json();
}

async function main() {
  const apply = process.argv.includes('--apply');
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const planned = [];

  for (const pkg of PACKAGES) {
    const meta = await fetchPackageMeta(pkg);
    const tags = meta['dist-tags'] ?? {};
    const versions = meta.versions ?? {};
    const latest = tags.latest;
    const next = tags.next;

    console.log(`${pkg}: latest=${latest ?? 'none'}, next=${next ?? 'none'}`);

    if (latest && next && compareSemver(next, latest) < 0) {
      planned.push({
        label: `Remove stale dist-tag next (${next} < latest ${latest}) on ${pkg}`,
        args: ['dist-tag', 'rm', pkg, 'next'],
      });
    }

    for (const dep of DEPRECATIONS) {
      const verMeta = versions[dep.version];
      if (verMeta && !verMeta.deprecated) {
        planned.push({
          label: `Deprecate ${pkg}@${dep.version}`,
          args: ['deprecate', `${pkg}@${dep.version}`, dep.reason],
        });
      }
    }
  }

  if (planned.length === 0) {
    console.log('All npm dist-tags and deprecations are clean.');
    return;
  }

  console.log(`\n${apply ? 'Executing' : 'Planned'} ${planned.length} registry action(s):`);
  for (const item of planned) {
    console.log(`  • ${item.label}`);
    console.log(`    npm ${item.args.map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' ')}`);
    if (apply) {
      execFileSync(npmBin, item.args, { stdio: 'inherit' });
    }
  }

  if (!apply) {
    console.log('\nDry run complete. Re-run with --apply (authenticated via `npm login`) to apply.');
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('cleanup-npm-tags.mjs')) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
