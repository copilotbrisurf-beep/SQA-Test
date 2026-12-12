import fs from 'node:fs';
import path from 'node:path';

export const SERVICE_NAME = 'sop-qa-runner.confluence';
export const EMAIL_KEY = 'confluence.email';
export const PASSWORD_KEY = 'confluence.password';

export class SecretStoreUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretStoreUnavailable';
  }
}

export interface BasicAuthCredentials {
  email: string;
  password: string;
}

const memoryStore = new Map<string, string>();

function storeFilePath(): string {
  const dataDir = process.env.SOPRUNNER_DATA_DIR || path.resolve(process.cwd(), '.local-data', 'confluence-snapshots');
  return path.resolve(dataDir, '.keyring-store.json');
}

function loadPersistedSecrets(): Record<string, string> {
  const filePath = storeFilePath();
  try {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') {
        result[k] = v;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function persistSecrets(data: Record<string, string>): void {
  const filePath = storeFilePath();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.keyring-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(data), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/**
 * Node.js runtime secret store replacing OS keyring (which is unavailable in headless containers).
 * Stores credentials in memory and in a local 0600 file inside the ephemeral data directory.
 */
export class KeyringSecretStore {
  static isAvailable(): boolean {
    return true;
  }

  private fullKey(key: string): string {
    return `${SERVICE_NAME}:${key}`;
  }

  get(key: string): string | null {
    const fk = this.fullKey(key);
    if (memoryStore.has(fk)) {
      return memoryStore.get(fk) ?? null;
    }
    const persisted = loadPersistedSecrets();
    if (typeof persisted[fk] === 'string') {
      memoryStore.set(fk, persisted[fk]);
      return persisted[fk];
    }
    return null;
  }

  set(key: string, value: string): void {
    if (!value) {
      throw new Error('Secret value must not be empty.');
    }
    const fk = this.fullKey(key);
    memoryStore.set(fk, value);
    const persisted = loadPersistedSecrets();
    persisted[fk] = value;
    persistSecrets(persisted);
  }

  delete(key: string): void {
    const fk = this.fullKey(key);
    memoryStore.delete(fk);
    const persisted = loadPersistedSecrets();
    if (fk in persisted) {
      delete persisted[fk];
      persistSecrets(persisted);
    }
  }

  getCredentials(): BasicAuthCredentials | null {
    const email = this.get(EMAIL_KEY);
    const password = this.get(PASSWORD_KEY);
    if (!email || !password) {
      return null;
    }
    return { email: email.trim(), password };
  }

  saveCredentials(email: string, password: string): void {
    if (!email.trim() || !password) {
      throw new Error('Both the Confluence email and password are required.');
    }
    this.set(PASSWORD_KEY, password);
    this.set(EMAIL_KEY, email.trim());
  }

  clearCredentials(): void {
    this.delete(EMAIL_KEY);
    this.delete(PASSWORD_KEY);
  }
}
