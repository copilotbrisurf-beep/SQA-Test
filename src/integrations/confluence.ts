import crypto from 'node:crypto';
import fs from 'node:fs';
import { ConfluenceSettings, getConfluenceSettings, validateDestinationUrl, validateSourceUrl } from '../config.js';
import { KeyringSecretStore, BasicAuthCredentials, SecretStoreUnavailable } from '../secrets.js';
import { buildStatements, CodeBlock, extractCodeBlocks, extractSopItems, SOP_GROUP_DEFINITIONS } from '../sop/sqlImport.js';
import { RULE_SET_VERSION } from '../sop/sqlImport.js';
import { saveSnapshot } from '../storage/files.js';

export const MAX_PAGE_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 1024 * 1024;
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACHMENT_LIST_ENTRIES = 200;
export const MAX_TITLE_CHARS = 500;
export const MAX_SQL_TEXT_BYTES = 1024 * 1024;
export const MAX_IMPORT_STATEMENTS = 2000;

export class ConfluenceIntegrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfluenceIntegrationError';
  }
}

export interface ConfluencePage {
  page_id: string;
  title: string;
  version: number | null;
  space_key: string | null;
  storage_body: string;
  view_body: string | null;
}

export function extractSopItemsFromPageBodies(storageBody: string, viewBody: string | null) {
  const bodies = viewBody && viewBody !== storageBody ? [storageBody, viewBody] : [storageBody];
  let best = extractSopItems(storageBody, { blocks: extractCodeBlocks(storageBody) });
  let bestSqlLength = best.items.reduce((total, item) => total + item.script_execute.length, 0);

  for (const body of bodies.slice(1)) {
    const parsed = extractSopItems(body, { blocks: extractCodeBlocks(body) });
    const sqlLength = parsed.items.reduce((total, item) => total + item.script_execute.length, 0);
    if (sqlLength > bestSqlLength || (sqlLength === bestSqlLength && parsed.items.length > best.items.length)) {
      best = parsed;
      bestSqlLength = sqlLength;
    }
  }

  return best;
}

export interface ConfluenceAttachment {
  attachment_id: string;
  filename: string;
  version: number | null;
  media_type: string | null;
  size_bytes: number | null;
  download_path: string | null;
}

export function attachmentPublicDict(a: ConfluenceAttachment): Record<string, unknown> {
  return {
    id: a.attachment_id,
    filename: a.filename,
    version: a.version,
    media_type: a.media_type,
    size_bytes: a.size_bytes,
  };
}

export function extractPageId(
  sourceUrl: string,
  validate: (u: string) => [boolean, string] = validateSourceUrl,
): string {
  const [allowed, reason] = validate(sourceUrl);
  if (!allowed) {
    throw new ConfluenceIntegrationError(reason);
  }
  let parts: URL;
  try {
    parts = new URL(sourceUrl.trim());
  } catch {
    throw new ConfluenceIntegrationError('URL Confluence tidak valid.');
  }
  for (const key of ['pageId', 'pageid']) {
    const val = parts.searchParams.get(key);
    if (val && /^\d{1,32}$/.test(val)) {
      return val;
    }
  }
  const match = /\/pages\/(\d{1,32})(?:\/|$)/i.exec(parts.pathname);
  if (match) {
    return match[1];
  }
  throw new ConfluenceIntegrationError('URL harus memuat page ID Confluence yang dapat diverifikasi.');
}

function validateHttpsUrl(urlStr: string, allowedHosts: Set<string>): void {
  let parts: URL;
  try {
    parts = new URL(urlStr);
  } catch {
    throw new ConfluenceIntegrationError('Confluence returned an invalid URL.');
  }
  const host = parts.hostname.toLowerCase().replace(/\.+$/, '');
  const port = parts.port ? Number(parts.port) : null;
  if (parts.protocol !== 'https:' || parts.username || parts.password) {
    throw new ConfluenceIntegrationError('Confluence returned an unsafe URL.');
  }
  if (!host || !allowedHosts.has(host) || (port !== null && port !== 443)) {
    throw new ConfluenceIntegrationError('Confluence returned a URL outside the approved host allowlist.');
  }
}

async function limitedRequest(params: {
  method: string;
  url: string;
  allowedHosts: Set<string>;
  headers?: Record<string, string>;
  body?: string | FormData;
  maxBytes?: number;
  expectedStatuses?: number[];
}): Promise<{ status: number; body: Buffer }> {
  validateHttpsUrl(params.url, params.allowedHosts);
  const maxBytes = params.maxBytes ?? MAX_PAGE_BYTES;
  const expected = params.expectedStatuses ?? [200];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(params.url, {
      method: params.method,
      headers: params.headers,
      body: params.body,
      redirect: 'manual',
      signal: controller.signal,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      throw new ConfluenceIntegrationError('Unexpected Confluence API redirect was blocked.');
    }
    if (!expected.includes(res.status)) {
      throw new ConfluenceIntegrationError(
        'Confluence rejected the request. Check credentials, page permissions, and that the target still exists, then retry.',
      );
    }
    const cl = res.headers.get('content-length');
    if (cl && /^\d+$/.test(cl) && Number(cl) > maxBytes) {
      throw new ConfluenceIntegrationError('The selected Confluence content exceeds the size limit.');
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new ConfluenceIntegrationError('The selected Confluence content exceeds the size limit.');
    }
    return { status: res.status, body: buf };
  } catch (err) {
    if (err instanceof ConfluenceIntegrationError) {
      throw err;
    }
    throw new ConfluenceIntegrationError('Confluence could not be reached securely.');
  } finally {
    clearTimeout(timeout);
  }
}

function jsonObject(raw: Buffer): Record<string, unknown> {
  if (raw.length > MAX_PAGE_BYTES) {
    throw new ConfluenceIntegrationError('The selected Confluence content exceeds the size limit.');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString('utf-8'));
  } catch {
    throw new ConfluenceIntegrationError('Confluence returned a response that could not be interpreted.');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ConfluenceIntegrationError('Confluence returned a response that could not be interpreted.');
  }
  return payload as Record<string, unknown>;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

function pageIdText(value: unknown): string | null {
  if (typeof value === 'string' && /^\d{1,32}$/.test(value)) {
    return value;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return String(value);
  }
  return null;
}

export class BasicAuthConfluenceClient {
  private readonly settings: ConfluenceSettings;
  private readonly credentials: BasicAuthCredentials;

  constructor(settings: ConfluenceSettings, credentials: BasicAuthCredentials) {
    this.settings = settings;
    this.credentials = credentials;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const auth = Buffer.from(`${this.credentials.email}:${this.credentials.password}`, 'utf-8').toString('base64');
    return {
      Authorization: `Basic ${auth}`,
      Accept: 'application/json',
      ...extra,
    };
  }

  private rest(apiPath: string): string {
    return `${this.settings.baseUrl.replace(/\/+$/, '')}/rest/api${apiPath}`;
  }

  async getPage(pageId: string): Promise<ConfluencePage> {
    const result = await limitedRequest({
      method: 'GET',
      url: this.rest(`/content/${pageId}?expand=body.storage,body.view,version,space`),
      allowedHosts: this.settings.allowedHosts,
      headers: this.headers(),
    });
    const payload = jsonObject(result.body);
    const resolvedId = pageIdText(payload.id);
    const title = payload.title;
    const versionBlock = payload.version as Record<string, unknown> | undefined;
    const spaceBlock = payload.space as Record<string, unknown> | undefined;
    const bodyBlock = payload.body as Record<string, unknown> | undefined;
    const storage = bodyBlock?.storage as Record<string, unknown> | undefined;
    const view = bodyBlock?.view as Record<string, unknown> | undefined;
    const storageValue = storage?.value;
    const viewValue = view?.value;
    const version = positiveInt(versionBlock?.number);
    const spaceKey = typeof spaceBlock?.key === 'string' && spaceBlock.key ? spaceBlock.key : null;

    if (resolvedId !== pageId || version === null || typeof title !== 'string' || typeof storageValue !== 'string') {
      throw new ConfluenceIntegrationError('Confluence page provenance is incomplete or inconsistent.');
    }
    return {
      page_id: resolvedId,
      title: title.slice(0, MAX_TITLE_CHARS),
      version,
      space_key: spaceKey,
      storage_body: storageValue,
      view_body: typeof viewValue === 'string' ? viewValue : null,
    };
  }

  async listAttachments(pageId: string): Promise<{ attachments: ConfluenceAttachment[]; truncated: boolean }> {
    const result = await limitedRequest({
      method: 'GET',
      url: this.rest(`/content/${pageId}/child/attachment?limit=${MAX_ATTACHMENT_LIST_ENTRIES}`),
      allowedHosts: this.settings.allowedHosts,
      headers: this.headers(),
    });
    const payload = jsonObject(result.body);
    const results = payload.results;
    if (!Array.isArray(results)) {
      throw new ConfluenceIntegrationError('Confluence attachment listing is incomplete or inconsistent.');
    }
    const links = payload._links as Record<string, unknown> | undefined;
    const truncated = Boolean(links?.next);
    const attachments: ConfluenceAttachment[] = [];
    for (const item of results.slice(0, MAX_ATTACHMENT_LIST_ENTRIES)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const attachmentId = pageIdText(rec.id);
      const filename = rec.title;
      if (!attachmentId || typeof filename !== 'string' || !filename) continue;
      const versionBlock = rec.version as Record<string, unknown> | undefined;
      const metadata = (rec.metadata as Record<string, unknown>) || {};
      const extensions = (rec.extensions as Record<string, unknown>) || {};
      const itemLinks = (rec._links as Record<string, unknown>) || {};
      const size = extensions.fileSize;
      attachments.push({
        attachment_id: attachmentId,
        filename: filename.slice(0, MAX_TITLE_CHARS),
        version: positiveInt(versionBlock?.number),
        media_type: typeof metadata.mediaType === 'string' ? metadata.mediaType : null,
        size_bytes: typeof size === 'number' && Number.isInteger(size) && size >= 0 ? size : null,
        download_path: typeof itemLinks.download === 'string' ? itemLinks.download : null,
      });
    }
    return { attachments, truncated };
  }

  async downloadAttachment(_pageId: string, attachment: ConfluenceAttachment): Promise<Buffer> {
    if (!attachment.download_path) {
      throw new ConfluenceIntegrationError('Confluence did not expose a download link for the selected attachment.');
    }
    const url = new URL(attachment.download_path, `${this.settings.baseUrl.replace(/\/+$/, '')}/`).toString();
    validateHttpsUrl(url, this.settings.allowedHosts);
    const result = await limitedRequest({
      method: 'GET',
      url,
      allowedHosts: this.settings.allowedHosts,
      headers: this.headers(),
      maxBytes: MAX_ATTACHMENT_BYTES,
    });
    return result.body;
  }

  async getPageVersion(pageId: string): Promise<{ version: number; title: string }> {
    const result = await limitedRequest({
      method: 'GET',
      url: this.rest(`/content/${pageId}?expand=version`),
      allowedHosts: this.settings.allowedHosts,
      headers: this.headers(),
    });
    const payload = jsonObject(result.body);
    const versionBlock = payload.version as Record<string, unknown> | undefined;
    const version = positiveInt(versionBlock?.number);
    const title = payload.title;
    if (version === null || typeof title !== 'string') {
      throw new ConfluenceIntegrationError('Confluence page provenance is incomplete or inconsistent.');
    }
    return { version, title: title.slice(0, MAX_TITLE_CHARS) };
  }

  async updatePage(params: {
    pageId: string;
    title: string;
    storageBody: string;
    baseVersion: number;
  }): Promise<number> {
    if (params.baseVersion < 1) {
      throw new ConfluenceIntegrationError('Confluence page version is incomplete or inconsistent.');
    }
    const result = await limitedRequest({
      method: 'PUT',
      url: this.rest(`/content/${params.pageId}`),
      allowedHosts: this.settings.allowedHosts,
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        id: params.pageId,
        type: 'page',
        title: params.title,
        version: { number: params.baseVersion + 1 },
        body: { storage: { value: params.storageBody, representation: 'storage' } },
      }),
    });
    const refreshed = jsonObject(result.body);
    const versionBlock = refreshed.version as Record<string, unknown> | undefined;
    const version = positiveInt(versionBlock?.number);
    if (version === null || version <= params.baseVersion) {
      throw new ConfluenceIntegrationError('Confluence did not confirm the updated page version.');
    }
    return version;
  }

  async upsertAttachment(params: {
    pageId: string;
    filename: string;
    content: Buffer;
    mediaType: string;
    comment: string;
    existingAttachmentId?: string;
  }): Promise<string> {
    if (params.content.length > MAX_UPLOAD_BYTES) {
      throw new ConfluenceIntegrationError('The evidence attachment exceeds the publication size limit.');
    }
    const form = new FormData();
    const bytesCopy = Uint8Array.from(params.content);
    form.append('file', new Blob([bytesCopy], { type: params.mediaType }), params.filename);

    const url = params.existingAttachmentId
      ? this.rest(
          `/content/${params.pageId}/child/attachment/${params.existingAttachmentId}/data?comment=${encodeURIComponent(params.comment)}`,
        )
      : this.rest(`/content/${params.pageId}/child/attachment?comment=${encodeURIComponent(params.comment)}`);

    const result = await limitedRequest({
      method: 'POST',
      url,
      allowedHosts: this.settings.allowedHosts,
      headers: this.headers({ 'X-Atlassian-Token': 'no-check' }),
      body: form,
      expectedStatuses: [200, 201],
    });
    const payload = jsonObject(result.body);
    const candidates = Array.isArray(payload.results) ? payload.results : [payload];
    for (const item of candidates) {
      if (item && typeof item === 'object') {
        const id = pageIdText((item as Record<string, unknown>).id);
        if (id) return id;
      }
    }
    throw new ConfluenceIntegrationError('Confluence did not confirm the uploaded evidence attachment.');
  }
}

export function createClient(settings?: ConfluenceSettings, store?: KeyringSecretStore): BasicAuthConfluenceClient {
  const cfg = settings || getConfluenceSettings();
  if (!cfg.baseUrlConfigured) {
    throw new ConfluenceIntegrationError(
      'Set SOPRUNNER_CONFLUENCE_BASE_URL to an allowlisted HTTPS Confluence base URL before importing.',
    );
  }
  const secretStore = store || new KeyringSecretStore();
  let credentials: BasicAuthCredentials | null = null;
  try {
    credentials = secretStore.getCredentials();
  } catch (err) {
    if (err instanceof SecretStoreUnavailable) {
      throw new ConfluenceIntegrationError(err.message);
    }
    throw err;
  }
  if (!credentials) {
    throw new ConfluenceIntegrationError(
      'Konfigurasi kredensial Confluence terlebih dahulu di halaman Akses & Confluence.',
    );
  }
  return new BasicAuthConfluenceClient(cfg, credentials);
}

function decodeSqlAttachment(raw: Buffer): string {
  if (raw.length > MAX_SQL_TEXT_BYTES || raw.includes(0)) {
    throw new ConfluenceIntegrationError('Attachment tidak valid atau melampaui batas ukuran import SQL.');
  }
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = decoder.decode(raw);
    if (text.startsWith('\uFEFF')) {
      text = text.slice(1);
    }
    return text;
  } catch {
    throw new ConfluenceIntegrationError('Attachment SQL harus dapat dibaca sebagai UTF-8.');
  }
}

export async function importPreview(
  sourceUrl: string,
  options?: { attachmentId?: string | null; settings?: ConfluenceSettings },
): Promise<Record<string, unknown>> {
  const settings = options?.settings || getConfluenceSettings();
  const pageId = extractPageId(sourceUrl);
  const client = createClient(settings);
  const page = await client.getPage(pageId);
  if (page.page_id !== pageId || page.version === null || page.version < 1) {
    throw new ConfluenceIntegrationError('Confluence page provenance is incomplete or inconsistent.');
  }
  const { attachments, truncated: attachmentsTruncated } = await client.listAttachments(page.page_id);

  let selectedAttachment: ConfluenceAttachment | null = null;
  let blocks: CodeBlock[];
  let statements;
  let warnings: string[];
  let attachmentHash: string | null = null;
  let pageContentBody = page.view_body?.trim() ? page.view_body : page.storage_body;

  if (options?.attachmentId) {
    selectedAttachment = attachments.find((item) => item.attachment_id === options.attachmentId) || null;
    if (!selectedAttachment) {
      throw new ConfluenceIntegrationError('Selected SQL attachment is not listed under the selected page.');
    }
    if (
      !/^\d+$/.test(selectedAttachment.attachment_id) ||
      selectedAttachment.version === null ||
      selectedAttachment.version < 1
    ) {
      throw new ConfluenceIntegrationError('Selected attachment provenance is incomplete or invalid.');
    }
    if (selectedAttachment.size_bytes !== null && selectedAttachment.size_bytes > MAX_SQL_TEXT_BYTES) {
      throw new ConfluenceIntegrationError('Selected SQL attachment exceeds the import size limit.');
    }
    const attachmentBytes = await client.downloadAttachment(page.page_id, selectedAttachment);
    const sourceText = decodeSqlAttachment(attachmentBytes);
    blocks = [{ index: 1, text: sourceText, heading: selectedAttachment.filename }];
    ({ statements, warnings } = buildStatements(blocks, {
      sourceKind: 'attachment',
      sourceId: selectedAttachment.attachment_id,
      sourceVersion: selectedAttachment.version,
    }));
    attachmentHash = crypto.createHash('sha256').update(attachmentBytes).digest('hex');
  } else {
    blocks = extractCodeBlocks(pageContentBody);
    if (blocks.length === 0 && pageContentBody !== page.storage_body) {
      pageContentBody = page.storage_body;
      blocks = extractCodeBlocks(pageContentBody);
    }
    ({ statements, warnings } = buildStatements(blocks, {
      sourceKind: 'page',
      sourceId: page.page_id,
      sourceVersion: page.version,
    }));
    if (blocks.length === 0) {
      warnings.push(
        'No SQL code block was found in the selected page; review the page content manually.',
      );
    }
  }

  const extractedBytes = blocks.reduce((acc, b) => acc + Buffer.byteLength(b.text, 'utf-8'), 0);
  if (extractedBytes > MAX_SQL_TEXT_BYTES) {
    throw new ConfluenceIntegrationError('Selected SQL content exceeds the import size limit.');
  }
  if (statements.length > MAX_IMPORT_STATEMENTS) {
    throw new ConfluenceIntegrationError('Selected SOP contains too many SQL statements to review safely.');
  }

  const sopParsed = options?.attachmentId
    ? extractSopItems('')
    : extractSopItemsFromPageBodies(page.storage_body, page.view_body);
  const sopGroups = Object.values(SOP_GROUP_DEFINITIONS)
    .sort((a, b) => a.order - b.order)
    .map((group) => ({
      ...group,
      count: sopParsed.items.filter((item) => item.group_key === group.key).length,
    }));

  const snapshotId = crypto.randomUUID();
  const importedAt = new Date().toISOString();
  const pageSha256 = crypto.createHash('sha256').update(page.storage_body, 'utf-8').digest('hex');
  const snapshotRecord: Record<string, unknown> = {
    snapshot_id: snapshotId,
    imported_at: importedAt,
    page_id: page.page_id,
    page_title: page.title,
    page_version: page.version,
    page_sha256: pageSha256,
    selected_attachment_id: selectedAttachment ? selectedAttachment.attachment_id : null,
    selected_attachment_version: selectedAttachment ? selectedAttachment.version : null,
    attachment_sha256: attachmentHash,
    rule_set_version: RULE_SET_VERSION,
    statements,
    sop_items: sopParsed.items,
    sop_groups: sopGroups,
    target_ip: sopParsed.target_ip,
    schedule_label: sopParsed.schedule_label,
    parser_warnings: warnings,
  };

  let snapshotPath: string;
  try {
    snapshotPath = saveSnapshot(snapshotRecord, settings.dataDir);
  } catch {
    throw new ConfluenceIntegrationError('Could not store the imported SOP snapshot locally.');
  }

  return {
    snapshot_id: snapshotId,
    imported_at: importedAt,
    provider: 'confluence-data-center',
    page: {
      id: page.page_id,
      title: page.title,
      version: page.version,
      space: page.space_key,
      sha256: pageSha256,
    },
    selected_attachment: selectedAttachment ? attachmentPublicDict(selectedAttachment) : null,
    attachments: attachments.map(attachmentPublicDict),
    attachments_truncated: attachmentsTruncated,
    attachment_sha256: attachmentHash,
    rule_set_version: RULE_SET_VERSION,
    statements,
    sop_items: sopParsed.items,
    sop_groups: sopGroups,
    target_ip: sopParsed.target_ip,
    schedule_label: sopParsed.schedule_label,
    parser_warnings: warnings,
    review_required: statements.some((s) => s.group === 'NEEDS_REVIEW') || statements.length === 0,
    execution_enabled: false,
    publication_enabled: false,
    snapshot_stored_locally: fs.existsSync(snapshotPath),
  };
}

export async function uploadEvidencePng(params: {
  destinationUrl: string;
  filename: string;
  pngBuffer: Buffer;
  comment?: string;
  settings?: ConfluenceSettings;
}): Promise<{ attachment_id: string; filename: string; page_id: string; size_bytes: number }> {
  const settings = params.settings || getConfluenceSettings();
  const [allowed, reason] = validateDestinationUrl(params.destinationUrl);
  if (!allowed) {
    throw new ConfluenceIntegrationError(reason);
  }
  if (params.pngBuffer.length === 0 || params.pngBuffer.length > MAX_UPLOAD_BYTES) {
    throw new ConfluenceIntegrationError('Ukuran file PNG evidence melebihi batas unggahan (maksimal 4 MB).');
  }
  const pageId = extractPageId(params.destinationUrl, validateDestinationUrl);
  const client = createClient(settings);
  const safeName = params.filename.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 120) || 'sop-evidence.png';
  const { attachments } = await client.listAttachments(pageId);
  const existing = attachments.find((a) => a.filename === safeName);
  const attachmentId = await client.upsertAttachment({
    pageId,
    filename: safeName,
    content: params.pngBuffer,
    mediaType: 'image/png',
    comment: params.comment || 'QA SOP Runner Auto-Capture Evidence PNG',
    existingAttachmentId: existing?.attachment_id,
  });
  return {
    attachment_id: attachmentId,
    filename: safeName,
    page_id: pageId,
    size_bytes: params.pngBuffer.length,
  };
}

export async function verifyConfluenceCredentials(
  settings: ConfluenceSettings,
  email: string,
  password: string,
): Promise<'ok' | 'unauthorized' | 'sso_redirect' | 'unreachable'> {
  if (!settings.baseUrlConfigured) {
    return 'unreachable';
  }
  const url = `${settings.baseUrl.replace(/\/+$/, '')}/rest/api/user/current`;
  try {
    validateHttpsUrl(url, settings.allowedHosts);
  } catch {
    return 'unreachable';
  }
  const auth = Buffer.from(`${email.trim()}:${password}`, 'utf-8').toString('base64');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: 'application/json',
      },
      redirect: 'manual',
      signal: controller.signal,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      return 'sso_redirect';
    }
    if (res.status === 401 || res.status === 403) {
      return 'unauthorized';
    }
    if (res.status === 200) {
      const payload = jsonObject(Buffer.from(await res.arrayBuffer()));
      if (typeof payload.username === 'string' || typeof payload.userKey === 'string' || typeof payload.displayName === 'string') {
        return 'ok';
      }
      return 'sso_redirect';
    }
    return 'unreachable';
  } catch {
    return 'unreachable';
  } finally {
    clearTimeout(timeout);
  }
}
