import crypto from 'node:crypto';
import { canonicalJson } from '../storage/files.js';

export const REPORT_VERSION = '1';
export const MAX_RENDERED_CHARS = 512 * 1024;
const STAGE_ORDER = ['backup', 'development', 'rollback'] as const;

const STAGE_LABELS: Record<string, string> = {
  backup: 'Backup',
  development: 'Development',
  rollback: 'Rollback',
};

const RUN_STATUS_LABELS: Record<string, string> = {
  RUNNING: 'Sedang berjalan',
  QUEUED: 'Dalam antrean',
  COMPLETED: 'Selesai',
  FAILED: 'Gagal',
  CANCELLED: 'Dibatalkan',
  OUTCOME_UNKNOWN: 'Hasil tidak diketahui',
  CANCEL_REQUESTED: 'Permintaan pembatalan diterima',
};

const STAGE_STATUS_LABELS: Record<string, string> = {
  RUNNING: 'Berjalan',
  PENDING: 'Menunggu',
  COMMITTED: 'Commit',
  ROLLED_BACK: 'Rollback',
  FAILED: 'Gagal',
  CANCELLED: 'Dibatalkan',
  INCOMPLETE: 'Tidak lengkap',
  OUTCOME_UNKNOWN: 'Hasil tidak diketahui',
};

const CHANGE_LABELS: Record<string, string> = {
  ADDED: 'Ditambahkan',
  REMOVED: 'Dihapus',
  MODIFIED: 'Diubah',
  UNCHANGED: 'Tidak berubah',
  ROW_ADDED: 'Baris bertambah',
  ROW_REMOVED: 'Baris hilang',
  ROW_MODIFIED: 'Baris berubah',
  INCOMPLETE: 'Tidak lengkap',
  OBSERVED_DURING_RUN: 'Teramati selama run (atribusi tidak pasti)',
  ATTRIBUTION_UNCERTAIN: 'Atribusi tidak pasti',
};

const LIMITATION_TEXT: Record<string, string> = {
  no_value_capture:
    'Nilai data tidak pernah disimpan; laporan hanya memuat fingerprint HMAC-SHA256 sehingga perubahan dapat dibandingkan tanpa membuka isi data.',
  fingerprint_secret_ephemeral:
    'Fingerprint dihitung dengan secret per-run yang tidak pernah dipersistenkan, sehingga fingerprint tidak dapat dipakai untuk merekonstruksi nilai asli.',
  attribution_uncertain:
    'Bila satu tahap tidak selesai atau di-rollback, perubahan metadata/baris pada tahap tersebut ditandai sebagai observasi, bukan bukti perubahan permanen.',
  row_capture_incomplete:
    'Capture baris bersifat opsional; bila tidak ada query capture yang disetujui, diff baris ditandai INCOMPLETE dan hanya diff metadata yang tersedia.',
  manual_review_required:
    'Laporan ini adalah bukti teknis otomatis; validasi bisnis akhir tetap menjadi tanggung jawab operator dan reviewer SOP.',
};

export class EvidenceReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvidenceReportError';
  }
}

function asDict(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown, limit = 200): string | null {
  if (typeof value === 'string' && value.length > 0) {
    return value.slice(0, limit);
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return String(value);
  }
  return null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function safeIdentifier(value: unknown, limit = 300): string | null {
  const t = text(value, limit);
  if (t === null) return null;
  if (!/^[a-zA-Z0-9._:$ -]+$/.test(t)) return null;
  return t;
}

function tally(statuses: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const status of statuses) {
    counts[status] = (counts[status] || 0) + 1;
  }
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(counts).sort()) {
    sorted[key] = counts[key];
  }
  return sorted;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildStage(stageName: string, stageDoc: Record<string, unknown>): Record<string, unknown> {
  const assertions: Array<Record<string, unknown>> = [];
  for (const entry of asList(stageDoc.assertions)) {
    const rec = asDict(entry);
    const statementId = safeIdentifier(rec.statement_id);
    const status = text(rec.status, 20);
    if (!statementId || (status !== 'PASSED' && status !== 'FAILED')) continue;
    assertions.push({
      statement_id: statementId,
      status,
      recorded_at: text(rec.recorded_at, 40),
    });
  }

  const captureQueries: Array<Record<string, unknown>> = [];
  for (const entry of asList(stageDoc.capture_queries)) {
    const spec = asDict(entry);
    const captureId = safeIdentifier(spec.capture_id);
    const schemaName = safeIdentifier(spec.schema_name, 63);
    const tableName = safeIdentifier(spec.table_name, 63);
    if (!captureId || !schemaName || !tableName) continue;
    const columns = asList(spec.key_columns)
      .map((item) => safeIdentifier(item, 63))
      .filter((item): item is string => item !== null);
    captureQueries.push({
      capture_id: captureId,
      schema: schemaName,
      table: tableName,
      key_columns: columns,
      sql_sha256: text(spec.sql_sha256, 64),
      parameter_count: count(spec.parameter_count),
    });
  }

  const metadataChanges = asList(stageDoc.metadata_changes).map((entry) => {
    const change = asDict(entry);
    const status = text(change.status, 40) || 'UNKNOWN';
    return {
      object_type: safeIdentifier(change.object_type, 40) || 'unknown',
      object: safeIdentifier(change.object, 300),
      status,
      label: CHANGE_LABELS[status] || status.slice(0, 40),
      changed_fields: asList(change.changed_fields)
        .map((item) => safeIdentifier(item, 64))
        .filter((item): item is string => item !== null),
    };
  });

  const rowChanges = asList(stageDoc.row_changes).map((entry) => {
    const change = asDict(entry);
    const status = text(change.status, 40) || 'UNKNOWN';
    return {
      capture_id: safeIdentifier(change.capture_id),
      key_fingerprint: text(change.key_fingerprint, 64),
      status,
      label: CHANGE_LABELS[status] || status.slice(0, 40),
      changed_columns: asList(change.changed_columns)
        .map((item) => safeIdentifier(item, 64))
        .filter((item): item is string => item !== null),
    };
  });

  const trusted = Boolean(stageDoc.after) && stageDoc.status === 'COMMITTED';
  const stageStatus = text(stageDoc.status, 40);
  return {
    stage: stageName,
    label: STAGE_LABELS[stageName] || stageName.slice(0, 40),
    step_id: safeIdentifier(stageDoc.step_id),
    status: stageStatus,
    status_label: STAGE_STATUS_LABELS[stageStatus || ''] || 'Tidak diketahui',
    source_sha256: text(stageDoc.source_sha256, 64),
    statement_hashes: asList(stageDoc.statement_hashes)
      .map((v) => text(v, 64))
      .filter((v): v is string => v !== null),
    assertion_statement_ids: asList(stageDoc.assertion_statement_ids)
      .map((v) => safeIdentifier(v))
      .filter((v): v is string => v !== null),
    assertions,
    capture_queries: captureQueries,
    before: { captured_at: text(asDict(stageDoc.before).captured_at, 40) },
    after: { captured_at: text(asDict(stageDoc.after).captured_at, 40) },
    metadata_changes: metadataChanges,
    row_changes: rowChanges,
    row_capture_status: text(stageDoc.row_capture_status, 40),
    diff_status: text(stageDoc.diff_status, 40),
    attribution: text(stageDoc.attribution, 40),
    committed_at: text(stageDoc.committed_at, 40),
    changes_are_conclusive: trusted,
  };
}

export function buildReport(
  evidence: Record<string, unknown>,
  options?: {
    snapshot?: Record<string, unknown> | null;
    publication?: Record<string, unknown> | null;
    generatedAt?: string;
  },
): Record<string, unknown> {
  const runId = text(evidence.run_id, 36);
  if (!runId) {
    throw new EvidenceReportError('Evidence tidak memuat run identifier yang valid.');
  }

  const stagesDoc = asDict(evidence.stages);
  const orderedStages: string[] = [];
  for (const s of STAGE_ORDER) {
    if (s in stagesDoc) orderedStages.push(s);
  }
  for (const s of Object.keys(stagesDoc).sort()) {
    if (!STAGE_ORDER.includes(s as (typeof STAGE_ORDER)[number])) orderedStages.push(s);
  }
  const stages = orderedStages.map((name) => buildStage(name, asDict(stagesDoc[name])));

  const sourceDoc = asDict(evidence.source);
  const snapshotDoc = asDict(options?.snapshot);
  const source = {
    page_id: text(sourceDoc.page_id, 32),
    page_version: text(sourceDoc.page_version, 20),
    page_sha256: text(sourceDoc.page_sha256, 64),
    page_title: text(snapshotDoc.page_title, 500) || text(sourceDoc.page_title, 500),
    selected_attachment_id: text(sourceDoc.selected_attachment_id, 32),
    selected_attachment_version: text(sourceDoc.selected_attachment_version, 20),
    attachment_sha256: text(sourceDoc.attachment_sha256, 64),
    rule_set_version: text(sourceDoc.rule_set_version, 40),
    statement_count: asList(snapshotDoc.statements).length,
  };

  const schemaScope = asList(evidence.schema_scope)
    .map((item) => safeIdentifier(item, 63))
    .filter((item): item is string => item !== null);

  const assertionStatuses = stages.flatMap((s) => (s.assertions as Array<Record<string, unknown>>).map((a) => String(a.status)));
  const metadataStatuses = stages.flatMap((s) => (s.metadata_changes as Array<Record<string, unknown>>).map((c) => String(c.status)));
  const rowStatuses = stages.flatMap((s) => (s.row_changes as Array<Record<string, unknown>>).map((c) => String(c.status)));

  const limitations: Array<{ code: string; detail: string }> = [
    { code: 'no_value_capture', detail: LIMITATION_TEXT.no_value_capture },
    { code: 'fingerprint_secret_ephemeral', detail: LIMITATION_TEXT.fingerprint_secret_ephemeral },
    { code: 'manual_review_required', detail: LIMITATION_TEXT.manual_review_required },
  ];
  if (stages.some((s) => s.row_capture_status !== 'COMPLETE') || !stages.some((s) => (s.capture_queries as unknown[]).length > 0)) {
    limitations.push({ code: 'row_capture_incomplete', detail: LIMITATION_TEXT.row_capture_incomplete });
  }
  if (stages.some((s) => !s.changes_are_conclusive)) {
    limitations.push({ code: 'attribution_uncertain', detail: LIMITATION_TEXT.attribution_uncertain });
  }

  const publicationDoc = options?.publication ? asDict(options.publication) : asDict(evidence.publication);
  const publicationView = {
    status: text(publicationDoc.status, 40) || 'NOT_CONFIGURED',
    destination_page_id: text(publicationDoc.destination_page_id, 32),
    destination_page_title: text(publicationDoc.destination_page_title, 500),
    page_version: text(publicationDoc.page_version, 20),
    report_sha256: text(publicationDoc.report_sha256, 64),
    block_sha256: text(publicationDoc.block_sha256, 64),
    published_at: text(publicationDoc.published_at, 40),
    attachments: asList(publicationDoc.attachments).map((item) => {
      const rec = asDict(item);
      return {
        filename: safeIdentifier(rec.filename, 200),
        sha256: text(rec.sha256, 64),
        size_bytes: count(rec.size_bytes),
      };
    }),
    error: text(publicationDoc.error, 500),
  };

  const recoveryDoc = asDict(evidence.recovery);
  const recovery = {
    transaction_policy: text(recoveryDoc.transaction_policy, 40) || 'per_stage',
    recovery_strategy: text(recoveryDoc.recovery_strategy, 80) || 'ROLLBACK_UNCOMMITTED_STAGE_STOP_RUN',
    recovery_acknowledged: Boolean(recoveryDoc.recovery_acknowledged),
  };

  const runStatus = text(evidence.status, 40);
  return {
    report_version: REPORT_VERSION,
    run_id: runId,
    plan_id: text(evidence.plan_id, 36),
    snapshot_id: text(evidence.snapshot_id, 36),
    snapshot_sha256: text(evidence.snapshot_sha256, 64),
    generated_at: options?.generatedAt || new Date().toISOString(),
    marker: `soprunner-run-report:${runId}`,
    run: {
      status: runStatus,
      status_label: RUN_STATUS_LABELS[runStatus || ''] || 'Tidak diketahui',
      started_at: text(evidence.created_at, 40),
      finished_at: text(evidence.finished_at, 40),
    },
    source,
    target: {
      profile_id: safeIdentifier(evidence.profile_id, 32),
      schema_scope: schemaScope,
    },
    recovery,
    summary: {
      stage_count: stages.length,
      stage_statuses: tally(stages.map((s) => text(s.status, 40) || 'UNKNOWN')),
      assertions_total: assertionStatuses.length,
      assertions_passed: assertionStatuses.filter((s) => s === 'PASSED').length,
      assertions_failed: assertionStatuses.filter((s) => s === 'FAILED').length,
      metadata_change_counts: tally(metadataStatuses),
      row_change_counts: tally(rowStatuses),
      row_capture_statuses: tally(stages.map((s) => text(s.row_capture_status, 40) || 'UNKNOWN')),
    },
    stages,
    limitations,
    publication: publicationView,
  };
}

export function reportSha256(report: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(canonicalJson(report), 'utf-8').digest('hex');
}

function renderTally(counts: Record<string, unknown>): string {
  const keys = Object.keys(counts).sort();
  if (!keys.length) return 'tidak ada';
  return keys.map((k) => `${CHANGE_LABELS[k] || k.slice(0, 40)}: ${count(counts[k])}`).join('; ');
}

function renderChangesTable(changes: unknown[], fields: string[], headers: string[]): string {
  if (!changes.length) return '<p>-</p>';
  const parts: string[] = ['<table><tbody><tr>'];
  for (const h of headers) parts.push(`<th>${escapeXml(h)}</th>`);
  parts.push('</tr>');
  for (const change of changes) {
    const entry = asDict(change);
    parts.push('<tr>');
    for (const field of fields) {
      const val = entry[field];
      const rendered = Array.isArray(val) ? val.map(String).join(', ') : val !== undefined && val !== null ? String(val) : '-';
      parts.push(`<td>${escapeXml(rendered || '-')}</td>`);
    }
    parts.push('</tr>');
  }
  parts.push('</tbody></table>');
  return parts.join('');
}

export function renderStorageBody(report: Record<string, unknown>): string {
  const lines: string[] = [];
  const marker = safeIdentifier(report.marker, 100) || 'soprunner-run-report';
  lines.push(
    `<p><em>Laporan otomatis SOP QA Runner (versi ${escapeXml(String(report.report_version || '1'))}). Marker idempotensi: <code>${escapeXml(marker)}</code></em></p>`,
  );

  const run = asDict(report.run);
  lines.push('<h2>Ringkasan Run</h2><table><tbody>');
  for (const [label, value] of [
    ['Run ID', report.run_id],
    ['Plan ID', report.plan_id],
    ['Status run', run.status_label],
    ['Mulai', run.started_at],
    ['Selesai', run.finished_at],
    ['Snapshot SOP', report.snapshot_id],
    ['Snapshot SHA-256', report.snapshot_sha256],
  ] as Array<[string, unknown]>) {
    lines.push(`<tr><th>${escapeXml(label)}</th><td>${value ? escapeXml(String(value)) : '-'}</td></tr>`);
  }
  lines.push('</tbody></table>');

  const source = asDict(report.source);
  lines.push('<h2>Sumber SOP</h2><table><tbody>');
  for (const [label, value] of [
    ['Judul halaman', source.page_title],
    ['Page ID', source.page_id],
    ['Versi halaman', source.page_version],
    ['SHA-256 halaman', source.page_sha256],
    ['Attachment', source.selected_attachment_id],
    ['Versi attachment', source.selected_attachment_version],
    ['SHA-256 attachment', source.attachment_sha256],
    ['Versi rule set', source.rule_set_version],
  ] as Array<[string, unknown]>) {
    lines.push(`<tr><th>${escapeXml(label)}</th><td>${value ? escapeXml(String(value)) : '-'}</td></tr>`);
  }
  lines.push('</tbody></table>');

  const target = asDict(report.target);
  const scope = asList(target.schema_scope).map(String).join(', ');
  lines.push('<h2>Target Eksekusi</h2><table><tbody>');
  lines.push(`<tr><th>Profil database</th><td>${target.profile_id ? escapeXml(String(target.profile_id)) : '-'}</td></tr>`);
  lines.push(`<tr><th>Schema scope</th><td>${scope ? escapeXml(scope) : '-'}</td></tr>`);
  lines.push('</tbody></table>');

  const recovery = asDict(report.recovery);
  lines.push('<h2>Kebijakan Recovery</h2><table><tbody>');
  lines.push(`<tr><th>Kebijakan transaksi</th><td>${escapeXml(String(recovery.transaction_policy || 'per_stage'))}</td></tr>`);
  lines.push(`<tr><th>Strategi recovery</th><td>${escapeXml(String(recovery.recovery_strategy || 'ROLLBACK_UNCOMMITTED_STAGE_STOP_RUN'))}</td></tr>`);
  lines.push(`<tr><th>Konfirmasi operator</th><td>${recovery.recovery_acknowledged ? 'Ya' : 'Tidak'}</td></tr>`);
  lines.push('</tbody></table>');

  const summary = asDict(report.summary);
  lines.push('<h2>Rangkuman Bukti</h2><table><tbody>');
  lines.push(`<tr><th>Tahap</th><td>${escapeXml(String(summary.stage_count ?? 0))}</td></tr>`);
  lines.push(`<tr><th>Assertion</th><td>${escapeXml(String(summary.assertions_passed ?? 0))} lulus, ${escapeXml(String(summary.assertions_failed ?? 0))} gagal</td></tr>`);
  lines.push(`<tr><th>Perubahan metadata</th><td>${escapeXml(renderTally(asDict(summary.metadata_change_counts)))}</td></tr>`);
  lines.push(`<tr><th>Perubahan baris</th><td>${escapeXml(renderTally(asDict(summary.row_change_counts)))}</td></tr>`);
  lines.push('</tbody></table>');

  lines.push('<h2>Detail per Tahap</h2>');
  for (const stage of asList(report.stages)) {
    const stageDoc = asDict(stage);
    lines.push(`<h3>${escapeXml(String(stageDoc.label || '-'))} &mdash; ${escapeXml(String(stageDoc.status_label || '-'))}</h3>`);
    lines.push('<table><tbody>');
    lines.push(`<tr><th>Step ID</th><td>${escapeXml(String(stageDoc.step_id || '-'))}</td></tr>`);
    lines.push(`<tr><th>Diff status</th><td>${escapeXml(String(stageDoc.diff_status || '-'))}</td></tr>`);
    lines.push(`<tr><th>Row capture</th><td>${escapeXml(String(stageDoc.row_capture_status || '-'))}</td></tr>`);
    lines.push(`<tr><th>Atribusi</th><td>${escapeXml(String(stageDoc.attribution || '-'))}</td></tr>`);
    lines.push('</tbody></table>');

    const assertions = asList(stageDoc.assertions);
    if (assertions.length) {
      lines.push('<p><strong>Assertion</strong></p><ul>');
      for (const a of assertions) {
        const entry = asDict(a);
        lines.push(`<li><code>${escapeXml(String(entry.statement_id))}</code>: ${escapeXml(String(entry.status))}</li>`);
      }
      lines.push('</ul>');
    }

    const captureQueries = asList(stageDoc.capture_queries);
    if (captureQueries.length) {
      lines.push('<p><strong>Query capture</strong></p><ul>');
      for (const q of captureQueries) {
        const spec = asDict(q);
        const keys = asList(spec.key_columns).map(String).join(', ');
        lines.push(`<li><code>${escapeXml(String(spec.schema))}.${escapeXml(String(spec.table))}</code> (kunci: ${escapeXml(keys) || '-'})</li>`);
      }
      lines.push('</ul>');
    }

    lines.push('<p><strong>Perubahan metadata</strong></p>');
    lines.push(renderChangesTable(asList(stageDoc.metadata_changes), ['object_type', 'object', 'status', 'changed_fields'], ['Jenis', 'Objek', 'Status', 'Field berubah']));
    lines.push('<p><strong>Perubahan baris</strong></p>');
    lines.push(renderChangesTable(asList(stageDoc.row_changes), ['capture_id', 'key_fingerprint', 'status', 'changed_columns'], ['Capture', 'Key fingerprint', 'Status', 'Kolom berubah']));
  }

  lines.push('<h2>Keterbatasan Bukti</h2><ul>');
  for (const item of asList(report.limitations)) {
    lines.push(`<li>${escapeXml(String(asDict(item).detail || '-'))}</li>`);
  }
  lines.push('</ul>');

  const publication = asDict(report.publication);
  lines.push('<h2>Publikasi Confluence</h2><table><tbody>');
  for (const [label, value] of [
    ['Status', publication.status],
    ['Halaman tujuan', publication.destination_page_id],
    ['Judul halaman tujuan', publication.destination_page_title],
    ['Versi halaman tujuan', publication.page_version],
    ['SHA-256 laporan', publication.report_sha256],
    ['SHA-256 blok marker', publication.block_sha256],
    ['Waktu publikasi', publication.published_at],
    ['Catatan error', publication.error],
  ] as Array<[string, unknown]>) {
    lines.push(`<tr><th>${escapeXml(label)}</th><td>${value ? escapeXml(String(value)) : '-'}</td></tr>`);
  }
  lines.push('</tbody></table>');

  const attachments = asList(publication.attachments);
  if (attachments.length) {
    lines.push('<p><strong>Lampiran bukti</strong></p><ul>');
    for (const item of attachments) {
      const entry = asDict(item);
      lines.push(
        `<li><code>${escapeXml(String(entry.filename || '-'))}</code> (${escapeXml(String(entry.size_bytes || 0))} byte, SHA-256: <code>${escapeXml(String(entry.sha256 || '-'))}</code>)</li>`,
      );
    }
    lines.push('</ul>');
  }

  const body = lines.join('');
  if (body.length > MAX_RENDERED_CHARS) {
    throw new EvidenceReportError('Laporan melebihi batas ukuran yang aman untuk publikasi.');
  }
  return body;
}

export function renderMarkdown(report: Record<string, unknown>): string {
  const lines: string[] = [];
  const run = asDict(report.run);
  const source = asDict(report.source);
  const target = asDict(report.target);
  const summary = asDict(report.summary);

  lines.push('# Laporan SOP QA Runner', '');
  lines.push(`- Marker: \`${report.marker}\``);
  lines.push(`- Run ID: \`${report.run_id}\``);
  lines.push(`- Plan ID: \`${report.plan_id}\``);
  lines.push(`- Status run: ${run.status_label}`);
  lines.push(`- Mulai: ${run.started_at}`);
  lines.push(`- Selesai: ${run.finished_at}`);
  lines.push(`- Snapshot SOP: \`${report.snapshot_id}\` (\`${report.snapshot_sha256}\`)`, '');

  lines.push('## Sumber SOP', '');
  lines.push(`- Judul: ${source.page_title || '-'}`);
  lines.push(`- Page ID: ${source.page_id || '-'} (versi ${source.page_version || '-'})`);
  lines.push(`- SHA-256 halaman: \`${source.page_sha256 || '-'}\``);
  lines.push(`- Attachment: ${source.selected_attachment_id || '-'} (versi ${source.selected_attachment_version || '-'})`);
  lines.push(`- SHA-256 attachment: \`${source.attachment_sha256 || '-'}\``);
  lines.push(`- Rule set: ${source.rule_set_version || '-'}`, '');

  lines.push('## Target Eksekusi', '');
  lines.push(`- Profil database: ${target.profile_id || '-'}`);
  lines.push(`- Schema scope: ${asList(target.schema_scope).map(String).join(', ') || '-'}`, '');

  const recovery = asDict(report.recovery);
  lines.push('## Kebijakan Recovery', '');
  lines.push(`- Kebijakan transaksi: ${recovery.transaction_policy || 'per_stage'}`);
  lines.push(`- Strategi recovery: ${recovery.recovery_strategy || 'ROLLBACK_UNCOMMITTED_STAGE_STOP_RUN'}`);
  lines.push(`- Konfirmasi operator: ${recovery.recovery_acknowledged ? 'Ya' : 'Tidak'}`, '');

  lines.push('## Rangkuman Bukti', '');
  lines.push(`- Jumlah tahap: ${count(summary.stage_count)}`);
  lines.push(`- Assertion: ${count(summary.assertions_passed)} lulus, ${count(summary.assertions_failed)} gagal`);
  lines.push(`- Perubahan metadata: ${renderTally(asDict(summary.metadata_change_counts))}`);
  lines.push(`- Perubahan baris: ${renderTally(asDict(summary.row_change_counts))}`, '');

  lines.push('## Detail per Tahap', '');
  for (const stage of asList(report.stages)) {
    const stageDoc = asDict(stage);
    lines.push(`### ${stageDoc.label || '-'} — ${stageDoc.status_label || '-'}`, '');
    lines.push(`- Step ID: \`${stageDoc.step_id || '-'}\``);
    lines.push(`- Diff status: ${stageDoc.diff_status || '-'}`);
    lines.push(`- Row capture: ${stageDoc.row_capture_status || '-'}`);
    lines.push(`- Atribusi: ${stageDoc.attribution || '-'}`);
    const assertions = asList(stageDoc.assertions);
    if (assertions.length) {
      lines.push('- Assertion:');
      for (const a of assertions) {
        const entry = asDict(a);
        lines.push(`  - \`${entry.statement_id}\`: ${entry.status}`);
      }
    }
    for (const c of asList(stageDoc.metadata_changes)) {
      const entry = asDict(c);
      const fields = asList(entry.changed_fields).map(String).join(', ') || '-';
      lines.push(`- Metadata ${entry.label}: ${entry.object_type} ${entry.object || ''} (${fields})`);
    }
    for (const c of asList(stageDoc.row_changes)) {
      const entry = asDict(c);
      const cols = asList(entry.changed_columns).map(String).join(', ') || '-';
      lines.push(`- Baris ${entry.label}: \`${entry.key_fingerprint}\` (${cols})`);
    }
    lines.push('');
  }

  lines.push('## Keterbatasan Bukti', '');
  for (const item of asList(report.limitations)) {
    lines.push(`- ${asDict(item).detail || '-'}`);
  }
  lines.push('');

  const publication = asDict(report.publication);
  lines.push('## Publikasi Confluence', '');
  lines.push(`- Status: ${publication.status}`);
  lines.push(`- Halaman tujuan: ${publication.destination_page_id || '-'} (${publication.destination_page_title || '-'}, versi ${publication.page_version || '-'})`);
  lines.push(`- SHA-256 laporan: \`${publication.report_sha256 || '-'}\``);
  lines.push(`- SHA-256 blok marker: \`${publication.block_sha256 || '-'}\``);
  lines.push(`- Waktu publikasi: ${publication.published_at || '-'}`);
  if (publication.error) {
    lines.push(`- Catatan error: ${publication.error}`);
  }
  const attachments = asList(publication.attachments);
  if (attachments.length) {
    lines.push('- Lampiran bukti:');
    for (const item of attachments) {
      const entry = asDict(item);
      lines.push(`  - \`${entry.filename || '-'}\` (${count(entry.size_bytes)} byte, SHA-256: \`${entry.sha256 || '-'}\`)`);
    }
  }

  const rendered = lines.join('\n') + '\n';
  if (rendered.length > MAX_RENDERED_CHARS) {
    throw new EvidenceReportError('Laporan melebihi batas ukuran yang aman untuk publikasi.');
  }
  return rendered;
}
