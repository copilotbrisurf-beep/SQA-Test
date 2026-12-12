import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import sql from 'mssql';
import pg from 'pg';
import { KeyringSecretStore, SecretStoreUnavailable } from '../secrets.js';

const { Client } = pg;

export type DbEngine = 'mssql' | 'postgresql' | 'mysql' | 'oracle';

export const PROFILE_INDEX_KEY = 'database.profiles';
export const PROFILE_SECRET_PREFIX = 'database.profile.';
export const ALLOWLIST_FILENAME = 'db-allowlist.json';
export const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const MAX_PROFILES = 20;
export const ALLOWED_DSN_PARAMETERS = new Set([
  'sslmode',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'sslpassword',
  'application_name',
  'channel_binding',
]);

export interface ProfileConnectionConfig {
  engine: DbEngine;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  timeout_sec: number;
  sslmode?: string | null;
  sslrootcert?: string | null;
  encrypt?: boolean;
  trust_server_certificate?: boolean;
}

export class DatabaseProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseProfileError';
  }
}

export function normalizeEngine(raw: unknown): DbEngine {
  const text = String(raw || 'mssql').trim().toLowerCase();
  if (text === 'mssql' || text.includes('sql server') || text === 'sqlserver') return 'mssql';
  if (text === 'postgresql' || text === 'postgres' || text === 'pg') return 'postgresql';
  if (text === 'mysql' || text.includes('mariadb')) return 'mysql';
  if (text === 'oracle') return 'oracle';
  throw new Error('Engine database tidak didukung. Pilih SQL Server, PostgreSQL, MySQL/MariaDB, atau Oracle.');
}

export function defaultPortForEngine(engine: DbEngine): number {
  switch (engine) {
    case 'mssql':
      return 1433;
    case 'postgresql':
      return 5432;
    case 'mysql':
      return 3306;
    case 'oracle':
      return 1521;
  }
}

export function engineDisplayLabel(engine: DbEngine): string {
  switch (engine) {
    case 'mssql':
      return 'SQL Server';
    case 'postgresql':
      return 'PostgreSQL';
    case 'mysql':
      return 'MySQL / MariaDB';
    case 'oracle':
      return 'Oracle Database';
  }
}

export function allowedProfileIds(): Set<string> {
  const raw = process.env.SOPRUNNER_DB_ALLOWED_PROFILE_IDS || '';
  return new Set(
    raw
      .split(',')
      .map((v) => v.trim())
      .filter((v) => PROFILE_ID_PATTERN.test(v)),
  );
}

export function validateProfileId(profileId: string): void {
  if (!PROFILE_ID_PATTERN.test(profileId)) {
    throw new Error('Profile ID harus berupa huruf kecil, angka, tanda hubung, atau garis bawah.');
  }
}

export function slugifyProfileId(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || `db-${Date.now().toString(36).slice(-6)}`;
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (clean === 'localhost' || clean === '::1') {
    return true;
  }
  if (net.isIPv4(clean)) {
    return clean.startsWith('127.');
  }
  if (net.isIPv6(clean)) {
    return clean === '::1' || clean.startsWith('::ffff:127.');
  }
  return false;
}

export function validateDsn(dsn: string): void {
  let parts: URL;
  try {
    parts = new URL(dsn);
  } catch {
    throw new Error('PostgreSQL connection URI is invalid.');
  }
  const scheme = parts.protocol.replace(/:$/, '').toLowerCase();
  const hostname = parts.hostname;
  const dbName = parts.pathname.replace(/^\/+|\/+$/g, '');
  if ((scheme !== 'postgresql' && scheme !== 'postgres') || !hostname || !dbName) {
    throw new Error('Use a PostgreSQL URI with a host and database name.');
  }
  if (parts.hash || !parts.username || !parts.password) {
    throw new Error('PostgreSQL URI must contain user credentials and no fragment.');
  }
  if (parts.port) {
    const port = Number(parts.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('PostgreSQL port is invalid.');
    }
  }
  if (parts.host.includes(',')) {
    throw new Error('Multi-host PostgreSQL URIs are not allowed for an approved profile.');
  }
  const loopback = isLoopbackHost(hostname);
  const seenParams = new Set<string>();
  const sslmodes: string[] = [];
  for (const [key, val] of parts.searchParams.entries()) {
    if (!ALLOWED_DSN_PARAMETERS.has(key) || seenParams.has(key)) {
      throw new Error('PostgreSQL URI contains unsupported or duplicate connection parameters.');
    }
    seenParams.add(key);
    if (key === 'sslmode') {
      sslmodes.push(val);
    }
  }
  if (!loopback && (sslmodes.length !== 1 || sslmodes[0] !== 'verify-full')) {
    throw new Error('Remote PostgreSQL profiles must use sslmode=verify-full.');
  }
}

export function validateConnectionConfig(cfg: ProfileConnectionConfig): void {
  const host = cfg.host.trim();
  const database = cfg.database.trim();
  const username = cfg.username.trim();
  if (!host || !database || !username || !cfg.password) {
    throw new Error('Host/IP, nama database, username, dan password wajib diisi.');
  }
  if (host.includes(',') || /\s/.test(host)) {
    throw new Error('Host/IP Address tidak valid.');
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    throw new Error('Port database harus antara 1 dan 65535.');
  }
  if (!Number.isFinite(cfg.timeout_sec) || cfg.timeout_sec < 1 || cfg.timeout_sec > 300) {
    throw new Error('Timeout harus antara 1 hingga 300 detik.');
  }
}

export function buildPostgresDsn(params: {
  host: string;
  port?: number | null;
  database: string;
  username: string;
  password: string;
  sslmode?: string | null;
  sslrootcert?: string | null;
}): string {
  const cleanHost = params.host.trim();
  const cleanDb = params.database.trim().replace(/^\/+/, '');
  const cleanUser = params.username.trim();
  if (!cleanHost || !cleanDb || !cleanUser || !params.password) {
    throw new Error('Host, nama database, username, dan password wajib diisi.');
  }
  if (cleanHost.includes(',')) {
    throw new Error('Multi-host PostgreSQL tidak diizinkan.');
  }
  if (params.port !== undefined && params.port !== null && (params.port < 1 || params.port > 65535)) {
    throw new Error('Port PostgreSQL harus antara 1 dan 65535.');
  }
  const hostPart = cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost;
  let authority = `${encodeURIComponent(cleanUser)}:${encodeURIComponent(params.password)}@${hostPart}`;
  if (params.port !== undefined && params.port !== null) {
    authority = `${authority}:${params.port}`;
  }
  const queryParts: string[] = [];
  if (params.sslmode && params.sslmode.trim()) {
    queryParts.push(`sslmode=${encodeURIComponent(params.sslmode.trim())}`);
  }
  if (params.sslrootcert && params.sslrootcert.trim()) {
    queryParts.push(`sslrootcert=${encodeURIComponent(params.sslrootcert.trim())}`);
  }
  const query = queryParts.length ? `?${queryParts.join('&')}` : '';
  const dsn = `postgresql://${authority}/${encodeURIComponent(cleanDb)}${query}`;
  validateDsn(dsn);
  return dsn;
}

export function parseStoredSecret(rawSecret: string): ProfileConnectionConfig | null {
  if (!rawSecret) return null;
  if (rawSecret.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawSecret) as Record<string, unknown>;
      const engine = normalizeEngine(parsed.engine);
      const port = Number(parsed.port) || defaultPortForEngine(engine);
      return {
        engine,
        host: String(parsed.host || ''),
        port,
        database: String(parsed.database || ''),
        username: String(parsed.username || ''),
        password: String(parsed.password || ''),
        timeout_sec: Number(parsed.timeout_sec) || 30,
        sslmode: typeof parsed.sslmode === 'string' ? parsed.sslmode : null,
        sslrootcert: typeof parsed.sslrootcert === 'string' ? parsed.sslrootcert : null,
        encrypt: parsed.encrypt !== false,
        trust_server_certificate: parsed.trust_server_certificate !== false,
      };
    } catch {
      return null;
    }
  }
  try {
    const parts = new URL(rawSecret);
    const scheme = parts.protocol.replace(/:$/, '').toLowerCase();
    if (scheme !== 'postgresql' && scheme !== 'postgres') return null;
    return {
      engine: 'postgresql',
      host: parts.hostname,
      port: parts.port ? Number(parts.port) : 5432,
      database: decodeURIComponent(parts.pathname.replace(/^\/+|\/+$/g, '')),
      username: decodeURIComponent(parts.username),
      password: decodeURIComponent(parts.password),
      timeout_sec: 30,
      sslmode: parts.searchParams.get('sslmode'),
      sslrootcert: parts.searchParams.get('sslrootcert'),
    };
  } catch {
    return null;
  }
}

export function safeProfileSummary(rawSecret: string): {
  engine: DbEngine | null;
  engine_label: string | null;
  host: string | null;
  port: number | null;
  database: string | null;
  username: string | null;
  timeout_sec: number;
  sslmode: string | null;
} {
  const cfg = parseStoredSecret(rawSecret);
  if (!cfg) {
    return {
      engine: null,
      engine_label: null,
      host: null,
      port: null,
      database: null,
      username: null,
      timeout_sec: 30,
      sslmode: null,
    };
  }
  return {
    engine: cfg.engine,
    engine_label: engineDisplayLabel(cfg.engine),
    host: cfg.host || null,
    port: cfg.port || null,
    database: cfg.database || null,
    username: cfg.username || null,
    timeout_sec: cfg.timeout_sec || 30,
    sslmode: cfg.sslmode || null,
  };
}

export async function testTcpReachability(host: string, port: number, timeoutMs: number): Promise<number> {
  const started = Date.now();
  return new Promise<number>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timeout (${timeoutMs} ms) menghubungi ${host}:${port}`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(Date.now() - started);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

export async function testDatabaseConfigConnection(
  cfg: ProfileConnectionConfig,
  profileId = 'preview',
): Promise<Record<string, unknown>> {
  validateConnectionConfig(cfg);
  const started = Date.now();
  const timeoutMs = Math.min(Math.max(cfg.timeout_sec, 3), 30) * 1000;

  if (cfg.engine === 'postgresql') {
    const client = new Client({
      host: cfg.host,
      port: cfg.port,
      database: cfg.database,
      user: cfg.username,
      password: cfg.password,
      connectionTimeoutMillis: timeoutMs,
      ssl: cfg.sslmode === 'verify-full' ? { rejectUnauthorized: true } : undefined,
    });
    try {
      await client.connect();
      const res = await client.query<{ v: string; db: string; sc: string }>(
        'SELECT version() AS v, current_database() AS db, current_schema() AS sc',
      );
      const latency = Date.now() - started;
      const row = res.rows[0];
      return {
        ok: true,
        profile_id: profileId,
        engine: cfg.engine,
        latency_ms: latency,
        server_version: row ? String(row.v).slice(0, 160) : 'PostgreSQL',
        database: row ? String(row.db) : cfg.database,
        schema: row ? String(row.sc) : 'public',
      };
    } catch (err) {
      throw new DatabaseProfileError(
        `Koneksi PostgreSQL ke ${cfg.host}:${cfg.port}/${cfg.database} gagal: ${err instanceof Error ? err.message : 'kesalahan jaringan'}`,
      );
    } finally {
      await client.end().catch(() => {});
    }
  }

  if (cfg.engine === 'mssql') {
    const pool = new sql.ConnectionPool({
      server: cfg.host,
      port: cfg.port,
      database: cfg.database,
      user: cfg.username,
      password: cfg.password,
      connectionTimeout: timeoutMs,
      requestTimeout: timeoutMs,
      options: {
        encrypt: cfg.encrypt !== false,
        trustServerCertificate: cfg.trust_server_certificate !== false,
      },
    });
    try {
      await pool.connect();
      const res = await pool.request().query('SELECT @@VERSION AS v, DB_NAME() AS db, SCHEMA_NAME() AS sc');
      const latency = Date.now() - started;
      const row = res.recordset?.[0] as Record<string, unknown> | undefined;
      return {
        ok: true,
        profile_id: profileId,
        engine: cfg.engine,
        latency_ms: latency,
        server_version: row?.v ? String(row.v).split('\n')[0].slice(0, 160) : 'Microsoft SQL Server',
        database: row?.db ? String(row.db) : cfg.database,
        schema: row?.sc ? String(row.sc) : 'dbo',
      };
    } catch (err) {
      throw new DatabaseProfileError(
        `Koneksi SQL Server ke ${cfg.host}:${cfg.port}/${cfg.database} gagal: ${err instanceof Error ? err.message : 'kesalahan jaringan'}`,
      );
    } finally {
      await pool.close().catch(() => {});
    }
  }

  try {
    const latency = await testTcpReachability(cfg.host, cfg.port, timeoutMs);
    return {
      ok: true,
      profile_id: profileId,
      engine: cfg.engine,
      latency_ms: latency,
      server_version: `${engineDisplayLabel(cfg.engine)} (TCP Reachable)`,
      database: cfg.database,
      schema: 'default',
    };
  } catch (err) {
    throw new DatabaseProfileError(
      `Koneksi ${engineDisplayLabel(cfg.engine)} ke ${cfg.host}:${cfg.port} gagal: ${err instanceof Error ? err.message : 'unreachable'}`,
    );
  }
}

export interface ProfileMeta {
  profile_id: string;
  label: string;
}

export class DatabaseProfileStore {
  readonly store: KeyringSecretStore;
  readonly dataDir?: string;

  constructor(store?: KeyringSecretStore, dataDir?: string) {
    try {
      this.store = store || new KeyringSecretStore();
    } catch (err) {
      if (err instanceof SecretStoreUnavailable) {
        throw new DatabaseProfileError('A secure OS keyring is required for database profiles.');
      }
      throw err;
    }
    this.dataDir = dataDir;
  }

  private localAllowlistPath(): string | null {
    if (!this.dataDir) {
      return null;
    }
    return path.resolve(this.dataDir, ALLOWLIST_FILENAME);
  }

  private loadLocalAllowlist(): Set<string> {
    const filePath = this.localAllowlistPath();
    if (!filePath || !fs.existsSync(filePath)) {
      return new Set();
    }
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
      if (!Array.isArray(raw)) {
        return new Set();
      }
      return new Set(
        raw
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => PROFILE_ID_PATTERN.test(item)),
      );
    } catch {
      return new Set();
    }
  }

  private saveLocalAllowlist(profileIds: Set<string>): void {
    const filePath = this.localAllowlistPath();
    if (!filePath) {
      throw new DatabaseProfileError('Local data directory is unavailable for allowlist persistence.');
    }
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(dir, `.allowlist-${process.pid}-${Date.now()}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(Array.from(profileIds).sort()), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  allowlistedIds(): Set<string> {
    const merged = new Set(allowedProfileIds());
    for (const id of this.loadLocalAllowlist()) {
      merged.add(id);
    }
    return merged;
  }

  listProfiles(): ProfileMeta[] {
    const raw = this.store.get(PROFILE_INDEX_KEY);
    if (!raw) {
      return [];
    }
    let values: unknown;
    try {
      values = JSON.parse(raw);
    } catch {
      throw new DatabaseProfileError('Stored database profile index is invalid.');
    }
    if (!Array.isArray(values)) {
      throw new DatabaseProfileError('Stored database profile index is invalid.');
    }
    const profiles: ProfileMeta[] = [];
    for (const item of values.slice(0, MAX_PROFILES)) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).profile_id === 'string' &&
        PROFILE_ID_PATTERN.test((item as Record<string, unknown>).profile_id as string) &&
        typeof (item as Record<string, unknown>).label === 'string'
      ) {
        profiles.push({
          profile_id: (item as Record<string, unknown>).profile_id as string,
          label: ((item as Record<string, unknown>).label as string).slice(0, 100),
        });
      }
    }
    return profiles;
  }

  allowedProfiles(): Array<ProfileMeta & { authorized: boolean }> {
    const allowed = this.allowlistedIds();
    return this.listProfiles()
      .filter((p) => allowed.has(p.profile_id))
      .map((p) => ({ ...p, authorized: true }));
  }

  listProfilesWithStatus(): Array<Record<string, unknown>> {
    const envAllowed = allowedProfileIds();
    const localAllowed = this.loadLocalAllowlist();
    return this.listProfiles().map((profile) => {
      const pid = profile.profile_id;
      const secret = this.store.get(PROFILE_SECRET_PREFIX + pid);
      const summary = secret
        ? safeProfileSummary(secret)
        : {
            engine: null,
            engine_label: null,
            host: null,
            port: null,
            database: null,
            username: null,
            timeout_sec: 30,
            sslmode: null,
          };
      return {
        profile_id: pid,
        label: profile.label,
        allowlisted: envAllowed.has(pid) || localAllowed.has(pid),
        allowlisted_by_env: envAllowed.has(pid),
        has_secret: Boolean(secret),
        ...summary,
      };
    });
  }

  setProfileAllowed(profileId: string, allowed: boolean): string[] {
    validateProfileId(profileId);
    const existingIds = new Set(this.listProfiles().map((p) => p.profile_id));
    if (!existingIds.has(profileId)) {
      throw new DatabaseProfileError('Profil database tidak ditemukan di OS keyring.');
    }
    const current = new Set(this.loadLocalAllowlist());
    if (allowed) {
      current.add(profileId);
    } else {
      current.delete(profileId);
    }
    this.saveLocalAllowlist(current);
    return Array.from(current).sort();
  }

  getDsn(profileId: string): string {
    validateProfileId(profileId);
    if (!this.allowlistedIds().has(profileId)) {
      throw new DatabaseProfileError('The selected database profile is not on the operator allowlist.');
    }
    return this.readValidDsn(profileId);
  }

  getConnectionConfig(profileId: string, requireAllowlist = true): ProfileConnectionConfig {
    validateProfileId(profileId);
    if (requireAllowlist && !this.allowlistedIds().has(profileId)) {
      throw new DatabaseProfileError('Profil database yang dipilih belum diaktifkan pada allowlist operator.');
    }
    const raw = this.store.get(PROFILE_SECRET_PREFIX + profileId);
    if (!raw) {
      throw new DatabaseProfileError('Profil database tidak ditemukan di OS keyring.');
    }
    const cfg = parseStoredSecret(raw);
    if (!cfg) {
      throw new DatabaseProfileError('Konfigurasi profil database di keyring tidak valid.');
    }
    validateConnectionConfig(cfg);
    return cfg;
  }

  getExistingPassword(profileId: string): string | null {
    try {
      const raw = this.store.get(PROFILE_SECRET_PREFIX + profileId);
      if (!raw) return null;
      return parseStoredSecret(raw)?.password || null;
    } catch {
      return null;
    }
  }

  findProfileForTarget(ipAddress?: string | null, database?: string | null): {
    profile_id: string;
    label: string;
    config: ProfileConnectionConfig;
  } | null {
    const allowed = this.allowlistedIds();
    const candidates = this.listProfiles().filter((p) => allowed.has(p.profile_id));
    const cleanIp = (ipAddress || '').trim().toLowerCase();
    const cleanDb = (database || '').trim().toLowerCase();

    const parsed = candidates
      .map((p) => {
        try {
          return { ...p, config: this.getConnectionConfig(p.profile_id, false) };
        } catch {
          return null;
        }
      })
      .filter((item): item is { profile_id: string; label: string; config: ProfileConnectionConfig } => item !== null);

    if (cleanIp && cleanDb && cleanDb !== 'default') {
      const exact = parsed.find(
        (item) => item.config.host.toLowerCase() === cleanIp && item.config.database.toLowerCase() === cleanDb,
      );
      if (exact) return exact;
    }
    if (cleanDb && cleanDb !== 'default') {
      const byDb = parsed.find((item) => item.config.database.toLowerCase() === cleanDb);
      if (byDb) return byDb;
    }
    if (cleanIp) {
      const byIp = parsed.find((item) => item.config.host.toLowerCase() === cleanIp);
      if (byIp) return byIp;
    }
    return parsed[0] || null;
  }

  private readValidDsn(profileId: string): string {
    const dsn = this.store.get(PROFILE_SECRET_PREFIX + profileId);
    if (!dsn) {
      throw new DatabaseProfileError('The approved database profile is not present in the OS keyring.');
    }
    try {
      validateDsn(dsn);
    } catch {
      throw new DatabaseProfileError('The stored PostgreSQL profile is invalid.');
    }
    return dsn;
  }

  async testConnection(profileId: string): Promise<Record<string, unknown>> {
    validateProfileId(profileId);
    const cfg = this.getConnectionConfig(profileId, false);
    return testDatabaseConfigConnection(cfg, profileId);
  }

  saveProfile(profileId: string, label: string, dsn: string): void {
    validateProfileId(profileId);
    const normalizedLabel = label.trim().replace(/\s+/g, ' ');
    if (!normalizedLabel || normalizedLabel.length > 100) {
      throw new Error('Profile label must contain 1 to 100 characters.');
    }
    validateDsn(dsn);
    const profiles = this.listProfiles();
    const existing = new Set(profiles.map((p) => p.profile_id));
    if (!existing.has(profileId) && existing.size >= MAX_PROFILES) {
      throw new Error('The maximum number of local database profiles has been reached.');
    }
    this.store.set(PROFILE_SECRET_PREFIX + profileId, dsn);
    const updated = profiles.filter((p) => p.profile_id !== profileId);
    updated.push({ profile_id: profileId, label: normalizedLabel });
    this.store.set(PROFILE_INDEX_KEY, JSON.stringify(updated));
  }

  saveProfileConfig(profileId: string, label: string, cfg: ProfileConnectionConfig): void {
    validateProfileId(profileId);
    const normalizedLabel = label.trim().replace(/\s+/g, ' ');
    if (!normalizedLabel || normalizedLabel.length > 100) {
      throw new Error('Nama koneksi harus berisi 1 hingga 100 karakter.');
    }
    validateConnectionConfig(cfg);
    const profiles = this.listProfiles();
    const existing = new Set(profiles.map((p) => p.profile_id));
    if (!existing.has(profileId) && existing.size >= MAX_PROFILES) {
      throw new Error('Jumlah maksimal profil database lokal telah tercapai.');
    }
    const secretValue =
      cfg.engine === 'postgresql' && !isLoopbackHost(cfg.host) && cfg.sslmode === 'verify-full'
        ? buildPostgresDsn({
            host: cfg.host,
            port: cfg.port,
            database: cfg.database,
            username: cfg.username,
            password: cfg.password,
            sslmode: cfg.sslmode,
            sslrootcert: cfg.sslrootcert,
          })
        : JSON.stringify(cfg);

    this.store.set(PROFILE_SECRET_PREFIX + profileId, secretValue);
    const updated = profiles.filter((p) => p.profile_id !== profileId);
    updated.push({ profile_id: profileId, label: normalizedLabel });
    this.store.set(PROFILE_INDEX_KEY, JSON.stringify(updated));
  }

  deleteProfile(profileId: string): void {
    validateProfileId(profileId);
    const profiles = this.listProfiles().filter((p) => p.profile_id !== profileId);
    this.store.delete(PROFILE_SECRET_PREFIX + profileId);
    this.store.set(PROFILE_INDEX_KEY, JSON.stringify(profiles));
    if (this.dataDir) {
      const current = new Set(this.loadLocalAllowlist());
      if (current.has(profileId)) {
        current.delete(profileId);
        this.saveLocalAllowlist(current);
      }
    }
  }
}
