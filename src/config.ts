import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';

export const DEFAULT_CONFLUENCE_BASE_URL = 'https://confluence.bri.co.id';
export const DEFAULT_CONFLUENCE_HOST = 'confluence.bri.co.id';
export const PROJECT_ROOT = process.cwd();
export const RUNTIME_CONFIG_FILENAME = 'runtime-config.json';

function csvHosts(value: string): Set<string> {
  const hosts = new Set<string>();
  for (const item of value.split(',')) {
    const candidate = item.trim().toLowerCase().replace(/\.+$/, '');
    if (candidate) {
      hosts.add(candidate);
    }
  }
  return hosts;
}

export class ConfluenceSettings {
  readonly baseUrl: string;
  readonly allowedHosts: Set<string>;
  readonly dataDir: string;
  readonly allowPublication: boolean;

  constructor(params: {
    baseUrl: string;
    allowedHosts: Set<string>;
    dataDir: string;
    allowPublication?: boolean;
  }) {
    this.baseUrl = params.baseUrl;
    this.allowedHosts = params.allowedHosts;
    this.dataDir = params.dataDir;
    this.allowPublication = Boolean(params.allowPublication);
  }

  get baseUrlConfigured(): boolean {
    try {
      const parts = new URL(this.baseUrl);
      const host = parts.hostname.toLowerCase().replace(/\.+$/, '');
      const port = parts.port ? Number(parts.port) : null;
      return (
        parts.protocol === 'https:' &&
        Boolean(host) &&
        this.allowedHosts.has(host) &&
        parts.username === '' &&
        parts.password === '' &&
        (port === null || port === 443) &&
        (parts.pathname === '' || parts.pathname === '/') &&
        parts.search === '' &&
        parts.hash === ''
      );
    } catch {
      return false;
    }
  }

  get publicationEnabled(): boolean {
    return this.allowPublication && this.baseUrlConfigured;
  }
}

export function defaultDataDir(): string {
  const raw = process.env.SOPRUNNER_DATA_DIR || path.join(PROJECT_ROOT, '.local-data', 'confluence-snapshots');
  return path.resolve(raw);
}

function loadRuntimeConfig(dataDir?: string): Record<string, unknown> {
  const target = path.resolve(dataDir || defaultDataDir(), RUNTIME_CONFIG_FILENAME);
  if (!fs.existsSync(target)) {
    return {};
  }
  try {
    const payload = JSON.parse(fs.readFileSync(target, 'utf-8')) as unknown;
    return payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function saveRuntimeConfluenceConfig(params: {
  baseUrl: string;
  allowedHosts: string[];
  allowPublication: boolean;
  dataDir?: string;
}): ConfluenceSettings {
  const targetDir = path.resolve(params.dataDir || defaultDataDir());
  const cleanHosts = Array.from(
    new Set(params.allowedHosts.map((item) => item.trim().toLowerCase().replace(/\.+$/, '')).filter(Boolean)),
  ).sort();
  if (!cleanHosts.length) {
    throw new Error('Minimal satu host Confluence allowlisted diperlukan.');
  }
  const cleanBase = params.baseUrl.trim().replace(/\/+$/, '');
  const candidate = new ConfluenceSettings({
    baseUrl: cleanBase,
    allowedHosts: new Set(cleanHosts),
    dataDir: targetDir,
    allowPublication: Boolean(params.allowPublication),
  });
  if (!candidate.baseUrlConfigured) {
    throw new Error('Base URL Confluence harus HTTPS tanpa kredensial dan berada pada host allowlist.');
  }
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const target = path.join(targetDir, RUNTIME_CONFIG_FILENAME);
  const payload = JSON.stringify(
    {
      confluence_base_url: cleanBase,
      confluence_allowed_hosts: cleanHosts,
      allow_confluence_publication: Boolean(params.allowPublication),
    },
    null,
    2,
  );
  const tmpPath = path.join(targetDir, `.runtime-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, target);
  return candidate;
}

export function configuredHosts(): Set<string> {
  if ('SOPRUNNER_CONFLUENCE_ALLOWED_HOSTS' in process.env) {
    return csvHosts(process.env.SOPRUNNER_CONFLUENCE_ALLOWED_HOSTS || '');
  }
  const runtime = loadRuntimeConfig();
  const rawHosts = runtime.confluence_allowed_hosts;
  if (Array.isArray(rawHosts)) {
    const hosts = new Set(
      rawHosts
        .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
        .map((item) => item.trim().toLowerCase().replace(/\.+$/, '')),
    );
    if (hosts.size > 0) {
      return hosts;
    }
  }
  return new Set([DEFAULT_CONFLUENCE_HOST]);
}

export function getConfluenceSettings(): ConfluenceSettings {
  const dataDir = defaultDataDir();
  const runtime = loadRuntimeConfig(dataDir);
  let baseUrl = DEFAULT_CONFLUENCE_BASE_URL;
  if (process.env.SOPRUNNER_CONFLUENCE_BASE_URL) {
    baseUrl = process.env.SOPRUNNER_CONFLUENCE_BASE_URL.trim().replace(/\/+$/, '');
  } else if (typeof runtime.confluence_base_url === 'string' && runtime.confluence_base_url.trim()) {
    baseUrl = runtime.confluence_base_url.trim().replace(/\/+$/, '');
  }

  let allowPublication: boolean;
  if ('SOPRUNNER_ALLOW_CONFLUENCE_PUBLICATION' in process.env) {
    allowPublication = ['1', 'true', 'yes'].includes(
      (process.env.SOPRUNNER_ALLOW_CONFLUENCE_PUBLICATION || '').trim().toLowerCase(),
    );
  } else {
    allowPublication = Boolean(runtime.allow_confluence_publication);
  }

  return new ConfluenceSettings({
    baseUrl,
    allowedHosts: configuredHosts(),
    dataDir,
    allowPublication,
  });
}

function validateConfluenceUrl(rawUrl: string, label: string): [boolean, string] {
  let parts: URL;
  try {
    parts = new URL(rawUrl.trim());
  } catch {
    return [false, `URL ${label} tidak valid.`];
  }
  const hostname = parts.hostname.toLowerCase().replace(/\.+$/, '');
  const port = parts.port ? Number(parts.port) : null;
  if (parts.protocol !== 'https:') {
    return [false, `URL ${label} harus menggunakan HTTPS.`];
  }
  if (parts.username || parts.password) {
    return [false, `URL ${label} tidak boleh memuat username atau password.`];
  }
  if (!hostname || !configuredHosts().has(hostname)) {
    return [false, 'Host URL tidak ada dalam allowlist corporate yang dikonfigurasi.'];
  }
  if (port !== null && port !== 443) {
    return [false, `URL ${label} harus menggunakan port HTTPS standar.`];
  }
  if (parts.hash) {
    return [false, `URL ${label} tidak boleh memuat fragment.`];
  }
  return [true, ''];
}

export function validateSourceUrl(sourceUrl: string): [boolean, string] {
  return validateConfluenceUrl(sourceUrl, 'sumber');
}

export function validateDestinationUrl(destinationUrl: string): [boolean, string] {
  return validateConfluenceUrl(destinationUrl, 'halaman tujuan');
}

export function requireSameOrigin(req: Request): string | null {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    return 'Cross-origin browser requests are not allowed.';
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      const originUrl = new URL(origin);
      const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
      const originHost = originUrl.host.toLowerCase();
      if (
        (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') ||
        (reqHost && originHost !== reqHost) ||
        (originUrl.pathname !== '' && originUrl.pathname !== '/') ||
        originUrl.search ||
        originUrl.hash ||
        originUrl.username ||
        originUrl.password
      ) {
        return 'Cross-origin browser requests are not allowed.';
      }
    } catch {
      return 'Cross-origin browser requests are not allowed.';
    }
  }
  return null;
}

export function getStatus(
  confluenceAuthState?: Record<string, unknown>,
  secretStoreAvailable = true,
): Record<string, unknown> {
  const settings = getConfluenceSettings();
  const auth = confluenceAuthState || {};
  const selectedDbEngine = (process.env.SOPRUNNER_DB_ENGINE || 'postgresql').trim().toLowerCase();
  let statusHost = 'invalid';
  try {
    statusHost = new URL(settings.baseUrl).hostname.toLowerCase();
  } catch {
    statusHost = 'invalid';
  }
  const credentialsConfigured = Boolean(auth.credentials_configured);
  const importEnabled = credentialsConfigured && settings.baseUrlConfigured;
  return {
    stage: 'E',
    integrations: {
      confluence: {
        host: statusHost,
        auth_method: 'basic',
        base_url_configured: settings.baseUrlConfigured,
        host_allowlist_configured: settings.allowedHosts.size > 0,
        secret_store_available: secretStoreAvailable,
        credentials_configured: credentialsConfigured,
        import_enabled: importEnabled,
        publication_enabled: importEnabled && settings.publicationEnabled,
        destination_input: 'operator_per_run',
      },
      database: {
        engine: selectedDbEngine,
        target_profile_configured: false,
        execution_enabled: false,
        profile_store_available: secretStoreAvailable,
        allowlisted_profile_count: 0,
      },
    },
    controls: {
      ai_enabled: false,
      synthetic_business_data: false,
      public_deployment_enabled: false,
    },
  };
}
