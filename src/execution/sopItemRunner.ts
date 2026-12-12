import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sql from 'mssql';
import pg from 'pg';
import {
  DatabaseProfileError,
  DatabaseProfileStore,
  type ProfileConnectionConfig,
} from '../database/profiles.js';

const { Client } = pg;

export interface QueryResultTable {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  row_count: number;
}

export interface SopItemRunResult {
  run_id: string;
  item_id: string;
  snapshot_id: string | null;
  status: 'PASS' | 'FAILED';
  target_server: string;
  database: string;
  object_name: string;
  category: string;
  executed_by: string;
  timestamp_wib: string;
  stages: {
    before: boolean;
    execute: boolean;
    after: boolean;
  };
  before: {
    sql: string;
    table: QueryResultTable;
    error: string | null;
  };
  execute: {
    sql: string;
    logs: string[];
    rows_affected: number;
    duration_ms: number;
    error: string | null;
  };
  after: {
    sql: string;
    table: QueryResultTable;
    error: string | null;
  };
  png_filename: string;
}

function formatWibTimestamp(date = new Date()): { full: string; timeMs: string; ym: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return {
    full: `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} WIB`,
    timeMs: `${get('hour')}:${get('minute')}:${get('second')}.${ms}`,
    ym: `${get('year')}${get('month')}`,
  };
}

function categoryShortCode(category: string): string {
  const lower = category.toLowerCase();
  if (lower.includes('backup')) return 'BK';
  if (lower.includes('rollback')) return 'RB';
  if (lower.includes('index')) return 'IX';
  if (lower.includes('sp') || lower.includes('procedure')) return 'SP';
  return 'DB';
}

function splitTsqlBatches(script: string): string[] {
  const lines = script.split(/\r?\n/);
  const batches: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (/^\s*GO\s*;?\s*$/i.test(line)) {
      const joined = current.join('\n').trim();
      if (joined) batches.push(joined);
      current = [];
    } else {
      current.push(line);
    }
  }
  const tail = current.join('\n').trim();
  if (tail) batches.push(tail);
  return batches.length ? batches : [script.trim()];
}

function normalizeCellValue(val: unknown): unknown {
  if (val instanceof Date) {
    return val.toISOString().replace('T', ' ').slice(0, 23);
  }
  if (typeof val === 'bigint') {
    return val.toString();
  }
  if (Buffer.isBuffer(val)) {
    return `<binary ${val.length} bytes>`;
  }
  return val;
}

function extractResultTable(columns: string[], rawRows: Array<Record<string, unknown>>): QueryResultTable {
  const sliced = rawRows.slice(0, 50);
  const cols = columns.length > 0 ? columns : (sliced[0] ? Object.keys(sliced[0]) : []);
  const rows = sliced.map((r) => {
    const out: Record<string, unknown> = {};
    for (const c of cols) {
      out[c] = normalizeCellValue(r[c]);
    }
    return out;
  });
  return {
    columns: cols,
    rows,
    row_count: rawRows.length,
  };
}

async function runMssqlQueryBatch(
  pool: sql.ConnectionPool,
  script: string,
  onLog?: (message: string) => void,
): Promise<{ table: QueryResultTable; rowsAffected: number }> {
  const batches = splitTsqlBatches(script);
  let lastTable: QueryResultTable = { columns: [], rows: [], row_count: 0 };
  let totalAffected = 0;

  for (const batch of batches) {
    const request = pool.request();
    request.on('info', (info) => {
      if (typeof info?.message === 'string' && info.message.trim()) {
        onLog?.(`> [${formatWibTimestamp().timeMs}] [SQL Server] ${info.message.trim()}`);
      }
    });
    const result = await request.query(batch);
    if (Array.isArray(result.rowsAffected)) {
      for (const n of result.rowsAffected) {
        if (typeof n === 'number' && n > 0) {
          totalAffected += n;
        }
      }
    }
    if (Array.isArray(result.recordset)) {
      const cols = result.recordset.columns ? Object.keys(result.recordset.columns) : [];
      lastTable = extractResultTable(cols, result.recordset as Array<Record<string, unknown>>);
    }
  }
  return { table: lastTable, rowsAffected: totalAffected };
}

function formatMssqlError(error: unknown): string {
  if (!(error instanceof sql.RequestError)) {
    return error instanceof Error ? error.message : 'Eksekusi SQL gagal.';
  }
  const details = [
    error.number !== undefined ? `number ${error.number}` : '',
    error.lineNumber !== undefined ? `line ${error.lineNumber}` : '',
    error.state !== undefined ? `state ${error.state}` : '',
    error.class !== undefined ? `severity ${error.class}` : '',
    error.procName ? `procedure ${error.procName}` : '',
  ].filter(Boolean);
  return details.length ? `${error.message} (${details.join(', ')})` : error.message;
}

async function runPgQueryBatch(
  client: pg.Client,
  script: string,
): Promise<{ table: QueryResultTable; rowsAffected: number }> {
  const cleaned = splitTsqlBatches(script)
    .filter((b) => !/^\s*USE\s+\[?[A-Za-z0-9_]+\]?\s*;?\s*$/i.test(b))
    .join(';\n');
  const res = (await client.query(cleaned || script)) as pg.QueryResult | pg.QueryResult[];
  const last = Array.isArray(res) ? res[res.length - 1] : res;
  const cols = last?.fields ? last.fields.map((f: pg.FieldDef) => f.name) : [];
  const rawRows = (last?.rows || []) as Array<Record<string, unknown>>;
  return {
    table: extractResultTable(cols, rawRows),
    rowsAffected: typeof last?.rowCount === 'number' && last.rowCount >= 0 ? last.rowCount : 0,
  };
}

function saveItemRunRecord(dataDir: string, record: SopItemRunResult): void {
  const dir = path.resolve(dataDir, 'item-runs');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${record.run_id}.json`);
  const tmpPath = path.join(dir, `.run-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, target);
}

export async function executeSopQuery(params: {
  profileStore: DatabaseProfileStore;
  profileId?: string | null;
  ipAddress?: string | null;
  database?: string | null;
  query: string;
}): Promise<{ table: QueryResultTable; target_server: string; database: string; duration_ms: number; logs: string[] }> {
  if (!params.query.trim()) {
    throw new Error('Query wajib diisi.');
  }

  const matchedProfile = params.profileId
    ? {
        profile_id: params.profileId,
        label: params.profileId,
        config: params.profileStore.getConnectionConfig(params.profileId, true),
      }
    : params.profileStore.findProfileForTarget(params.ipAddress, params.database);
  if (!matchedProfile) {
    throw new DatabaseProfileError(
      'Belum ada koneksi database allowlisted yang cocok. Tambahkan dan aktifkan koneksi di menu Konfigurasi DB terlebih dahulu.',
    );
  }

  const cfg = matchedProfile.config;
  const timeoutMs = Math.min(Math.max(cfg.timeout_sec || 30, 5), 120) * 1000;
  const started = Date.now();
  if (cfg.engine === 'mssql') {
    const effectiveDb =
      params.database && params.database !== 'DEFAULT' ? params.database : cfg.database;
    const pool = new sql.ConnectionPool({
      server: cfg.host,
      port: cfg.port,
      database: effectiveDb,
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
      const logs = [`> [${formatWibTimestamp().timeMs}] Executing query on [${effectiveDb}]...`];
      const { table } = await runMssqlQueryBatch(pool, params.query, (message) => logs.push(message));
      const durationMs = Date.now() - started;
      logs.push(
        `> [${formatWibTimestamp().timeMs}] (${table.row_count} rows returned) - Completion time: ${durationMs} ms`,
      );
      return {
        table,
        target_server: cfg.host,
        database: effectiveDb,
        duration_ms: durationMs,
        logs,
      };
    } finally {
      await pool.close().catch(() => {});
    }
  }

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
      const { table } = await runPgQueryBatch(client, params.query);
      const durationMs = Date.now() - started;
      const logs = [
        `> [${formatWibTimestamp().timeMs}] Executing query on [${cfg.database}]...`,
        `> [${formatWibTimestamp().timeMs}] (${table.row_count} rows returned) - Completion time: ${durationMs} ms`,
      ];
      return {
        table,
        target_server: cfg.host,
        database: cfg.database,
        duration_ms: durationMs,
        logs,
      };
    } finally {
      await client.end().catch(() => {});
    }
  }

  throw new DatabaseProfileError(`Eksekusi langsung belum didukung untuk engine ${cfg.engine}.`);
}

export async function executeSopItem(params: {
  dataDir: string;
  profileStore: DatabaseProfileStore;
  executedBy: string;
  snapshotId?: string | null;
  itemId: string;
  profileId?: string | null;
  ipAddress?: string | null;
  database?: string | null;
  objectName: string;
  category: string;
  scriptExecute: string;
  scriptCheck: string;
}): Promise<SopItemRunResult> {
  if (!params.scriptExecute.trim()) {
    throw new Error('Script Execute wajib diisi.');
  }
  const checkSql = params.scriptCheck.trim() || 'SELECT 1 AS verification_ok;';

  let matchedProfile: { profile_id: string; label: string; config: ProfileConnectionConfig } | null = null;
  if (params.profileId) {
    matchedProfile = {
      profile_id: params.profileId,
      label: params.profileId,
      config: params.profileStore.getConnectionConfig(params.profileId, true),
    };
  } else {
    matchedProfile = params.profileStore.findProfileForTarget(params.ipAddress, params.database);
  }

  if (!matchedProfile) {
    throw new DatabaseProfileError(
      'Belum ada koneksi database allowlisted yang cocok. Tambahkan dan aktifkan koneksi di menu Konfigurasi DB terlebih dahulu.',
    );
  }

  const cfg = matchedProfile.config;
  const runId = crypto.randomUUID();
  const ts = formatWibTimestamp();
  const cleanObj = (params.objectName || 'SOP_Object').replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 64);
  const pngFilename = `${cleanObj}_${categoryShortCode(params.category)}_${ts.ym}.png`;

  const result: SopItemRunResult = {
    run_id: runId,
    item_id: params.itemId,
    snapshot_id: params.snapshotId || null,
    status: 'FAILED',
    target_server: `${cfg.host}`,
    database: params.database && params.database !== 'DEFAULT' ? params.database : cfg.database,
    object_name: params.objectName,
    category: params.category,
    executed_by: params.executedBy.startsWith('PN ') ? params.executedBy : `PN ${params.executedBy}`,
    timestamp_wib: ts.full,
    stages: { before: false, execute: false, after: false },
    before: { sql: checkSql, table: { columns: [], rows: [], row_count: 0 }, error: null },
    execute: { sql: params.scriptExecute, logs: [], rows_affected: 0, duration_ms: 0, error: null },
    after: { sql: checkSql, table: { columns: [], rows: [], row_count: 0 }, error: null },
    png_filename: pngFilename,
  };

  const timeoutMs = Math.min(Math.max(cfg.timeout_sec || 30, 5), 120) * 1000;

  if (cfg.engine === 'mssql') {
    const effectiveDb =
      params.database && params.database !== 'DEFAULT' ? params.database : cfg.database;
    const pool = new sql.ConnectionPool({
      server: cfg.host,
      port: cfg.port,
      database: effectiveDb,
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
      try {
        const beforeRes = await runMssqlQueryBatch(pool, checkSql);
        result.before.table = beforeRes.table;
        result.stages.before = true;
      } catch (err) {
        result.before.error = err instanceof Error ? err.message : 'Verification Before gagal.';
      }

      const startTs = formatWibTimestamp();
      const started = Date.now();
      result.execute.logs.push(`> [${startTs.timeMs}] Executing script on [${effectiveDb}].[dbo].[${cleanObj}]...`);
      try {
        const execRes = await runMssqlQueryBatch(
          pool,
          params.scriptExecute,
          (message) => result.execute.logs.push(message),
        );
        const duration = Date.now() - started;
        const endTs = formatWibTimestamp();
        result.execute.duration_ms = duration;
        result.execute.rows_affected = execRes.rowsAffected;
        result.execute.logs.push(
          `> [${endTs.timeMs}] (${execRes.rowsAffected} rows affected) - Completion time: ${duration} ms`,
        );
        result.stages.execute = true;
      } catch (err) {
        const duration = Date.now() - started;
        const errMsg = formatMssqlError(err);
        result.execute.duration_ms = duration;
        result.execute.error = errMsg;
        result.execute.logs.push(
          `> [${formatWibTimestamp().timeMs}] [ERROR after ${duration} ms] ${errMsg}`,
        );
        saveItemRunRecord(params.dataDir, result);
        return result;
      }

      try {
        const afterRes = await runMssqlQueryBatch(pool, checkSql);
        result.after.table = afterRes.table;
        result.stages.after = true;
      } catch (err) {
        result.after.error = err instanceof Error ? err.message : 'Verification After gagal.';
      }

      result.status = result.stages.execute && !result.after.error ? 'PASS' : 'FAILED';
      saveItemRunRecord(params.dataDir, result);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal terhubung ke SQL Server.';
      result.execute.error = msg;
      result.execute.logs.push(`> [CONNECTION ERROR] ${msg}`);
      saveItemRunRecord(params.dataDir, result);
      return result;
    } finally {
      await pool.close().catch(() => {});
    }
  }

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
      try {
        const beforeRes = await runPgQueryBatch(client, checkSql);
        result.before.table = beforeRes.table;
        result.stages.before = true;
      } catch (err) {
        result.before.error = err instanceof Error ? err.message : 'Verification Before gagal.';
      }

      const startTs = formatWibTimestamp();
      const started = Date.now();
      result.execute.logs.push(`> [${startTs.timeMs}] Executing script on [${cfg.database}].[${cleanObj}]...`);
      await client.query('BEGIN');
      try {
        const execRes = await runPgQueryBatch(client, params.scriptExecute);
        await client.query('COMMIT');
        const duration = Date.now() - started;
        const endTs = formatWibTimestamp();
        result.execute.duration_ms = duration;
        result.execute.rows_affected = execRes.rowsAffected;
        result.execute.logs.push(
          `> [${endTs.timeMs}] (${execRes.rowsAffected} rows affected) - Completion time: ${duration} ms`,
        );
        result.stages.execute = true;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        const duration = Date.now() - started;
        const errMsg = err instanceof Error ? err.message : 'Eksekusi PostgreSQL gagal.';
        result.execute.duration_ms = duration;
        result.execute.error = errMsg;
        result.execute.logs.push(`> [ROLLBACK] ${errMsg}`);
        saveItemRunRecord(params.dataDir, result);
        return result;
      }

      try {
        const afterRes = await runPgQueryBatch(client, checkSql);
        result.after.table = afterRes.table;
        result.stages.after = true;
      } catch (err) {
        result.after.error = err instanceof Error ? err.message : 'Verification After gagal.';
      }

      result.status = result.stages.execute && !result.after.error ? 'PASS' : 'FAILED';
      saveItemRunRecord(params.dataDir, result);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal terhubung ke PostgreSQL.';
      result.execute.error = msg;
      result.execute.logs.push(`> [CONNECTION ERROR] ${msg}`);
      saveItemRunRecord(params.dataDir, result);
      return result;
    } finally {
      await client.end().catch(() => {});
    }
  }

  throw new DatabaseProfileError(`Eksekusi langsung belum didukung untuk engine ${cfg.engine}.`);
}
