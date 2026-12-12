import { canonicalJson } from '../storage/files.js';

export const MAX_PUBLISHABLE_CHARS = 512 * 1024;

const FORBIDDEN_PATTERNS: Array<[string, RegExp]> = [
  [
    'connection_string',
    /\b(?:postgres(?:ql)?|psql|jdbc|mysql|mariadb|oracle|mssql|sqlserver|mongodb(?:\+srv)?|rediss?|amqps?)[a-z0-9+.-]*:\/\//i,
  ],
  ['embedded_url_credentials', /https?:\/\/[^\s/@]+:[^\s/@]+@/i],
  [
    'dsn_parameter',
    /\b(?:password|passwd|pwd|secret|client_secret|access_token|refresh_token|id_token|auth[_-]?token|token|api[_-]?key)\s*[:=]\s*\S+/i,
  ],
  ['basic_authorization', /\bbasic\s+[A-Za-z0-9+/]{16,}={0,2}/i],
  ['bearer_authorization', /\bbearer\s+[A-Za-z0-9._-]{16,}/i],
  ['jwt_token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  [
    'sql_statement',
    /\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from|alter\s+table|drop\s+(?:table|schema)|create\s+(?:table|index)|truncate\s+table|grant\s+\S+\s+on|merge\s+into|select\s+.+?\s+from\s+[A-Za-z_"`]\S*)\b/i,
  ],
  ['sql_placeholder', /\$\d+\s*(?:,|\))|(?<!\w)%s(?!\w)/],
];

export class SanitizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SanitizationError';
  }
}

function walk(value: unknown, pathLabel: string, findings: Array<{ code: string; path: string }>): void {
  if (typeof value === 'string') {
    for (const [code, pattern] of FORBIDDEN_PATTERNS) {
      if (pattern.test(value)) {
        findings.push({ code, path: pathLabel });
        return;
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => walk(item, `${pathLabel}[${idx}]`, findings));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      walk(item, pathLabel ? `${pathLabel}.${key}` : key, findings);
    }
  }
}

export function sanitizeForPublication(document: unknown): Record<string, unknown> {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new SanitizationError('Bukti yang akan dipublikasikan bukan struktur laporan yang valid.');
  }
  const findings: Array<{ code: string; path: string }> = [];
  walk(document, '', findings);
  if (findings.length > 0) {
    const codes = Array.from(new Set(findings.map((f) => f.code))).sort();
    throw new SanitizationError(
      `Laporan ditolak oleh pemeriksaan akhir sebelum publikasi (${codes.join(', ')}); perbaiki sumber laporan alih-alih meredaksinya.`,
    );
  }
  const encoded = canonicalJson(document);
  if (encoded.length > MAX_PUBLISHABLE_CHARS) {
    throw new SanitizationError('Laporan melebihi batas ukuran yang aman untuk publikasi.');
  }
  return document as Record<string, unknown>;
}

export function sanitizeText(text: string, label = 'konten'): string {
  if (typeof text !== 'string') {
    throw new SanitizationError(`Format ${label} publikasi tidak valid.`);
  }
  if (text.length > MAX_PUBLISHABLE_CHARS) {
    throw new SanitizationError('Laporan melebihi batas ukuran yang aman untuk publikasi.');
  }
  const findings: Array<{ code: string; path: string }> = [];
  walk(text, label, findings);
  if (findings.length > 0) {
    const codes = Array.from(new Set(findings.map((f) => f.code))).sort();
    throw new SanitizationError(
      `Laporan ditolak oleh pemeriksaan akhir sebelum publikasi (${codes.join(', ')}); perbaiki sumber laporan alih-alih meredaksinya.`,
    );
  }
  return text;
}
