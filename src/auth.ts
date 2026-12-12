import crypto from 'node:crypto';
import type { CookieOptions, Request, Response } from 'express';
import { KeyringSecretStore, SecretStoreUnavailable } from './secrets.js';

export const OPERATOR_USERNAME_KEY = 'operator.username';
export const OPERATOR_PASSWORD_HASH_KEY = 'operator.password_hash';
export const SESSION_COOKIE_NAME = 'soprunner_session';
export const SESSION_TTL_SECONDS = 12 * 3600;
const PBKDF2_ITERATIONS = 200_000;

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export function hashPassword(password: string): string {
  if (password.length < 1 || password.length > 256) {
    throw new Error('Password harus berisi 1 hingga 256 karakter.');
  }
  const salt = crypto.randomBytes(16);
  const digest = crypto.pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, 32, 'sha256');
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${salt.toString('hex')}$${digest.toString('hex')}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  try {
    const parts = storedHash.split('$');
    if (parts.length !== 4) {
      return false;
    }
    const [algorithm, iterationsText, saltHex, digestHex] = parts;
    if (algorithm !== 'pbkdf2_sha256') {
      return false;
    }
    const iterations = Number.parseInt(iterationsText, 10);
    if (!Number.isFinite(iterations) || iterations < 100_000) {
      return false;
    }
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(digestHex, 'hex');
    const candidate = crypto.pbkdf2Sync(password, salt, iterations, expected.length, 'sha256');
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export class OperatorAuthStore {
  readonly store: KeyringSecretStore;

  constructor(store?: KeyringSecretStore) {
    try {
      this.store = store || new KeyringSecretStore();
    } catch (err) {
      if (err instanceof SecretStoreUnavailable) {
        throw new AuthError('OS keyring aman diperlukan untuk menyimpan akun operator.');
      }
      throw err;
    }
  }

  isConfigured(): boolean {
    const username = this.store.get(OPERATOR_USERNAME_KEY);
    const passwordHash = this.store.get(OPERATOR_PASSWORD_HASH_KEY);
    return Boolean(username && passwordHash);
  }

  getUsername(): string | null {
    if (!this.isConfigured()) {
      return null;
    }
    return this.store.get(OPERATOR_USERNAME_KEY);
  }

  setupOperator(username: string, password: string): string {
    const cleanUser = username.trim();
    if (!cleanUser || cleanUser.length > 100) {
      throw new AuthError('Username operator harus berisi 1 hingga 100 karakter.');
    }
    if (this.isConfigured()) {
      throw new AuthError('Akun operator lokal sudah dikonfigurasi; silakan masuk menggunakan akun yang ada.');
    }
    const encodedHash = hashPassword(password);
    this.store.set(OPERATOR_PASSWORD_HASH_KEY, encodedHash);
    this.store.set(OPERATOR_USERNAME_KEY, cleanUser);
    return cleanUser;
  }

  replaceOperator(username: string, password: string): string {
    const cleanUser = username.trim();
    if (!cleanUser || cleanUser.length > 100) {
      throw new AuthError('Username operator harus berisi 1 hingga 100 karakter.');
    }
    const encodedHash = hashPassword(password);
    this.store.set(OPERATOR_PASSWORD_HASH_KEY, encodedHash);
    this.store.set(OPERATOR_USERNAME_KEY, cleanUser);
    return cleanUser;
  }

  verifyOperator(username: string, password: string): string | null {
    const storedUser = this.store.get(OPERATOR_USERNAME_KEY);
    const storedHash = this.store.get(OPERATOR_PASSWORD_HASH_KEY);
    if (!storedUser || !storedHash) {
      return null;
    }
    if (!safeEqualText(username.trim(), storedUser)) {
      return null;
    }
    if (!verifyPassword(password, storedHash)) {
      return null;
    }
    return storedUser;
  }

  verifyConfluenceLogin(email: string, password: string): string | null {
    const credentials = this.store.getCredentials();
    if (!credentials) {
      return null;
    }
    const emailOk = safeEqualText(email.trim().toLowerCase(), credentials.email.toLowerCase());
    const passOk = safeEqualText(password, credentials.password);
    if (!emailOk || !passOk) {
      return null;
    }
    return this.getUsername() || credentials.email;
  }

  updatePassword(currentPassword: string, newPassword: string): void {
    const storedUser = this.store.get(OPERATOR_USERNAME_KEY);
    const storedHash = this.store.get(OPERATOR_PASSWORD_HASH_KEY);
    if (!storedUser || !storedHash || !verifyPassword(currentPassword, storedHash)) {
      throw new AuthError('Password operator saat ini tidak sesuai.');
    }
    this.store.set(OPERATOR_PASSWORD_HASH_KEY, hashPassword(newPassword));
  }
}

export interface SessionPayload {
  sub: string;
  method: string;
  exp: number;
  nonce: string;
}

export const SESSION_SIGNING_KEY = 'session.signing_key';

export class SessionManager {
  private signingKey: Buffer | null = null;
  private readonly revokedNonces = new Set<string>();

  private getSigningKey(): Buffer {
    if (this.signingKey) {
      return this.signingKey;
    }
    try {
      const store = new KeyringSecretStore();
      const existing = store.get(SESSION_SIGNING_KEY);
      if (existing && /^[0-9a-f]{64}$/i.test(existing)) {
        this.signingKey = Buffer.from(existing, 'hex');
        return this.signingKey;
      }
      const generated = crypto.randomBytes(32);
      store.set(SESSION_SIGNING_KEY, generated.toString('hex'));
      this.signingKey = generated;
      return generated;
    } catch {
      this.signingKey = crypto.randomBytes(32);
      return this.signingKey;
    }
  }

  private b64Encode(data: Buffer): string {
    return data.toString('base64url');
  }

  private b64Decode(data: string): Buffer {
    return Buffer.from(data, 'base64url');
  }

  createToken(username: string, authMethod: string): string {
    const payload: SessionPayload = {
      sub: username,
      method: authMethod,
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
      nonce: crypto.randomBytes(12).toString('hex'),
    };
    const body = this.b64Encode(Buffer.from(JSON.stringify(payload), 'utf-8'));
    const sig = this.b64Encode(crypto.createHmac('sha256', this.getSigningKey()).update(body).digest());
    return `${body}.${sig}`;
  }

  readToken(token: string | undefined): SessionPayload | null {
    if (!token || !token.includes('.')) {
      return null;
    }
    const dotIdx = token.indexOf('.');
    const body = token.slice(0, dotIdx);
    const sig = token.slice(dotIdx + 1);
    const expectedSig = this.b64Encode(crypto.createHmac('sha256', this.getSigningKey()).update(body).digest());
    if (!safeEqualText(sig, expectedSig)) {
      return null;
    }
    try {
      const payload = JSON.parse(this.b64Decode(body).toString('utf-8')) as unknown;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return null;
      }
      const rec = payload as Record<string, unknown>;
      const exp = rec.exp;
      const nonce = rec.nonce;
      const sub = rec.sub;
      const method = rec.method;
      if (
        typeof exp !== 'number' ||
        exp < Math.floor(Date.now() / 1000) ||
        typeof nonce !== 'string' ||
        this.revokedNonces.has(nonce) ||
        typeof sub !== 'string' ||
        !sub ||
        typeof method !== 'string'
      ) {
        return null;
      }
      return { sub, method, exp, nonce };
    } catch {
      return null;
    }
  }

  private extractBearerToken(req: Request): string | undefined {
    const raw = req.headers.authorization;
    if (typeof raw !== 'string') {
      return undefined;
    }
    const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
    return match ? match[1] : undefined;
  }

  getSession(req: Request): SessionPayload | null {
    const cookies = (req.cookies || {}) as Record<string, string | undefined>;
    return this.readToken(cookies[SESSION_COOKIE_NAME]) || this.readToken(this.extractBearerToken(req));
  }

  private isHttps(req: Request): boolean {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return req.secure || forwardedProto === 'https';
  }

  setSessionCookie(req: Request, res: Response, username: string, authMethod: string): string {
    const token = this.createToken(username, authMethod);
    const https = this.isHttps(req);
    const options: CookieOptions & { partitioned?: boolean } = {
      maxAge: SESSION_TTL_SECONDS * 1000,
      httpOnly: true,
      sameSite: https ? 'none' : 'lax',
      secure: https,
      path: '/',
    };
    if (https) {
      options.partitioned = true;
    }
    res.cookie(SESSION_COOKIE_NAME, token, options);
    return token;
  }

  revokeSession(req: Request, res: Response): void {
    const payload = this.getSession(req);
    if (payload?.nonce) {
      this.revokedNonces.add(payload.nonce);
    }
    const https = this.isHttps(req);
    const options: CookieOptions & { partitioned?: boolean } = {
      path: '/',
      sameSite: https ? 'none' : 'lax',
      secure: https,
    };
    if (https) {
      options.partitioned = true;
    }
    res.clearCookie(SESSION_COOKIE_NAME, options);
  }
}
