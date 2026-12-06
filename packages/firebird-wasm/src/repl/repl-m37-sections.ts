/**
 * repl-m37-sections.ts – `<firebird-repl>` SQL/MED Foreign Data Wrapper (`FB_FDW_TABLES$`)
 * & Dynamic Data Masking (`FB_MASKING_POLICIES$`) Inspector Helpers (`M37 Item 5`).
 */

import {
  fetchPersistedMaskingPolicies,
  type PersistedMaskingPolicyInfo,
} from '../data-privacy';
import {
  fetchPersistedWorkflows,
  fetchPersistedZanzibarTuples,
  type PersistedWorkflowInfo,
  type ZanzibarTuple,
} from '../dbos-zanzibar';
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

export async function fetchReplWorkflows(
  db: ReplDatabase,
): Promise<PersistedWorkflowInfo[]> {
  try {
    return await fetchPersistedWorkflows(toReplObjQuery(db));
  } catch {
    return [];
  }
}

export async function fetchReplZanzibarTuples(
  db: ReplDatabase,
): Promise<ZanzibarTuple[]> {
  try {
    return await fetchPersistedZanzibarTuples(toReplObjQuery(db));
  } catch {
    return [];
  }
}

export function appendM38ReplSections(
  panel: HTMLElement,
  opts: {
    readonly workflows?: readonly PersistedWorkflowInfo[];
    readonly zanzibarTuples?: readonly ZanzibarTuple[];
  },
): void {
  if (opts.workflows && opts.workflows.length > 0) {
    const wfBox = el('div', 'schema-sub dbos-workflows-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Durable DBOS Workflows (FB_DBOS_WORKFLOWS$)';
    wfBox.append(title);
    const wfList = el('ul', 'schema-list dbos-workflow-list');
    for (const wf of opts.workflows) {
      const li = el('li', 'schema-meta-item dbos-workflow-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${wf.workflowId} (${wf.workflowName})`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `${wf.status} · steps:${wf.completedSteps}${wf.compensatedSteps > 0 ? ` · comp:${wf.compensatedSteps}` : ''}`;
      li.append(nameSpan, badge);
      wfList.append(li);
    }
    wfBox.append(wfList);
    panel.append(wfBox);
  }

  if (opts.zanzibarTuples && opts.zanzibarTuples.length > 0) {
    const znBox = el('div', 'schema-sub zanzibar-tuples-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Zanzibar ReBAC Tuples (FB_ZANZIBAR_TUPLES$)';
    znBox.append(title);
    const znList = el('ul', 'schema-list zanzibar-tuple-list');
    for (const zt of opts.zanzibarTuples) {
      const li = el('li', 'schema-meta-item zanzibar-tuple-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${zt.object}#${zt.relation}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `@${zt.user}`;
      li.append(nameSpan, badge);
      znList.append(li);
    }
    znBox.append(znList);
    panel.append(znBox);
  }
}
