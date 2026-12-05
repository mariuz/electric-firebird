/**
 * cli-m35-commands.ts – CLI Subcommand `branch` for Copy-on-Write Database
 * Branching, Diffing & 3-Way Merge (`M35 Item 2`).
 */

import type { CliM28Context } from './cli-m28-commands';
import { createBranchManager, type BranchMergeStrategy } from './cow-branch';

export async function runCliBranch(
  ctx: CliM28Context & { err: (text: string) => void },
): Promise<number> {
  const { positional, flags, cwd, backend, out, err, openCliDatabase } = ctx;
  const uri = positional[1];
  const action = positional[2] ?? 'list';

  if (!uri) {
    err(
      'Usage: firebird-wasm branch <uri> <list|create|checkout|diff|merge|delete> [args] [--from <branch>] [--strategy three-way|ours|theirs]\n',
    );
    return 1;
  }

  const managed = await openCliDatabase(uri, { cwd, backend, allowMissing: false });
  try {
    const mgr = await createBranchManager(managed.db);

    if (action === 'list') {
      const branches = await mgr.listBranches();
      for (const b of branches) {
        const marker = b.isActive ? '*' : ' ';
        out(
          `${marker} ${b.name} (head=${b.headCommitId}, dirty=${b.dirtyPages}, shared=${b.sharedPages}) — ${b.description}\n`,
        );
      }
      return 0;
    }

    if (action === 'create') {
      const name = positional[3];
      if (!name) {
        err('Usage: firebird-wasm branch <uri> create <name> [--from <branch>]\n');
        return 1;
      }
      const from = typeof flags.get('from') === 'string' ? String(flags.get('from')) : undefined;
      const created = await mgr.createBranch(name, { from });
      out(`Created branch "${created.name}" from "${created.parentBranch ?? 'main'}" (${created.headCommitId})\n`);
      return 0;
    }

    if (action === 'checkout') {
      const name = positional[3];
      if (!name) {
        err('Usage: firebird-wasm branch <uri> checkout <name>\n');
        return 1;
      }
      const b = await mgr.checkoutBranch(name);
      out(`Switched to branch "${b.name}" (${b.headCommitId})\n`);
      return 0;
    }

    if (action === 'diff') {
      const src = positional[3];
      const dst = positional[4];
      if (!src) {
        err('Usage: firebird-wasm branch <uri> diff <sourceBranch> [targetBranch]\n');
        return 1;
      }
      const report = await mgr.diffBranch(src, dst);
      out(
        `Diff ${report.sourceBranch} -> ${report.targetBranch}: ${report.totalChanges} change(s) across ${report.tables.length} table(s)\n`,
      );
      return 0;
    }

    if (action === 'merge') {
      const src = positional[3];
      const dst = positional[4];
      if (!src) {
        err('Usage: firebird-wasm branch <uri> merge <sourceBranch> [targetBranch] [--strategy three-way|ours|theirs]\n');
        return 1;
      }
      const rawStrat = typeof flags.get('strategy') === 'string' ? String(flags.get('strategy')) : 'three-way';
      const strategy: BranchMergeStrategy =
        rawStrat === 'ours' || rawStrat === 'theirs' ? rawStrat : 'three-way';
      const report = await mgr.mergeBranch(src, dst, { strategy });
      if (!report.merged) {
        err(`Merge halted with ${report.conflicts.length} conflict(s)\n`);
        return 1;
      }
      out(
        `Merged "${report.sourceBranch}" into "${report.targetBranch}" (${report.autoMergedRows} row(s), commit ${report.commitId})\n`,
      );
      return 0;
    }

    if (action === 'delete') {
      const name = positional[3];
      if (!name) {
        err('Usage: firebird-wasm branch <uri> delete <name>\n');
        return 1;
      }
      await mgr.deleteBranch(name);
      out(`Deleted branch "${name}"\n`);
      return 0;
    }

    err(`Unknown branch subcommand "${action}"\n`);
    return 1;
  } finally {
    await managed.flushAndClose(true);
  }
}
