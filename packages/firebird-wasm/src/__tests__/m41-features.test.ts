/**
 * m41-features.test.ts – Verification Suite for M41:
 *   Post-1.0.3 Hygiene & Fast ODS Template `.fdb` Database Cloning (`DB_GUID` Refresh).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { itWithEngine } from './helpers/engine';
import {
  clearDatabaseTemplateCache,
  findBytesInHeaderPage,
  formatFirebirdGuidBytes,
  generateFirebirdGuidBytes,
  getDatabaseTemplateCacheStats,
  openBrowserDatabase,
  parseFirebirdGuidBytes,
  refreshOdsHeaderGuid,
  syncDatabases,
} from '../index';

const pkgDir = path.resolve(__dirname, '../..');
const repoDir = path.resolve(pkgDir, '../..');

function collectNonTestTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectNonTestTsFiles(full, acc);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

describe('M41: Post-1.0.3 Hygiene & Fast ODS Template .fdb Database Cloning', () => {
  it('M41 Item 1: aligns CHANGELOG.md, standalone replication.js UTC trigger DDL, and cleanup-npm-tags semver ordering', async () => {
    const rootChangelog = fs.readFileSync(path.join(repoDir, 'CHANGELOG.md'), 'utf8');
    const pkgChangelog = fs.readFileSync(path.join(pkgDir, 'CHANGELOG.md'), 'utf8');
    expect(rootChangelog).not.toContain('while the major version is 0');
    expect(pkgChangelog).not.toContain('while the major version is 0');

    const replDemoJs = fs.readFileSync(
      path.join(repoDir, 'demo', 'public', 'replication.js'),
      'utf8',
    );
    expect(replDemoJs).toContain("TIMESTAMP '1970-01-01 00:00:00 UTC' TO CURRENT_TIMESTAMP");

    const { compareSemver } = await import(
      new URL('../../scripts/cleanup-npm-tags.mjs', import.meta.url).href
    );
    expect(compareSemver('1.0.0-rc.1', '1.0.0')).toBeLessThan(0);
    expect(compareSemver('1.0.0-rc.1', '1.0.3')).toBeLessThan(0);
    expect(compareSemver('1.0.3', '1.0.3')).toBe(0);
    expect(compareSemver('1.1.0-rc.1', '1.0.3')).toBeGreaterThan(0);
  });

  it('M41 Item 2a: round-trips Firebird::Guid mixed-endian bytes and refreshes ODS 13 & ODS 14 header GUIDs', () => {
    const knownGuid = '{3FC2227D-CA63-44A3-AB65-A32BFBEAF946}';
    const bytes = parseFirebirdGuidBytes(knownGuid);
    expect(bytes).not.toBeNull();
    // Mixed-endian Firebird::Guid layout verified against real Firebird 6 ODS 14 header dump:
    expect(Buffer.from(bytes!).toString('hex')).toBe('7d22c23f63caa344ab65a32bfbeaf946');
    expect(formatFirebirdGuidBytes(bytes!)).toBe(knownGuid);

    const generated = generateFirebirdGuidBytes();
    const formatted = formatFirebirdGuidBytes(generated);
    expect(formatted).toMatch(
      /^\{[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}\}$/,
    );

    // 1. ODS 14 (Firebird 6.0): fixed struct field at offset 84
    const ods14Page = new Uint8Array(8192);
    ods14Page[0] = 1; // pag_header
    new DataView(ods14Page.buffer).setUint16(16, 8192, true);
    new DataView(ods14Page.buffer).setUint16(18, 0x8000 | 14, true);
    ods14Page.set(bytes!, 84);

    const refreshed14 = refreshOdsHeaderGuid(ods14Page);
    expect(refreshed14.guidOffset).toBe(84);
    expect(refreshed14.guid).not.toBe(knownGuid);
    expect(findBytesInHeaderPage(refreshed14.image, parseFirebirdGuidBytes(refreshed14.guid)!)).toBe(
      84,
    );

    // 2. ODS 13 (Firebird 4 / 5.0 LTS): HDR_guid (type = 12, len = 16) clumplet in hdr_data[] at offset 72+
    const ods13Page = new Uint8Array(8192);
    ods13Page[0] = 1;
    new DataView(ods13Page.buffer).setUint16(16, 8192, true);
    new DataView(ods13Page.buffer).setUint16(18, 0x8000 | 13, true);
    // Prefix dummy clumplet (type 5, len 4) at 72..77, then HDR_guid (type 12, len 16) at 78..95
    ods13Page[72] = 5;
    ods13Page[73] = 4;
    ods13Page[78] = 12;
    ods13Page[79] = 16;
    ods13Page.set(bytes!, 80);

    const refreshed13 = refreshOdsHeaderGuid(ods13Page);
    expect(refreshed13.guidOffset).toBe(80);
    expect(refreshed13.guid).not.toBe(knownGuid);
    expect(findBytesInHeaderPage(refreshed13.image, parseFirebirdGuidBytes(refreshed13.guid)!)).toBe(
      80,
    );
  });

  itWithEngine(
    'M41 Item 2b & 3: clones cached ODS template across memory:// databases with unique DB_GUIDs, full data isolation, and templateCache: false opt-out',
    async () => {
      clearDatabaseTemplateCache();
      expect(getDatabaseTemplateCacheStats()).toEqual({
        hits: 0,
        misses: 0,
        cachedVariants: [],
        templateBytes: 0,
      });

      const db1 = await openBrowserDatabase('memory://m41-one', { eager: true });
      const db2 = await openBrowserDatabase('memory://m41-two', { eager: true });
      const db3 = await openBrowserDatabase('memory://m41-three', { eager: true });
      const dbCold = await openBrowserDatabase('memory://m41-cold', {
        eager: true,
        templateCache: false,
      });

      try {
        const stats = getDatabaseTemplateCacheStats();
        expect(stats.cachedVariants.length).toBeGreaterThanOrEqual(1);
        expect(stats.templateBytes).toBeGreaterThan(1_000_000);
        // db1 populated the cache (1 miss), db2 & db3 hit the cache (2 hits), dbCold opted out (1 miss)
        expect(stats.hits).toBe(2);
        expect(stats.misses).toBe(2);

        // Every cloned database must carry its own distinct Firebird DB_GUID
        const guids = await Promise.all(
          [db1, db2, db3, dbCold].map(async (d) => {
            const r = await d.query<{ G: string }>(
              "SELECT RDB$GET_CONTEXT('SYSTEM', 'DB_GUID') AS G FROM RDB$DATABASE",
            );
            return r.rows[0]!.G;
          }),
        );
        expect(new Set(guids).size).toBe(4);
        for (const g of guids) {
          expect(g).toMatch(/^\{[0-9A-F-]{36}\}$/i);
        }

        // Catalog, sequences, and rows are 100% isolated across cloned databases,
        // and logical replication between two template-cloned databases works seamlessly.
        await db1.exec(
          'CREATE TABLE items (id INT NOT NULL PRIMARY KEY, label VARCHAR(64) NOT NULL)',
        );
        await db1.exec("INSERT INTO items VALUES (1, 'from-clone-1')");

        const tablesInDb2Before = await db2.introspect();
        expect(tablesInDb2Before.tables.map((t) => t.name)).toEqual([]);

        const sync = await syncDatabases(db1, db2, {
          tables: ['ITEMS'],
          direction: 'one-way',
        });
        await sync.stop();

        const syncedRows = await db2.query<{ ID: number; LABEL: string }>(
          'SELECT id, label FROM items',
        );
        expect(syncedRows.rows).toEqual([{ ID: 1, LABEL: 'from-clone-1' }]);
      } finally {
        await db1.close();
        await db2.close();
        await db3.close();
        await dbCold.close();
      }
    },
  );

  it('M41 Item 3b: keeps every non-test .ts file in packages/firebird-wasm/src strictly < 1,000 lines', () => {
    const srcDir = path.join(pkgDir, 'src');
    const offenders: string[] = [];
    for (const file of collectNonTestTsFiles(srcDir)) {
      const lineCount = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
      if (lineCount >= 1000) {
        offenders.push(`${path.relative(pkgDir, file)} (${lineCount} lines)`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
