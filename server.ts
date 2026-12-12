import path from 'node:path';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { AuthError, OperatorAuthStore, SessionManager, type SessionPayload } from './src/auth.js';
import {
  getConfluenceSettings,
  getStatus,
  requireSameOrigin,
  saveRuntimeConfluenceConfig,
  validateSourceUrl,
} from './src/config.js';
import {
  DatabaseProfileError,
  DatabaseProfileStore,
  defaultPortForEngine,
  normalizeEngine,
  slugifyProfileId,
  testDatabaseConfigConnection,
} from './src/database/profiles.js';
import {
  exploreDatabaseObject,
  exploreDatabaseProfile,
  exploreIndexDetail,
  exploreProcedureDefinition,
  exploreTableRows,
  type ExplorerObjectKind,
} from './src/database/explorer.js';
import { DataCaptureError } from './src/evidence/capture.js';
import { EvidenceReportError, renderMarkdown } from './src/evidence/report.js';
import { createExecutionPlan, ExecutionPlanError, loadExecutionPlan } from './src/execution/plans.js';
import { executeSopQuery, executeSopItem } from './src/execution/sopItemRunner.js';
import { ExecutionManager, ExecutionRunError } from './src/execution/worker.js';
import { ConfluenceIntegrationError, importPreview, uploadEvidencePng, verifyConfluenceCredentials } from './src/integrations/confluence.js';
import { loadRunReport, PublicationError, publishEvidence } from './src/integrations/publisher.js';
import { KeyringSecretStore, SecretStoreUnavailable } from './src/secrets.js';
import { RULE_SET_VERSION } from './src/sop/sqlImport.js';
import { loadReview, loadSnapshot, saveReview } from './src/storage/files.js';

const ROOT = process.cwd();
const STATIC_DIR = path.join(ROOT, 'static');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number.parseInt(process.env.PORT || '3000', 10) || 3000;

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '6mb' }));
app.use(cookieParser());

app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  next();
});

app.use('/static', express.static(STATIC_DIR));
app.use('/vendor/html-to-image', express.static(path.join(ROOT, 'node_modules', 'html-to-image', 'es'), { extensions: ['js'] }));

const sessionManager = new SessionManager();
let executionManager: ExecutionManager | null = null;

function getExecutionManager(requireProfiles = true): ExecutionManager {
  let profileStore: DatabaseProfileStore | null = null;
  if (requireProfiles || executionManager === null) {
    try {
      profileStore = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    } catch (err) {
      if (requireProfiles) {
        throw err;
      }
    }
  }
  if (executionManager === null) {
    executionManager = new ExecutionManager(getConfluenceSettings().dataDir, profileStore);
  } else if (requireProfiles && executionManager.profileStore === null) {
    executionManager.profileStore = profileStore;
  }
  return executionManager;
}

function requireSession(req: Request, res: Response): SessionPayload | null {
  const session = sessionManager.getSession(req);
  if (!session) {
    res.status(401).json({ detail: 'Sesi login operator diperlukan untuk mengakses pengaturan ini.' });
    return null;
  }
  return session;
}

function checkSameOrigin(req: Request, res: Response): boolean {
  const err = requireSameOrigin(req);
  if (err) {
    res.status(403).json({ detail: err });
    return false;
  }
  return true;
}

function applyConfluenceUpdates(params: {
  base_url?: string | null;
  allowed_hosts?: string | null;
  allow_publication?: boolean | null;
  email?: string | null;
  password?: string | null;
}): void {
  const current = getConfluenceSettings();
  if (params.base_url || params.allowed_hosts || params.allow_publication !== undefined && params.allow_publication !== null) {
    const nextBase = (params.base_url || current.baseUrl).trim().replace(/\/+$/, '');
    const nextHosts = params.allowed_hosts
      ? params.allowed_hosts
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : Array.from(current.allowedHosts).sort();
    const nextPub =
      params.allow_publication === undefined || params.allow_publication === null
        ? current.allowPublication
        : Boolean(params.allow_publication);
    saveRuntimeConfluenceConfig({
      baseUrl: nextBase,
      allowedHosts: nextHosts,
      allowPublication: nextPub,
      dataDir: current.dataDir,
    });
  }
  const hasEmail = Boolean(params.email && params.email.trim());
  const hasPass = Boolean(params.password);
  if ((hasEmail && !hasPass) || (hasPass && !hasEmail)) {
    throw new Error('Email dan password Confluence harus diisi berpasangan.');
  }
  if (hasEmail && hasPass) {
    new KeyringSecretStore().saveCredentials(params.email!, params.password!);
  }
}

app.get('/', (_req, res) => {
  res.sendFile(path.join(STATIC_DIR, 'home.html'));
});

app.get('/sop', (_req, res) => {
  res.sendFile(path.join(STATIC_DIR, 'index.html'));
});

app.get('/login', (_req, res) => {
  res.sendFile(path.join(STATIC_DIR, 'login.html'));
});

app.get('/database', (_req, res) => {
  res.sendFile(path.join(STATIC_DIR, 'database.html'));
});

app.get('/manus-routes.json', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'manus-routes.json'));
});

app.get('/healthz', (_req, res) => {
  res.json({ status: 'ok' });
});

app.get('/api/status', (_req, res) => {
  const secretStoreAvailable = KeyringSecretStore.isAvailable();
  let authorizationState: Record<string, unknown> = {};
  let databaseProfiles: Array<{ profile_id: string; label: string; authorized: boolean }> = [];
  let databaseProfileError = false;

  if (secretStoreAvailable) {
    try {
      const store = new KeyringSecretStore();
      const credentials = store.getCredentials();
      authorizationState = {
        credentials_configured: credentials !== null,
        account: credentials ? credentials.email : null,
      };
    } catch {
      authorizationState = {};
    }
    try {
      databaseProfiles = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir).allowedProfiles();
    } catch {
      databaseProfileError = true;
    }
  }

  const status = getStatus(authorizationState, secretStoreAvailable);
  const integrations = status.integrations as Record<string, Record<string, unknown>>;
  const dbStatus = integrations.database;
  dbStatus.profile_store_available = secretStoreAvailable && !databaseProfileError;
  dbStatus.allowlisted_profile_count = databaseProfiles.length;
  dbStatus.target_profile_configured = databaseProfiles.length > 0;
  dbStatus.execution_enabled = databaseProfiles.length > 0;
  dbStatus.profile_store_error = databaseProfileError;
  res.json(status);
});

app.get('/api/auth/session', (req, res) => {
  const secretAvailable = KeyringSecretStore.isAvailable();
  let operatorConfigured = false;
  let confluenceConfigured = false;
  let confluenceAccount: string | null = null;
  if (secretAvailable) {
    try {
      operatorConfigured = new OperatorAuthStore().isConfigured();
      const creds = new KeyringSecretStore().getCredentials();
      confluenceConfigured = creds !== null;
      confluenceAccount = creds ? creds.email : null;
    } catch {
      // ignore
    }
  }
  const session = sessionManager.getSession(req);
  const authenticated = session !== null;
  const settings = getConfluenceSettings();
  res.json({
    authenticated,
    username: authenticated ? session.sub : null,
    auth_method: authenticated ? session.method : null,
    operator_configured: operatorConfigured,
    secret_store_available: secretAvailable,
    confluence_configured: confluenceConfigured,
    confluence_account: authenticated ? confluenceAccount : null,
    confluence: {
      base_url: settings.baseUrl,
      allowed_hosts: Array.from(settings.allowedHosts).sort(),
      allow_publication: authenticated ? settings.allowPublication : false,
    },
  });
});

app.post('/api/auth/setup', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  const username = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username.trim() || password.length < 8 || password.length > 256) {
    res.status(422).json({ detail: 'Username dan password (minimal 8 karakter) wajib diisi.' });
    return;
  }
  try {
    const authStore = new OperatorAuthStore();
    if (authStore.isConfigured()) {
      res.status(409).json({ detail: 'Akun operator lokal sudah dikonfigurasi.' });
      return;
    }
    const cleanUsername = authStore.setupOperator(username, password);
    const confBase = typeof body.confluence_base_url === 'string' ? body.confluence_base_url : null;
    const confHosts = typeof body.confluence_allowed_hosts === 'string' ? body.confluence_allowed_hosts : null;
    const allowPub = Boolean(body.allow_publication);
    applyConfluenceUpdates({
      base_url: confBase,
      allowed_hosts: confHosts,
      allow_publication: confBase || allowPub ? allowPub : null,
      email: typeof body.confluence_email === 'string' ? body.confluence_email : null,
      password: typeof body.confluence_password === 'string' ? body.confluence_password : null,
    });
    const sessionToken = sessionManager.setSessionCookie(req, res, cleanUsername, 'operator');
    res.json({
      authenticated: true,
      username: cleanUsername,
      auth_method: 'operator',
      session_token: sessionToken,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(err.message.includes('sudah') ? 409 : 503).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Setup gagal.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  const mode = body.mode === 'confluence' ? 'confluence' : 'operator';
  const username = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username.trim() || !password) {
    res.status(422).json({ detail: 'Username dan password wajib diisi.' });
    return;
  }
  try {
    const authStore = new OperatorAuthStore();
    let authedUser: string | null;
    if (mode === 'confluence') {
      if (!authStore.isConfigured()) {
        res.status(400).json({ detail: 'Lakukan setup operator awal terlebih dahulu.' });
        return;
      }
      authedUser = authStore.verifyConfluenceLogin(username, password);
      if (!authedUser) {
        res.status(401).json({ detail: 'Email atau password Confluence tidak cocok dengan kredensial keyring.' });
        return;
      }
    } else {
      if (!authStore.isConfigured()) {
        authedUser = authStore.setupOperator(username, password);
      } else {
        authedUser = authStore.verifyOperator(username, password);
        if (!authedUser) {
          const check = await verifyConfluenceCredentials(getConfluenceSettings(), username, password);
          if (check === 'ok') {
            authedUser = authStore.replaceOperator(username, password);
          } else if (check === 'unauthorized') {
            res.status(401).json({ detail: 'Personal Number atau Password ditolak oleh Confluence.' });
            return;
          } else if (check === 'sso_redirect') {
            res.status(401).json({
              detail: 'Confluence mengarahkan ke SSO (tidak menerima Basic Auth langsung), dan password tidak cocok dengan akun lokal.',
            });
            return;
          } else {
            res.status(401).json({
              detail: 'Personal Number atau Password tidak cocok dengan akun lokal, dan https://confluence.bri.co.id/ tidak dapat dijangkau dari server runtime ini.',
            });
            return;
          }
        }
      }
      const confEmail = typeof body.confluence_email === 'string' && body.confluence_email.trim()
        ? body.confluence_email.trim()
        : username.trim();
      const confPass = typeof body.confluence_password === 'string' && body.confluence_password
        ? body.confluence_password
        : password;
      applyConfluenceUpdates({
        base_url: typeof body.confluence_base_url === 'string' ? body.confluence_base_url : null,
        allowed_hosts: typeof body.confluence_allowed_hosts === 'string' ? body.confluence_allowed_hosts : null,
        allow_publication: typeof body.allow_publication === 'boolean' ? body.allow_publication : null,
        email: confEmail,
        password: confPass,
      });
    }
    const sessionToken = sessionManager.setSessionCookie(req, res, authedUser, mode);
    res.json({
      authenticated: true,
      username: authedUser,
      auth_method: mode,
      confluence_configured: true,
      confluence_base_url: getConfluenceSettings().baseUrl,
      session_token: sessionToken,
    });
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(503).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Login gagal.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  sessionManager.revokeSession(req, res);
  res.json({ authenticated: false });
});

app.post('/api/auth/confluence', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  try {
    applyConfluenceUpdates({
      base_url: typeof body.base_url === 'string' ? body.base_url : null,
      allowed_hosts: typeof body.allowed_hosts === 'string' ? body.allowed_hosts : null,
      allow_publication: Boolean(body.allow_publication),
      email: typeof body.email === 'string' ? body.email : null,
      password: typeof body.password === 'string' ? body.password : null,
    });
    const settings = getConfluenceSettings();
    const creds = new KeyringSecretStore().getCredentials();
    res.json({
      base_url: settings.baseUrl,
      allowed_hosts: Array.from(settings.allowedHosts).sort(),
      allow_publication: settings.allowPublication,
      credentials_configured: creds !== null,
      account: creds ? creds.email : null,
    });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal menyimpan pengaturan.' });
  }
});

app.delete('/api/auth/confluence', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  try {
    new KeyringSecretStore().clearCredentials();
    res.json({ credentials_configured: false });
  } catch (err) {
    if (err instanceof SecretStoreUnavailable) {
      res.status(503).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Gagal menghapus kredensial.' });
  }
});

app.post('/api/auth/password', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  const currentPassword = typeof body.current_password === 'string' ? body.current_password : '';
  const newPassword = typeof body.new_password === 'string' ? body.new_password : '';
  try {
    new OperatorAuthStore().updatePassword(currentPassword, newPassword);
    res.json({ updated: true });
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal memperbarui password.' });
  }
});

app.post('/api/imports/preview', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  const sourceUrl = typeof body.source_url === 'string' ? body.source_url : '';
  const attachmentId = typeof body.attachment_id === 'string' ? body.attachment_id : null;
  if (!sourceUrl.trim()) {
    res.status(422).json({ detail: 'URL Confluence wajib diisi.' });
    return;
  }
  const [allowed, reason] = validateSourceUrl(sourceUrl);
  if (!allowed) {
    res.status(400).json({ detail: reason });
    return;
  }
  try {
    const preview = await importPreview(sourceUrl, {
      attachmentId,
      settings: getConfluenceSettings(),
    });
    res.json(preview);
  } catch (err) {
    if (err instanceof ConfluenceIntegrationError) {
      res.status(400).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Import gagal.' });
  }
});

app.get('/api/imports/snapshots/:snapshotId', (req, res) => {
  const settings = getConfluenceSettings();
  try {
    res.json({
      ...loadSnapshot(req.params.snapshotId, settings.dataDir),
      current_rule_set_version: RULE_SET_VERSION,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      res.status(404).json({ detail: 'Snapshot not found.' });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Invalid snapshot.' });
  }
});

app.post('/api/imports/snapshots/:snapshotId/review', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const settings = getConfluenceSettings();
  const body = (req.body || {}) as Record<string, unknown>;
  const decisions = Array.isArray(body.decisions) ? body.decisions : [];
  if (decisions.length === 0 || decisions.length > 2000) {
    res.status(422).json({ detail: 'Keputusan review tidak valid.' });
    return;
  }
  try {
    const snapshot = loadSnapshot(req.params.snapshotId, settings.dataDir);
    const review = saveReview(
      req.params.snapshotId,
      snapshot,
      decisions as Array<{ statement_id?: unknown; stage?: unknown; is_assertion?: unknown }>,
      settings.dataDir,
    );
    res.json(review);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      res.status(404).json({ detail: 'Snapshot not found.' });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Review tidak dapat disimpan.' });
  }
});

app.get('/api/imports/reviews/:reviewId', (req, res) => {
  try {
    res.json(loadReview(req.params.reviewId, getConfluenceSettings().dataDir));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      res.status(404).json({ detail: 'Review record not found.' });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Invalid review.' });
  }
});

app.get('/api/database/profiles', (_req, res) => {
  try {
    const profiles = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir).allowedProfiles();
    res.json({ profiles });
  } catch (err) {
    res.status(503).json({ detail: err instanceof Error ? err.message : 'Database profiles unavailable.' });
  }
});

app.get('/api/database/profiles/manage', (req, res) => {
  if (!requireSession(req, res)) return;
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    res.json({ profiles: store.listProfilesWithStatus() });
  } catch (err) {
    res.status(503).json({ detail: err instanceof Error ? err.message : 'Database profiles unavailable.' });
  }
});

app.post('/api/database/profiles/manage', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    const engine = normalizeEngine(body.engine || 'mssql');
    const label = String(body.label || '').trim();
    const profileId = String(body.profile_id || '').trim() || slugifyProfileId(label);
    const portNum =
      typeof body.port === 'number' && Number.isFinite(body.port)
        ? body.port
        : Number.parseInt(String(body.port || ''), 10) || defaultPortForEngine(engine);
    const timeoutNum =
      typeof body.timeout_sec === 'number' && Number.isFinite(body.timeout_sec)
        ? body.timeout_sec
        : Number.parseInt(String(body.timeout_sec || ''), 10) || 30;
    const rawPassword = typeof body.password === 'string' ? body.password : '';
    const password = rawPassword || store.getExistingPassword(profileId) || '';

    store.saveProfileConfig(profileId, label || profileId, {
      engine,
      host: String(body.host || ''),
      port: portNum,
      database: String(body.database || ''),
      username: String(body.username || ''),
      password,
      timeout_sec: timeoutNum,
      sslmode: typeof body.sslmode === 'string' && body.sslmode.trim() ? body.sslmode.trim() : null,
      sslrootcert: typeof body.sslrootcert === 'string' && body.sslrootcert.trim() ? body.sslrootcert.trim() : null,
      encrypt: body.encrypt !== false,
      trust_server_certificate: body.trust_server_certificate !== false,
    });
    store.setProfileAllowed(profileId, body.allowlisted !== false);
    res.json({ profile_id: profileId, profiles: store.listProfilesWithStatus() });
  } catch (err) {
    if (err instanceof DatabaseProfileError) {
      res.status(503).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal menyimpan profil.' });
  }
});

app.post('/api/database/profiles/test-config', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    const engine = normalizeEngine(body.engine || 'mssql');
    const profileId = typeof body.profile_id === 'string' ? body.profile_id.trim() : '';
    const portNum =
      typeof body.port === 'number' && Number.isFinite(body.port)
        ? body.port
        : Number.parseInt(String(body.port || ''), 10) || defaultPortForEngine(engine);
    const timeoutNum =
      typeof body.timeout_sec === 'number' && Number.isFinite(body.timeout_sec)
        ? body.timeout_sec
        : Number.parseInt(String(body.timeout_sec || ''), 10) || 30;
    const rawPassword = typeof body.password === 'string' ? body.password : '';
    const password = rawPassword || (profileId ? store.getExistingPassword(profileId) || '' : '');

    const result = await testDatabaseConfigConnection(
      {
        engine,
        host: String(body.host || ''),
        port: portNum,
        database: String(body.database || ''),
        username: String(body.username || ''),
        password,
        timeout_sec: timeoutNum,
        sslmode: typeof body.sslmode === 'string' && body.sslmode.trim() ? body.sslmode.trim() : null,
      },
      profileId || 'preview',
    );
    res.json(result);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Koneksi gagal.' });
  }
});

app.post('/api/database/profiles/:profileId/allowlist', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    store.setProfileAllowed(req.params.profileId, Boolean(body.allowed));
    res.json({ profiles: store.listProfilesWithStatus() });
  } catch (err) {
    if (err instanceof DatabaseProfileError) {
      res.status(err.message.includes('tidak ditemukan') ? 404 : 503).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal mengubah allowlist.' });
  }
});

app.post('/api/database/profiles/:profileId/test', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    const result = await store.testConnection(req.params.profileId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Koneksi gagal.' });
  }
});

app.get('/api/database/profiles/:profileId/explore', async (req, res) => {
  if (!requireSession(req, res)) return;
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    const database = typeof req.query.database === 'string' ? req.query.database : undefined;
    const overview = await exploreDatabaseProfile(store, req.params.profileId, database);
    res.json(overview);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal membaca metadata database.' });
  }
});

app.get('/api/database/profiles/:profileId/table', async (req, res) => {
  if (!requireSession(req, res)) return;
  const schema = typeof req.query.schema === 'string' ? req.query.schema : 'dbo';
  const name = typeof req.query.name === 'string' ? req.query.name : '';
  const database = typeof req.query.database === 'string' ? req.query.database : undefined;
  const offsetQuery = req.query.offset;
  const offset = offsetQuery === undefined
    ? 0
    : typeof offsetQuery === 'string' && /^\d+$/.test(offsetQuery)
      ? Number(offsetQuery)
      : Number.NaN;
  if (!name) {
    res.status(422).json({ detail: 'Nama tabel wajib diisi.' });
    return;
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483647) {
    res.status(422).json({ detail: 'Offset halaman tabel tidak valid.' });
    return;
  }
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    const data = await exploreTableRows(store, req.params.profileId, schema, name, database, offset);
    res.json(data);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal membaca isi tabel.' });
  }
});

app.get('/api/database/profiles/:profileId/procedure', async (req, res) => {
  if (!requireSession(req, res)) return;
  const schema = typeof req.query.schema === 'string' ? req.query.schema : 'dbo';
  const name = typeof req.query.name === 'string' ? req.query.name : '';
  const database = typeof req.query.database === 'string' ? req.query.database : undefined;
  if (!name) {
    res.status(422).json({ detail: 'Nama store procedure wajib diisi.' });
    return;
  }
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    const data = await exploreProcedureDefinition(store, req.params.profileId, schema, name, database);
    res.json(data);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal membaca Store Procedure.' });
  }
});

app.get('/api/database/profiles/:profileId/index', async (req, res) => {
  if (!requireSession(req, res)) return;
  const name = typeof req.query.name === 'string' ? req.query.name : '';
  const table = typeof req.query.table === 'string' ? req.query.table : undefined;
  const database = typeof req.query.database === 'string' ? req.query.database : undefined;
  if (!name) {
    res.status(422).json({ detail: 'Nama index wajib diisi.' });
    return;
  }
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    const data = await exploreIndexDetail(store, req.params.profileId, name, table, database);
    res.json(data);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal membaca definisi Index.' });
  }
});

app.get('/api/database/profiles/:profileId/object', async (req, res) => {
  if (!requireSession(req, res)) return;
  const allowedKinds: ExplorerObjectKind[] = [
    'external_table',
    'function',
    'sequence',
    'synonym',
    'trigger',
    'database_trigger',
    'data_type',
    'view',
  ];
  const kind = allowedKinds.find((candidate) => candidate === req.query.kind) || null;
  const database = typeof req.query.database === 'string' ? req.query.database : '';
  const schema = typeof req.query.schema === 'string' ? req.query.schema : '';
  const name = typeof req.query.name === 'string' ? req.query.name : '';
  if (!kind || !database || !name) {
    res.status(422).json({ detail: 'Tipe, database, dan nama objek wajib diisi.' });
    return;
  }
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    const data = await exploreDatabaseObject(store, req.params.profileId, database, schema, name, kind);
    res.json(data);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal membaca objek database.' });
  }
});

app.post('/api/sop/execute-item', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const session = requireSession(req, res);
  if (!session) return;
  const body = (req.body || {}) as Record<string, unknown>;
  try {
    const settings = getConfluenceSettings();
    const profileStore = new DatabaseProfileStore(undefined, settings.dataDir);
    const result = await executeSopItem({
      dataDir: settings.dataDir,
      profileStore,
      executedBy: session.sub,
      snapshotId: typeof body.snapshot_id === 'string' ? body.snapshot_id : null,
      itemId: String(body.item_id || 'sop-item'),
      profileId: typeof body.profile_id === 'string' && body.profile_id.trim() ? body.profile_id.trim() : null,
      ipAddress: typeof body.ip_address === 'string' ? body.ip_address : null,
      database: typeof body.database === 'string' ? body.database : null,
      objectName: String(body.object_name || 'SOP_Object'),
      category: String(body.category || 'Perubahan Data'),
      scriptExecute: String(body.script_execute || ''),
      scriptCheck: String(body.script_check || ''),
    });
    res.json(result);
  } catch (err) {
    if (err instanceof DatabaseProfileError) {
      res.status(400).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Eksekusi item SOP gagal.' });
  }
});

app.post('/api/sop/execute-query', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  try {
    const settings = getConfluenceSettings();
    const profileStore = new DatabaseProfileStore(undefined, settings.dataDir);
    const result = await executeSopQuery({
      profileStore,
      profileId: typeof body.profile_id === 'string' && body.profile_id.trim() ? body.profile_id.trim() : null,
      ipAddress: typeof body.ip_address === 'string' ? body.ip_address : null,
      database: typeof body.database === 'string' ? body.database : null,
      query: typeof body.query === 'string' ? body.query : '',
    });
    res.json(result);
  } catch (err) {
    if (err instanceof DatabaseProfileError) {
      res.status(400).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Eksekusi query gagal.' });
  }
});

app.post('/api/sop/evidence-png', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  const destinationUrl = typeof body.destination_url === 'string' ? body.destination_url.trim() : '';
  const filename = typeof body.filename === 'string' ? body.filename.trim() : 'sop-evidence.png';
  const dataUrl = typeof body.data_url === 'string' ? body.data_url : '';

  if (!destinationUrl) {
    res.status(422).json({ detail: 'Link Confluence Target (Evidence) wajib diisi untuk unggah PNG.' });
    return;
  }
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) {
    res.status(422).json({ detail: 'Format data gambar PNG tidak valid.' });
    return;
  }
  try {
    const pngBuffer = Buffer.from(match[1], 'base64');
    const uploaded = await uploadEvidencePng({
      destinationUrl,
      filename,
      pngBuffer,
      comment: typeof body.comment === 'string' ? body.comment : undefined,
      settings: getConfluenceSettings(),
    });
    res.json(uploaded);
  } catch (err) {
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal mengunggah PNG evidence ke Confluence.' });
  }
});

app.delete('/api/database/profiles/:profileId', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  if (!requireSession(req, res)) return;
  try {
    const store = new DatabaseProfileStore(undefined, getConfluenceSettings().dataDir);
    store.deleteProfile(req.params.profileId);
    res.json({ profiles: store.listProfilesWithStatus() });
  } catch (err) {
    if (err instanceof DatabaseProfileError) {
      res.status(503).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Gagal menghapus profil.' });
  }
});

app.post('/api/execution/plans', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const settings = getConfluenceSettings();
  const body = (req.body || {}) as Record<string, unknown>;
  try {
    const manager = getExecutionManager(true);
    if (!manager.profileStore) {
      res.status(503).json({ detail: 'A secure database profile store is unavailable.' });
      return;
    }
    const plan = createExecutionPlan({
      snapshotId: String(body.snapshot_id || ''),
      reviewId: String(body.review_id || ''),
      profileId: String(body.profile_id || ''),
      schemas: Array.isArray(body.schemas) ? (body.schemas as string[]) : [],
      approvalConfirmed: Boolean(body.approval_confirmed),
      recoveryAcknowledged: Boolean(body.recovery_acknowledged),
      dataDir: settings.dataDir,
      profileStore: manager.profileStore,
      captureQueries: Array.isArray(body.capture_queries)
        ? (body.capture_queries as Array<Record<string, unknown>>)
        : [],
      captureParameterSink: (planId, values) => manager.storeCaptureParameters(planId, values),
    });
    res.json(plan);
  } catch (err) {
    if (err instanceof DatabaseProfileError) {
      res.status(403).json({ detail: err.message });
      return;
    }
    if (err instanceof ExecutionPlanError || err instanceof DataCaptureError || err instanceof ExecutionRunError) {
      res.status(400).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Could not persist the immutable execution plan.' });
  }
});

app.get('/api/execution/plans/:planId', (req, res) => {
  try {
    res.json(loadExecutionPlan(req.params.planId, getConfluenceSettings().dataDir));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      res.status(404).json({ detail: 'Execution plan not found.' });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Invalid execution plan.' });
  }
});

app.post('/api/execution/runs', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  if (!body.confirm_execution) {
    res.status(400).json({ detail: 'Explicit confirmation is required to execute the approved plan.' });
    return;
  }
  try {
    const result = getExecutionManager(true).start(String(body.plan_id || ''));
    res.json(result);
  } catch (err) {
    if (err instanceof ExecutionRunError) {
      res.status(409).json({ detail: err.message });
      return;
    }
    if (err instanceof DatabaseProfileError) {
      res.status(503).json({ detail: err.message });
      return;
    }
    res.status(500).json({ detail: 'Could not persist the local execution record.' });
  }
});

app.get('/api/execution/runs/:runId', (req, res) => {
  try {
    res.json(getExecutionManager(false).status(req.params.runId));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      res.status(404).json({ detail: 'Execution record not found.' });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Invalid execution status.' });
  }
});

app.get('/api/execution/runs/:runId/evidence', (req, res) => {
  try {
    res.json(getExecutionManager(false).evidence(req.params.runId));
  } catch (err) {
    res.status(404).json({ detail: err instanceof Error ? err.message : 'Evidence not found.' });
  }
});

app.post('/api/execution/runs/:runId/cancel', (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  if (!body.confirm_cancellation) {
    res.status(400).json({ detail: 'Explicit cancellation confirmation is required.' });
    return;
  }
  try {
    res.json(getExecutionManager(false).cancel(req.params.runId));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      res.status(404).json({ detail: 'Execution record not found.' });
      return;
    }
    res.status(409).json({ detail: err instanceof Error ? err.message : 'Cancellation failed.' });
  }
});

app.post('/api/execution/runs/:runId/publication', async (req, res) => {
  if (!checkSameOrigin(req, res)) return;
  const body = (req.body || {}) as Record<string, unknown>;
  if (!body.confirm_publication) {
    res.status(400).json({
      detail: 'Explicit confirmation is required before evidence is written to Confluence.',
    });
    return;
  }
  try {
    const publication = await publishEvidence(req.params.runId, String(body.destination_url || ''), {
      confirmPublication: true,
      settings: getConfluenceSettings(),
    });
    res.json(publication);
  } catch (err) {
    if (err instanceof PublicationError) {
      res.status(400).json({ detail: err.message });
      return;
    }
    res.status(400).json({ detail: err instanceof Error ? err.message : 'Publication failed.' });
  }
});

app.get('/api/execution/runs/:runId/report', (req, res) => {
  try {
    res.json(loadRunReport(req.params.runId, getConfluenceSettings()));
  } catch (err) {
    res.status(404).json({ detail: err instanceof Error ? err.message : 'Report not found.' });
  }
});

app.get('/api/execution/runs/:runId/report.md', (req, res) => {
  try {
    const report = loadRunReport(req.params.runId, getConfluenceSettings());
    const markdown = renderMarkdown(report);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="soprunner-${req.params.runId}-report.md"`);
    res.send(markdown);
  } catch (err) {
    const status = err instanceof EvidenceReportError ? 400 : 404;
    res.status(status).json({ detail: err instanceof Error ? err.message : 'Report unavailable.' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`SOP QA Runner listening on http://0.0.0.0:${PORT}`);
});
