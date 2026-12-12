import crypto from 'node:crypto';
import { ConfluenceSettings, getConfluenceSettings, validateDestinationUrl } from '../config.js';
import { buildReport, EvidenceReportError, renderMarkdown, renderStorageBody, reportSha256 } from '../evidence/report.js';
import { SanitizationError, sanitizeForPublication, sanitizeText } from '../evidence/sanitizer.js';
import { canonicalJson, isValidUuid, loadEvidence, loadSnapshot, saveEvidence } from '../storage/files.js';
import { ConfluenceIntegrationError, createClient, extractPageId, MAX_UPLOAD_BYTES } from './confluence.js';

const TERMINAL_RUN_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'OUTCOME_UNKNOWN']);
const PUBLISHABLE_STAGE_KEYS = [
  'step_id',
  'stage',
  'status',
  'source_sha256',
  'statement_hashes',
  'assertion_statement_ids',
  'assertions',
  'capture_queries',
  'before',
  'after',
  'metadata_changes',
  'row_changes',
  'row_capture_status',
  'diff_status',
  'attribution',
  'committed_at',
];

export class PublicationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicationError';
  }
}

function blockMarkers(runId: string): [string, string] {
  return [`<!-- soprunner-run-report:BEGIN ${runId} -->`, `<!-- soprunner-run-report:END ${runId} -->`];
}

function upsertBlock(body: string, runId: string, block: string): string {
  const [begin, end] = blockMarkers(runId);
  const start = body.indexOf(begin);
  if (start !== -1) {
    const stop = body.indexOf(end, start);
    if (stop !== -1) {
      return body.slice(0, start) + block + body.slice(stop + end.length);
    }
  }
  const trimmed = body.trimEnd();
  const separator = !body.trim() || trimmed.endsWith('>') || trimmed.endsWith('\n') ? '' : '\n';
  return `${trimmed}${separator}\n${block}\n`;
}

function attachmentFilename(runId: string, suffix: string): string {
  return `soprunner-${runId}-${suffix}`.slice(0, 120);
}

function stageAttachment(stageDoc: Record<string, unknown>): Buffer {
  const stageName = typeof stageDoc.stage === 'string' ? stageDoc.stage : 'stage';
  const payload: Record<string, unknown> = {
    run_id: stageDoc.run_id,
    stage: stageName,
  };
  for (const key of PUBLISHABLE_STAGE_KEYS) {
    if (key in stageDoc) {
      payload[key] = stageDoc[key];
    }
  }
  sanitizeForPublication(payload);
  return Buffer.from(canonicalJson(payload), 'utf-8');
}

function collectStageAttachments(evidence: Record<string, unknown>): Array<[string, Buffer, string]> {
  const runId = evidence.run_id;
  if (typeof runId !== 'string') {
    throw new PublicationError('Evidence lokal tidak memuat run identifier.');
  }
  const stages = evidence.stages;
  if (!stages || typeof stages !== 'object' || Array.isArray(stages)) {
    return [];
  }
  const collected: Array<[string, Buffer, string]> = [];
  for (const stageName of Object.keys(stages).sort()) {
    const stageDoc = (stages as Record<string, unknown>)[stageName];
    if (!stageDoc || typeof stageDoc !== 'object' || Array.isArray(stageDoc)) continue;
    const safeStage = stageName.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 32) || 'stage';
    const content = stageAttachment({ ...(stageDoc as Record<string, unknown>), run_id: runId });
    if (content.length > MAX_UPLOAD_BYTES) {
      throw new PublicationError(
        `Artefak tahap ${safeStage} melebihi batas ukuran lampiran; kurangi capture yang disetujui lalu buat plan baru.`,
      );
    }
    collected.push([attachmentFilename(runId, `${safeStage}-capture.json`), content, 'application/json']);
  }
  return collected;
}

function tryLoadSnapshot(evidence: Record<string, unknown>, dataDir: string): Record<string, unknown> | null {
  const snapshotId = evidence.snapshot_id;
  if (typeof snapshotId !== 'string') return null;
  try {
    return loadSnapshot(snapshotId, dataDir);
  } catch {
    return null;
  }
}

function recordFailure(evidence: Record<string, unknown>, dataDir: string, message: string): void {
  const existing = evidence.publication;
  const rec = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...(existing as Record<string, unknown>) } : {};
  rec.status = 'FAILED';
  rec.error = message.slice(0, 500);
  rec.failed_at = new Date().toISOString();
  evidence.publication = rec;
  try {
    saveEvidence(evidence, dataDir);
  } catch {
    // Keep local evidence safe
  }
}

export function loadRunReport(runId: string, settings?: ConfluenceSettings): Record<string, unknown> {
  const cfg = settings || getConfluenceSettings();
  let evidence: Record<string, unknown>;
  try {
    evidence = loadEvidence(runId, cfg.dataDir);
  } catch {
    throw new PublicationError('Evidence lokal untuk run ini tidak tersedia.');
  }
  try {
    const report = buildReport(evidence, { snapshot: tryLoadSnapshot(evidence, cfg.dataDir) });
    sanitizeForPublication(report);
    return report;
  } catch (err) {
    if (err instanceof EvidenceReportError || err instanceof SanitizationError) {
      throw new PublicationError(err.message);
    }
    throw err;
  }
}

export async function publishEvidence(
  runId: string,
  destinationUrl: string,
  options: { confirmPublication: boolean; settings?: ConfluenceSettings },
): Promise<Record<string, unknown>> {
  if (!options.confirmPublication) {
    throw new PublicationError('Konfirmasi eksplisit diperlukan sebelum memublikasikan bukti ke Confluence.');
  }
  const settings = options.settings || getConfluenceSettings();
  const dataDir = settings.dataDir;
  if (!settings.publicationEnabled) {
    throw new PublicationError(
      'Publikasi Confluence belum diaktifkan. Set SOPRUNNER_ALLOW_CONFLUENCE_PUBLICATION=1 dan konfigurasi base URL HTTPS corporate terlebih dahulu.',
    );
  }
  const [allowed, reason] = validateDestinationUrl(destinationUrl);
  if (!allowed) {
    throw new PublicationError(reason);
  }
  let pageId: string;
  try {
    pageId = extractPageId(destinationUrl, validateDestinationUrl);
  } catch (err) {
    throw new PublicationError(err instanceof Error ? err.message : 'URL tujuan tidak valid.');
  }

  let evidence: Record<string, unknown>;
  try {
    evidence = loadEvidence(runId, dataDir);
  } catch {
    throw new PublicationError('Evidence lokal untuk run ini tidak tersedia.');
  }

  const runStatus = String(evidence.status || '');
  if (!TERMINAL_RUN_STATUSES.has(runStatus)) {
    throw new PublicationError('Run belum selesai; publikasikan bukti setelah status run bersifat final.');
  }
  if (!isValidUuid(runId)) {
    throw new PublicationError('Run identifier tidak valid.');
  }

  let report: Record<string, unknown>;
  let markdown: string;
  let digest: string;
  try {
    report = buildReport(evidence, { snapshot: tryLoadSnapshot(evidence, dataDir) });
    sanitizeForPublication(report);
    markdown = sanitizeText(renderMarkdown(report), 'markdown');
    digest = reportSha256(report);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Laporan tidak valid.';
    recordFailure(evidence, dataDir, msg);
    throw new PublicationError(msg);
  }

  let uploaded: Array<Record<string, unknown>> = [];
  let block = '';
  let newVersion = 0;
  let pageTitle = '';

  try {
    const client = createClient(settings);
    const page = await client.getPage(pageId);
    if (page.page_id !== pageId) {
      throw new PublicationError('Halaman tujuan Confluence tidak sesuai dengan URL yang diberikan.');
    }
    pageTitle = page.title;
    const stageAttachments = collectStageAttachments(evidence);

    const { version: currentVersion, title: currentTitle } = await client.getPageVersion(pageId);
    if (currentVersion !== page.version) {
      throw new PublicationError(
        'Halaman tujuan berubah setelah laporan dibuat. Muat ulang halaman, tinjau suntingan terakhir, lalu publikasikan ulang.',
      );
    }

    const { attachments: existingList } = await client.listAttachments(pageId);
    const existing = new Map<string, string>();
    for (const item of existingList) {
      if (item.filename) existing.set(item.filename, item.attachment_id);
    }

    for (const [filename, content, mediaType] of stageAttachments) {
      const attachmentId = await client.upsertAttachment({
        pageId,
        filename,
        content,
        mediaType,
        comment: `SOP QA Runner evidence for run ${runId}`,
        existingAttachmentId: existing.get(filename),
      });
      uploaded.push({
        filename,
        attachment_id: attachmentId,
        sha256: crypto.createHash('sha256').update(content).digest('hex'),
        size_bytes: content.length,
      });
    }

    const markdownName = attachmentFilename(runId, 'report.md');
    const markdownBytes = Buffer.from(markdown, 'utf-8');
    if (markdownBytes.length > MAX_UPLOAD_BYTES) {
      throw new PublicationError('Laporan markdown melebihi batas ukuran lampiran publikasi.');
    }
    const markdownId = await client.upsertAttachment({
      pageId,
      filename: markdownName,
      content: markdownBytes,
      mediaType: 'text/markdown',
      comment: `SOP QA Runner report for run ${runId}`,
      existingAttachmentId: existing.get(markdownName),
    });
    uploaded.push({
      filename: markdownName,
      attachment_id: markdownId,
      sha256: crypto.createHash('sha256').update(markdownBytes).digest('hex'),
      size_bytes: markdownBytes.length,
    });

    const [begin, end] = blockMarkers(runId);
    const reportView = { ...report };
    reportView.publication = {
      status: 'PUBLISHED',
      destination_page_id: pageId,
      destination_page_title: page.title,
      page_version: currentVersion + 1,
      report_sha256: digest,
      published_at: new Date().toISOString(),
      attachments: uploaded,
    };
    sanitizeForPublication(reportView);
    const renderedBlock = sanitizeText(renderStorageBody(reportView), 'xhtml');
    block = `${begin}\n${renderedBlock}\n${end}`;
    const newBody = upsertBlock(page.storage_body, runId, block);
    newVersion = await client.updatePage({
      pageId,
      title: currentTitle,
      storageBody: newBody,
      baseVersion: currentVersion,
    });
  } catch (err) {
    if (err instanceof PublicationError) {
      recordFailure(evidence, dataDir, err.message);
      throw err;
    }
    if (err instanceof ConfluenceIntegrationError) {
      recordFailure(evidence, dataDir, err.message);
      throw new PublicationError(err.message);
    }
    const msg = 'Bukti lokal tidak dapat diperbarui setelah publikasi.';
    recordFailure(evidence, dataDir, msg);
    throw new PublicationError(msg);
  }

  const publication: Record<string, unknown> = {
    status: 'PUBLISHED',
    destination_page_id: pageId,
    destination_page_title: pageTitle,
    page_version: newVersion,
    report_sha256: digest,
    block_sha256: crypto.createHash('sha256').update(block, 'utf-8').digest('hex'),
    published_at: new Date().toISOString(),
    attachments: uploaded,
  };
  try {
    evidence.publication = publication;
    saveEvidence(evidence, dataDir);
  } catch {
    // Keep going; publication succeeded
  }
  return publication;
}
