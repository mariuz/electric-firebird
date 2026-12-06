/**
 * repl-m37-sections.ts – `<firebird-repl>` SQL/MED Foreign Data Wrapper (`FB_FDW_TABLES$`)
 * & Dynamic Data Masking (`FB_MASKING_POLICIES$`) Inspector Helpers (`M37 Item 5`).
 */

import {
  fetchPersistedMaskingPolicies,
  type PersistedMaskingPolicyInfo,
} from '../data-privacy';
import {
  fetchPersistedForeignTables,
  type PersistedForeignTableInfo,
} from '../foreign-data-wrapper';
import type { Row } from '../types';
import { el } from './repl-styles';
import type { ReplDatabase } from './repl-types';

function toReplObjQuery(db: ReplDatabase) {
  return {
    query: async <T extends Row = Row>(sqlText: string, params: unknown[] = []) => {
      const res = await db.query(sqlText, params, { rowMode: 'array' });
      const rows = res.rows.map((cols) =>
        Object.fromEntries(res.fields.map((f, idx) => [f.name, cols[idx]])),
      ) as unknown as T[];
      return { fields: res.fields, rows };
    },
  };
}

export async function fetchReplForeignTables(
  db: ReplDatabase,
): Promise<PersistedForeignTableInfo[]> {
  try {
    return await fetchPersistedForeignTables(toReplObjQuery(db));
  } catch {
    return [];
  }
}

export async function fetchReplMaskingPolicies(
  db: ReplDatabase,
): Promise<PersistedMaskingPolicyInfo[]> {
  try {
    return await fetchPersistedMaskingPolicies(toReplObjQuery(db));
  } catch {
    return [];
  }
}

export function appendM37ReplSections(
  panel: HTMLElement,
  opts: {
    readonly foreignTables?: readonly PersistedForeignTableInfo[];
    readonly maskingPolicies?: readonly PersistedMaskingPolicyInfo[];
  },
): void {
  if (opts.foreignTables && opts.foreignTables.length > 0) {
    const fdwBox = el('div', 'schema-sub fdw-tables-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'SQL/MED Foreign Tables (FB_FDW_TABLES$)';
    fdwBox.append(title);
    const fdwList = el('ul', 'schema-list fdw-table-list');
    for (const ft of opts.foreignTables) {
      const li = el('li', 'schema-meta-item fdw-table-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${ft.tableName} → ${ft.serverName}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `${ft.wrapper} · cols:${ft.columns.length}`;
      li.append(nameSpan, badge);
      fdwList.append(li);
    }
    fdwBox.append(fdwList);
    panel.append(fdwBox);
  }

  if (opts.maskingPolicies && opts.maskingPolicies.length > 0) {
    const mpBox = el('div', 'schema-sub masking-policies-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Dynamic Data Masking Policies (FB_MASKING_POLICIES$)';
    mpBox.append(title);
    const mpList = el('ul', 'schema-list masking-policy-list');
    for (const mp of opts.maskingPolicies) {
      const li = el('li', 'schema-meta-item masking-policy-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${mp.name} on ${mp.tableName}.${mp.columnName}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `${mp.strategy.toUpperCase()}${mp.exemptRoles.length > 0 ? ` · exempt:${mp.exemptRoles.join(',')}` : ''}`;
      li.append(nameSpan, badge);
      mpList.append(li);
    }
    mpBox.append(mpList);
    panel.append(mpBox);
  }
}
