/**
 * repl-presence-audit.ts – Collaborative Presence Peer Badges, `"FB_AUDIT_LOG$"`
 * Hash-Chain Verification, MCP/Prometheus, Adaptive Index Advisor & Job Queue
 * Helpers for `<firebird-repl>` (`M26`–`M28`).
 */

import {
  verifyAuditChain,
  type AuditChainVerificationResult,
  type AuditSignAlgorithm,
} from '../audit-log';
import {
  createFirebirdMcpServer,
  type McpToolDescriptor,
} from '../mcp-server';
import { formatPrometheusMetrics } from '../otel-metrics';
import {
  createWorkloadAdvisor,
  type WorkloadAdvisorReport,
} from '../workload-advisor';
import {
  DEFAULT_JOB_QUEUE_TABLE,
  createJobQueue,
  type JobQueueStats,
} from '../job-queue';
import { DEFAULT_SPATIAL_INDEX_TABLE } from '../spatial';
import {
  createTimeSeriesStore,
  type TimeSeriesPolicyInfo,
} from '../timeseries';
import {
  listTemporalTables,
  type TemporalTableInfo,
} from '../temporal-table';
import {
  fetchPersistedEventProjections,
  type EventProjectionStatus,
} from '../event-store';
import {
  fetchPersistedJsonGinIndexes,
  type JsonGinIndexInfo,
} from '../jsonb-gin';
import {
  fetchPersistedTrigramIndexes,
  type TrigramIndexInfo,
} from '../trigram';
import {
  fetchPersistedIncrementalViews,
  type IncrementalViewInfo,
} from '../ivm';
import {
  fetchPersistedGraphs,
  type PropertyGraphSummary,
} from '../age-graph';
import {
  fetchPersistedRlsPolicies,
  type RlsPolicyInfo,
} from '../rls-policy';
import {
  fetchPersistedCrdtDocs,
  type PersistedCrdtDocSummary,
} from '../crdt-doc';
import {
  fetchPersistedIcebergTables,
  type PersistedIcebergTableSummary,
} from '../iceberg';
import {
  fetchPersistedLtreeIndexes,
  type LtreeIndexInfo,
} from '../ltree-range';
import {
  fetchPersistedBranches,
  type PersistedDatabaseBranch,
} from '../cow-branch';
import {
  fetchPersistedSketches,
  type PersistedSketchSummary,
} from '../olap-sketches';
import {
  fetchPersistedDeltaTables,
  type PersistedDeltaTableSummary,
} from '../delta-lake';
import {
  fetchPersistedPartitions,
  type PersistedPartitionInfo,
} from '../partition-manager';
import type { OptimisticMutationStore } from '../optimistic-store';
import type { UndoRedoEntry, UndoRedoManager } from '../undo-redo';
import type { ReplicationStats } from '../replication';
import type { PresenceRoom } from '../replication/presence';
import type { Row } from '../types';
import { asError, el } from './repl-styles';
import type {
  ReplDatabase,
  ReplEntry,
  ReplSpatialIndexSummary,
} from './repl-types';

function createReplObjectQueryAdapter(db: ReplDatabase) {
  return {
    query: async <T extends Row = Row>(sqlText: string, params: unknown[] = []) => {
      const res = await db.query(sqlText, params, { rowMode: 'array' });
      const rows = res.rows.map((cols) =>
        Object.fromEntries(res.fields.map((f, idx) => [f.name, cols[idx]])),
      ) as unknown as T[];
      return { fields: res.fields, rows };
    },
    ...(typeof db.explain === 'function'
      ? { explain: (s: string, o?: { detailed?: boolean }) => db.explain!(s, o) }
      : {}),
    ...(typeof db.introspect === 'function'
      ? { introspect: () => db.introspect!() }
      : {}),
    ...(typeof db.monitorStats === 'function'
      ? { monitorStats: () => db.monitorStats!() }
      : {}),
  };
}

export function getReplMcpTools(
  db: ReplDatabase | null,
  allowWrites = false,
): McpToolDescriptor[] {
  const srv = createFirebirdMcpServer(
    {
      query: async <T extends Row = Row>(sqlText: string, params: unknown[] = []) => {
        if (!db) return { fields: [], rows: [] as T[] };
        const res = await db.query(sqlText, params, { rowMode: 'array' });
        const rows = res.rows.map((cols) =>
          Object.fromEntries(res.fields.map((f, idx) => [f.name, cols[idx]])),
        ) as unknown as T[];
        return { fields: res.fields, rows };
      },
    },
    { allowWrites },
  );
  return srv.listTools();
}

export async function exportReplPrometheusMetrics(
  db: ReplDatabase | null,
  replicator?: { stats(): Promise<ReplicationStats> } | null,
): Promise<string> {
  const [monitor, dbInfo, replication] = await Promise.all([
    db?.monitorStats ? db.monitorStats().catch(() => null) : null,
    db?.databaseInfo ? db.databaseInfo().catch(() => null) : null,
    replicator ? replicator.stats().catch(() => null) : null,
  ]);
  return formatPrometheusMetrics({ monitor, dbInfo, replication });
}

export async function executeReplWorkloadAdvisor(
  db: ReplDatabase,
  extraQueries: readonly string[] = [],
): Promise<WorkloadAdvisorReport> {
  const adapter = createReplObjectQueryAdapter(db);
  const advisor = createWorkloadAdvisor(adapter, { captureLiveQueries: false });
  try {
    return await advisor.analyze(extraQueries);
  } finally {
    advisor.dispose();
  }
}

export async function fetchReplJobQueueStats(
  db: ReplDatabase,
): Promise<JobQueueStats> {
  try {
    const check = await db.query(
      `SELECT 1 FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [DEFAULT_JOB_QUEUE_TABLE],
      { rowMode: 'array' },
    );
    if (check.rows.length === 0) {
      return {
        pending: 0,
        running: 0,
        completed: 0,
        dead: 0,
        dlqCount: 0,
        schedulesCount: 0,
      };
    }
    const queue = createJobQueue(createReplObjectQueryAdapter(db));
    return await queue.stats();
  } catch {
    return {
      pending: 0,
      running: 0,
      completed: 0,
      dead: 0,
      dlqCount: 0,
      schedulesCount: 0,
    };
  }
}

export function appendMcpAndPrometheusSections(
  panel: HTMLElement,
  opts: {
    mcpTools?: readonly McpToolDescriptor[];
    prometheusText?: string | null;
    onExportPrometheus?: () => void;
    advisorReport?: WorkloadAdvisorReport | null;
    onRunAdvisor?: () => void;
    onLoadAdvisorSql?: (ddl: string) => void;
    jobQueueStats?: JobQueueStats | null;
  },
): void {
  if (opts.onRunAdvisor || opts.advisorReport) {
    const advBox = el('div', 'schema-sub workload-advisor-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Adaptive Index & Workload Advisor';
    advBox.append(title);
    if (opts.onRunAdvisor) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'advisor-run-btn';
      btn.textContent = 'Run Index Advisor';
      btn.addEventListener('click', () => opts.onRunAdvisor?.());
      advBox.append(btn);
    }
    if (opts.advisorReport) {
      const recs = opts.advisorReport.recommendations;
      const summary = el('p', 'inspector-summary workload-advisor-summary');
      summary.textContent =
        recs.length === 0
          ? `0 index issues across ${opts.advisorReport.analyzedQueries} analyzed query(s).`
          : `${recs.length} recommendation(s) across ${opts.advisorReport.analyzedQueries} query(s):`;
      advBox.append(summary);
      if (recs.length > 0) {
        const ddlScript = recs.map((r) => `-- [${r.severity.toUpperCase()}] ${r.kind}: ${r.rationale}\n${r.sql}`).join('\n');
        const pre = el('pre', 'schema-view-source workload-advisor-output');
        pre.textContent = ddlScript;
        advBox.append(pre);
        if (opts.onLoadAdvisorSql) {
          const loadBtn = document.createElement('button');
          loadBtn.type = 'button';
          loadBtn.className = 'advisor-load-ddl-btn';
          loadBtn.textContent = 'Load Recommended DDL in Editor';
          const rawDdl = recs.map((r) => r.sql).join('\n');
          loadBtn.addEventListener('click', () => opts.onLoadAdvisorSql?.(rawDdl));
          advBox.append(loadBtn);
        }
      }
    }
    panel.append(advBox);
  }

  if (opts.jobQueueStats) {
    const jq = opts.jobQueueStats;
    const jqBox = el('div', 'schema-sub job-queue-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Durable Job Queue (FB_JOB_QUEUE$)';
    jqBox.append(title);
    const summary = el('p', 'inspector-summary job-queue-summary');
    summary.textContent =
      `pending: ${jq.pending} · running: ${jq.running} · completed: ${jq.completed} · ` +
      `dead: ${jq.dead} · DLQ: ${jq.dlqCount} · cron: ${jq.schedulesCount}`;
    jqBox.append(summary);
    panel.append(jqBox);
  }

  if (opts.mcpTools && opts.mcpTools.length > 0) {
    const mcpBox = el('div', 'schema-sub mcp-tools-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = `MCP Agent Tools (${opts.mcpTools.length} active · firebird://schema, firebird://audit/head)`;
    mcpBox.append(title);
    const badgeWrap = el('div', 'schema-sub mcp-tool-badges');
    for (const t of opts.mcpTools) {
      const b = el('span', 'schema-badge mcp-tool-badge');
      b.textContent = t.name;
      b.title = t.description;
      badgeWrap.append(b);
    }
    mcpBox.append(badgeWrap);
    panel.append(mcpBox);
  }

  if (opts.onExportPrometheus || opts.prometheusText) {
    const promBox = el('div', 'schema-sub otel-prometheus-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'OpenTelemetry & Prometheus /metrics';
    promBox.append(title);
    if (opts.onExportPrometheus) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'prometheus-export-btn';
      btn.textContent = 'Export /metrics';
      btn.addEventListener('click', () => opts.onExportPrometheus?.());
      promBox.append(btn);
    }
    if (opts.prometheusText) {
      const pre = el('pre', 'schema-view-source prometheus-metrics-output');
      pre.textContent = opts.prometheusText;
      promBox.append(pre);
    }
    panel.append(promBox);
  }
}

export async function executeReplVerifyAuditChain(
  db: ReplDatabase,
  options: {
    tableName?: string;
    verifyKey?: CryptoKey | string | Uint8Array;
    signAlgorithm?: AuditSignAlgorithm;
  } = {},
): Promise<AuditChainVerificationResult> {
  return verifyAuditChain(createReplObjectQueryAdapter(db), options);
}

export function appendPresenceAndAuditSections(
  panel: HTMLElement,
  opts: {
    presenceRoom?: PresenceRoom | null;
    lastAuditReport?: AuditChainVerificationResult | null;
    onVerifyAudit?: () => void;
  },
): void {
  if (opts.presenceRoom) {
    const snap = opts.presenceRoom.getSnapshot();
    const box = el('div', 'schema-sub presence-awareness-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = `Collaborative Presence (${snap.onlineCount} online · room "${snap.roomId}")`;
    box.append(title);

    const badgeWrap = el('div', 'schema-sub presence-badges');
    const allPeers = [snap.self, ...snap.peers];
    for (const p of allPeers) {
      const badge = el('span', 'schema-badge presence-peer-badge');
      const stateObj = (p.state ?? {}) as Record<string, unknown>;
      const displayName =
        typeof stateObj.name === 'string' && stateObj.name.trim()
          ? `${stateObj.name} (${p.peerId})`
          : p.peerId;
      const cursorInfo = p.cursor?.table
        ? ` @ ${p.cursor.table}${p.cursor.rowKey != null ? `#${String(p.cursor.rowKey)}` : ''}${p.cursor.column ? `.${p.cursor.column}` : ''}`
        : '';
      const typingInfo = p.typing ? ' · typing…' : '';
      const selfTag = p.peerId === snap.self.peerId ? ' [you]' : '';
      badge.textContent = `${displayName}${selfTag}${cursorInfo}${typingInfo}`;
      badgeWrap.append(badge);
    }
    box.append(badgeWrap);
    panel.append(box);
  }

  if (opts.onVerifyAudit || opts.lastAuditReport) {
    const auditBox = el('div', 'schema-sub audit-chain-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Cryptographic Audit Chain (FB_AUDIT_LOG$)';
    auditBox.append(title);

    if (opts.onVerifyAudit) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'audit-verify-btn';
      btn.textContent = 'Verify Audit Chain';
      btn.addEventListener('click', () => opts.onVerifyAudit?.());
      auditBox.append(btn);
    }

    if (opts.lastAuditReport) {
      const r = opts.lastAuditReport;
      const statusEl = el('p', 'inspector-summary audit-chain-status');
      if (r.valid) {
        statusEl.textContent =
          `VALID · ${r.checkedCount} ${r.checkedCount === 1 ? 'record' : 'records'} · ` +
          `head: ${r.headHash ? r.headHash.slice(0, 12) + '…' : 'empty'} · ` +
          `merkle: ${r.merkleRoot ? r.merkleRoot.slice(0, 12) + '…' : 'empty'}`;
      } else {
        statusEl.textContent =
          `TAMPERED at SEQ #${r.tamperedAtSeq ?? '?'} · ${r.reason ?? 'hash mismatch'}`;
      }
      auditBox.append(statusEl);
    }
    panel.append(auditBox);
  }
}

export async function fetchReplSpatialIndexes(
  db: ReplDatabase,
): Promise<ReplSpatialIndexSummary[]> {
  try {
    const check = await db.query(
      `SELECT 1 FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [DEFAULT_SPATIAL_INDEX_TABLE],
      { rowMode: 'array' },
    );
    if (check.rows.length === 0) return [];
    const res = await db.query(
      `SELECT TRIM(INDEX_NAME), TRIM(TABLE_NAME), TRIM(COLUMN_NAME), TRIM(KEY_COLUMN), ITEM_COUNT ` +
        `FROM "${DEFAULT_SPATIAL_INDEX_TABLE}" ORDER BY INDEX_NAME`,
      [],
      { rowMode: 'array' },
    );
    return res.rows.map((r) => ({
      name: String(r[0] ?? '').trim(),
      table: String(r[1] ?? '').trim(),
      column: String(r[2] ?? '').trim(),
      keyColumn: String(r[3] ?? 'ID').trim(),
      itemCount: Number(r[4] ?? 0),
    }));
  } catch {
    return [];
  }
}

export async function fetchReplTimeSeriesPolicies(
  db: ReplDatabase,
): Promise<TimeSeriesPolicyInfo[]> {
  try {
    const ts = createTimeSeriesStore(createReplObjectQueryAdapter(db));
    return await ts.listPolicies();
  } catch {
    return [];
  }
}

export function appendSpatialAndTimeSeriesSections(
  panel: HTMLElement,
  opts: {
    spatialIndexes?: readonly ReplSpatialIndexSummary[];
    timeSeriesPolicies?: readonly TimeSeriesPolicyInfo[];
    temporalTables?: readonly TemporalTableInfo[];
    eventProjections?: readonly EventProjectionStatus[];
    jsonGinIndexes?: readonly JsonGinIndexInfo[];
    trigramIndexes?: readonly TrigramIndexInfo[];
    incrementalViews?: readonly IncrementalViewInfo[];
    graphs?: readonly PropertyGraphSummary[];
    rlsPolicies?: readonly RlsPolicyInfo[];
    crdtDocs?: readonly PersistedCrdtDocSummary[];
    icebergTables?: readonly PersistedIcebergTableSummary[];
    ltreeIndexes?: readonly LtreeIndexInfo[];
    branches?: readonly PersistedDatabaseBranch[];
    sketches?: readonly PersistedSketchSummary[];
    deltaTables?: readonly PersistedDeltaTableSummary[];
    partitions?: readonly PersistedPartitionInfo[];
  },
): void {
  if (opts.spatialIndexes && opts.spatialIndexes.length > 0) {
    const spBox = el('div', 'schema-sub spatial-indexes-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Spatial R-Tree Indexes (FB_SPATIAL_INDEX$)';
    spBox.append(title);
    const spList = el('ul', 'schema-list spatial-index-list');
    for (const s of opts.spatialIndexes) {
      const li = el('li', 'schema-meta-item spatial-index-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${s.name} → ${s.table}.${s.column}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `${s.itemCount} ${s.itemCount === 1 ? 'geometry' : 'geometries'} · key:${s.keyColumn}`;
      li.append(nameSpan, badge);
      spList.append(li);
    }
    spBox.append(spList);
    panel.append(spBox);
  }

  if (opts.timeSeriesPolicies && opts.timeSeriesPolicies.length > 0) {
    const tsBox = el('div', 'schema-sub timeseries-policies-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Time-Series Policies (FB_TS_POLICIES$)';
    tsBox.append(title);
    const tsList = el('ul', 'schema-list timeseries-policy-list');
    for (const p of opts.timeSeriesPolicies) {
      const li = el('li', 'schema-meta-item timeseries-policy-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${p.name} (${p.table} → ${p.rollupTable})`;
      const badge = el('span', 'schema-badge');
      const ret = p.retentionMs !== null ? ` · retain:${p.retentionMs}ms` : '';
      badge.textContent = `bucket:${p.bucketMs}ms · col:${p.valueColumn}${ret}`;
      li.append(nameSpan, badge);
      tsList.append(li);
    }
    tsBox.append(tsList);
    panel.append(tsBox);
  }

  if (opts.temporalTables && opts.temporalTables.length > 0) {
    const tmpBox = el('div', 'schema-sub temporal-tables-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'System-Versioned Temporal Tables (FB_TEMPORAL_META$)';
    tmpBox.append(title);
    const tmpList = el('ul', 'schema-list temporal-table-list');
    for (const t of opts.temporalTables) {
      const li = el('li', 'schema-meta-item temporal-table-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${t.tableName} → ${t.historyTable}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `${t.versionCount} ${t.versionCount === 1 ? 'version' : 'versions'} · pk:${t.primaryKey}`;
      li.append(nameSpan, badge);
      tmpList.append(li);
    }
    tmpBox.append(tmpList);
    panel.append(tmpBox);
  }

  if (opts.eventProjections && opts.eventProjections.length > 0) {
    const evBox = el('div', 'schema-sub event-projections-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'CQRS Event Projections (FB_EVENT_PROJECTIONS$)';
    evBox.append(title);
    const evList = el('ul', 'schema-list event-projection-list');
    for (const pr of opts.eventProjections) {
      const li = el('li', 'schema-meta-item event-projection-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = pr.name;
      const badge = el('span', 'schema-badge');
      badge.textContent = `seq:${pr.lastGlobalSeq} · processed:${pr.processedCount} · lag:${pr.lagEvents}`;
      li.append(nameSpan, badge);
      evList.append(li);
    }
    evBox.append(evList);
    panel.append(evBox);
  }

  if (opts.jsonGinIndexes && opts.jsonGinIndexes.length > 0) {
    const ginBox = el('div', 'schema-sub json-gin-indexes-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'JSONB GIN Indexes (FB_JSON_GIN$)';
    ginBox.append(title);
    const ginList = el('ul', 'schema-list json-gin-index-list');
    for (const g of opts.jsonGinIndexes) {
      const li = el('li', 'schema-meta-item json-gin-index-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${g.indexName} → ${g.tableName}.${g.columnName}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `docs:${g.docCount} · tokens:${g.tokenCount}`;
      li.append(nameSpan, badge);
      ginList.append(li);
    }
    ginBox.append(ginList);
    panel.append(ginBox);
  }

  if (opts.trigramIndexes && opts.trigramIndexes.length > 0) {
    const trgmBox = el('div', 'schema-sub trigram-indexes-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Fuzzy Trigram Indexes (FB_TRGM_INDEX$)';
    trgmBox.append(title);
    const trgmList = el('ul', 'schema-list trigram-index-list');
    for (const tr of opts.trigramIndexes) {
      const li = el('li', 'schema-meta-item trigram-index-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${tr.indexName} → ${tr.tableName}.${tr.columnName}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `docs:${tr.docCount} · trigrams:${tr.trigramCount}`;
      li.append(nameSpan, badge);
      trgmList.append(li);
    }
    trgmBox.append(trgmList);
    panel.append(trgmBox);
  }

  if (opts.incrementalViews && opts.incrementalViews.length > 0) {
    const ivmBox = el('div', 'schema-sub ivm-views-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Incremental Views — Z-Set IVM (FB_IVM_VIEWS$)';
    ivmBox.append(title);
    const ivmList = el('ul', 'schema-list ivm-view-list');
    for (const v of opts.incrementalViews) {
      const li = el('li', 'schema-meta-item ivm-view-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${v.name} (${v.sourceTable}${v.joinTable ? ` ⋈ ${v.joinTable}` : ''} → ${v.viewTable})`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `${v.operators} · rows:${v.rowCount} · deltas:${v.deltaAppliedCount}`;
      li.append(nameSpan, badge);
      ivmList.append(li);
    }
    ivmBox.append(ivmList);
    panel.append(ivmBox);
  }

  if (opts.graphs && opts.graphs.length > 0) {
    const gBox = el('div', 'schema-sub age-graphs-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Property Graphs — AGE (FB_AGE_GRAPHS$)';
    gBox.append(title);
    const gList = el('ul', 'schema-list age-graph-list');
    for (const g of opts.graphs) {
      const li = el('li', 'schema-meta-item age-graph-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = g.graphName;
      const badge = el('span', 'schema-badge');
      badge.textContent = `nodes:${g.nodeCount} · edges:${g.edgeCount}`;
      li.append(nameSpan, badge);
      gList.append(li);
    }
    gBox.append(gList);
    panel.append(gBox);
  }

  if (opts.rlsPolicies && opts.rlsPolicies.length > 0) {
    const rlsBox = el('div', 'schema-sub rls-policies-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Row-Level Security Policies (FB_RLS_POLICIES$)';
    rlsBox.append(title);
    const rlsList = el('ul', 'schema-list rls-policy-list');
    for (const p of opts.rlsPolicies) {
      const li = el('li', 'schema-meta-item rls-policy-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${p.name} on ${p.table}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `${p.command}${p.roles.length > 0 ? ` · roles:${p.roles.join(',')}` : ''}`;
      li.append(nameSpan, badge);
      rlsList.append(li);
    }
    rlsBox.append(rlsList);
    panel.append(rlsBox);
  }

  if (opts.crdtDocs && opts.crdtDocs.length > 0) {
    const cdBox = el('div', 'schema-sub crdt-docs-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Collaborative CRDT Documents (FB_CRDT_DOCS$)';
    cdBox.append(title);
    const cdList = el('ul', 'schema-list crdt-doc-list');
    for (const d of opts.crdtDocs) {
      const li = el('li', 'schema-meta-item crdt-doc-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = d.docId;
      const badge = el('span', 'schema-badge');
      badge.textContent = `ops:${d.opCount} · len:${d.textLength}`;
      li.append(nameSpan, badge);
      cdList.append(li);
    }
    cdBox.append(cdList);
    panel.append(cdBox);
  }

  if (opts.icebergTables && opts.icebergTables.length > 0) {
    const icBox = el('div', 'schema-sub iceberg-tables-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Apache Iceberg v2 Tables (FB_ICEBERG_TABLES$)';
    icBox.append(title);
    const icList = el('ul', 'schema-list iceberg-table-list');
    for (const t of opts.icebergTables) {
      const li = el('li', 'schema-meta-item iceberg-table-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${t.tableName} (${t.location})`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `snaps:${t.snapshotCount} · rows:${t.totalRecords} · schema:${t.schemaId}`;
      li.append(nameSpan, badge);
      icList.append(li);
    }
    icBox.append(icList);
    panel.append(icBox);
  }

  if (opts.ltreeIndexes && opts.ltreeIndexes.length > 0) {
    const ltBox = el('div', 'schema-sub ltree-indexes-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Hierarchical ltree Indexes (FB_LTREE_INDEX$)';
    ltBox.append(title);
    const ltList = el('ul', 'schema-list ltree-index-list');
    for (const l of opts.ltreeIndexes) {
      const li = el('li', 'schema-meta-item ltree-index-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${l.indexName} → ${l.tableName}.${l.columnName}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `nodes:${l.nodeCount} · depth:${l.maxDepth}`;
      li.append(nameSpan, badge);
      ltList.append(li);
    }
    ltBox.append(ltList);
    panel.append(ltBox);
  }

  if (opts.branches && opts.branches.length > 0) {
    const brBox = el('div', 'schema-sub cow-branches-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Copy-on-Write Database Branches (FB_BRANCHES$)';
    brBox.append(title);
    const brList = el('ul', 'schema-list cow-branch-list');
    for (const b of opts.branches) {
      const li = el('li', 'schema-meta-item cow-branch-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${b.isActive ? '* ' : ''}${b.name}${b.parentBranch ? ` ← ${b.parentBranch}` : ''}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `head:${b.headCommitId} · dirty:${b.dirtyPages} · shared:${b.sharedPages}`;
      li.append(nameSpan, badge);
      brList.append(li);
    }
    brBox.append(brList);
    panel.append(brBox);
  }

  if (opts.sketches && opts.sketches.length > 0) {
    const skBox = el('div', 'schema-sub olap-sketches-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Probabilistic OLAP Sketches (FB_SKETCHES$)';
    skBox.append(title);
    const skList = el('ul', 'schema-list olap-sketch-list');
    for (const s of opts.sketches) {
      const li = el('li', 'schema-meta-item olap-sketch-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${s.name} [${s.kind.toUpperCase()}]`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `${s.estimateSummary} · updates:${s.totalUpdates}`;
      li.append(nameSpan, badge);
      skList.append(li);
    }
    skBox.append(skList);
    panel.append(skBox);
  }

  if (opts.deltaTables && opts.deltaTables.length > 0) {
    const dlBox = el('div', 'schema-sub delta-tables-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Delta Lake Tables (FB_DELTA_TABLES$)';
    dlBox.append(title);
    const dlList = el('ul', 'schema-list delta-table-list');
    for (const d of opts.deltaTables) {
      const li = el('li', 'schema-meta-item delta-table-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${d.tableName} (${d.location})`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `v${d.currentVersion} · files:${d.activeFiles} · rows:${d.totalRecords}`;
      li.append(nameSpan, badge);
      dlList.append(li);
    }
    dlBox.append(dlList);
    panel.append(dlBox);
  }

  if (opts.partitions && opts.partitions.length > 0) {
    const ptBox = el('div', 'schema-sub partitions-panel');
    const title = el('div', 'schema-group-title');
    title.textContent = 'Declarative Table Partitions (FB_PARTITIONS$)';
    ptBox.append(title);
    const ptList = el('ul', 'schema-list partition-list');
    for (const p of opts.partitions) {
      const li = el('li', 'schema-meta-item partition-item');
      const nameSpan = el('span', 'col-name');
      nameSpan.textContent = `${p.parentTable} → ${p.childTable}`;
      const badge = el('span', 'schema-badge');
      badge.textContent = `${p.strategy.toUpperCase()}(${p.partitionColumn}) ${p.boundSummary}${p.attached ? '' : ' · DETACHED'}`;
      li.append(nameSpan, badge);
      ptList.append(li);
    }
    ptBox.append(ptList);
    panel.append(ptBox);
  }
}

export async function fetchReplDeltaTables(db: ReplDatabase): Promise<PersistedDeltaTableSummary[]> {
  try {
    return await fetchPersistedDeltaTables(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplPartitions(db: ReplDatabase): Promise<PersistedPartitionInfo[]> {
  try {
    return await fetchPersistedPartitions(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplBranches(db: ReplDatabase): Promise<PersistedDatabaseBranch[]> {
  try {
    return await fetchPersistedBranches(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplSketches(db: ReplDatabase): Promise<PersistedSketchSummary[]> {
  try {
    return await fetchPersistedSketches(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplJsonGinIndexes(db: ReplDatabase): Promise<JsonGinIndexInfo[]> {
  try {
    return await fetchPersistedJsonGinIndexes(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplTrigramIndexes(db: ReplDatabase): Promise<TrigramIndexInfo[]> {
  try {
    return await fetchPersistedTrigramIndexes(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplIncrementalViews(
  db: ReplDatabase,
): Promise<IncrementalViewInfo[]> {
  try {
    return await fetchPersistedIncrementalViews(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplGraphs(db: ReplDatabase): Promise<PropertyGraphSummary[]> {
  try {
    return await fetchPersistedGraphs(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplRlsPolicies(db: ReplDatabase): Promise<RlsPolicyInfo[]> {
  try {
    return await fetchPersistedRlsPolicies(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplCrdtDocs(db: ReplDatabase): Promise<PersistedCrdtDocSummary[]> {
  try {
    return await fetchPersistedCrdtDocs(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplIcebergTables(
  db: ReplDatabase,
): Promise<PersistedIcebergTableSummary[]> {
  try {
    return await fetchPersistedIcebergTables(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplLtreeIndexes(db: ReplDatabase): Promise<LtreeIndexInfo[]> {
  try {
    return await fetchPersistedLtreeIndexes(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplTemporalTables(db: ReplDatabase): Promise<TemporalTableInfo[]> {
  try {
    return await listTemporalTables(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function fetchReplEventProjections(
  db: ReplDatabase,
): Promise<EventProjectionStatus[]> {
  try {
    return await fetchPersistedEventProjections(createReplObjectQueryAdapter(db));
  } catch {
    return [];
  }
}

export async function executeReplOutboxInspect(
  optStore: OptimisticMutationStore | null,
  activateOutboxTab: () => void,
  show: (entry: ReplEntry) => void,
): Promise<ReplEntry | undefined> {
  if (!optStore) {
    activateOutboxTab();
    return undefined;
  }
  const started = performance.now();
  await optStore.hydrate();
  const snap = optStore.getSnapshot();
  activateOutboxTab();
  const entry: ReplEntry = {
    sql: 'INSPECT OUTBOX',
    line: 1,
    ms: performance.now() - started,
    outbox: snap,
  };
  show(entry);
  return entry;
}

export async function executeReplUndoRedo(
  mgr: UndoRedoManager | null,
  dir: 'undo' | 'redo',
  show: (entry: ReplEntry) => void,
  onAfterChange: () => Promise<void>,
): Promise<UndoRedoEntry | null> {
  if (!mgr) return null;
  const started = performance.now();
  const res = dir === 'undo' ? await mgr.undo() : await mgr.redo();
  if (res) {
    show({
      sql: `${dir.toUpperCase()} (${res.label})`,
      line: 1,
      ms: performance.now() - started,
      affectedRows: res.operations.length,
    });
    await onAfterChange();
  }
  return res;
}

export async function runReplBusyDiagnostic(ctx: {
  isBusy: () => boolean;
  setBusy: (b: boolean) => void;
  sqlLabel: string;
  eventName: string;
  guardError?: Error | null;
  execute: (entry: ReplEntry) => Promise<void>;
  show: (entry: ReplEntry) => void;
  dispatch: (ev: CustomEvent) => void;
}): Promise<ReplEntry | undefined> {
  if (ctx.isBusy()) return undefined;
  if (ctx.guardError) {
    const errEntry: ReplEntry = {
      sql: ctx.sqlLabel,
      line: 1,
      ms: 0,
      error: ctx.guardError,
    };
    ctx.show(errEntry);
    return errEntry;
  }

  ctx.setBusy(true);
  const started = performance.now();
  const entry: ReplEntry = { sql: ctx.sqlLabel, line: 1, ms: 0 };
  try {
    await ctx.execute(entry);
  } catch (err) {
    entry.error = asError(err);
  } finally {
    entry.ms = performance.now() - started;
    ctx.setBusy(false);
  }
  ctx.show(entry);
  ctx.dispatch(
    new CustomEvent(ctx.eventName, {
      detail: entry,
      bubbles: true,
      composed: true,
    }),
  );
  return entry;
}
