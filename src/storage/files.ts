import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
export const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;
export const PLAN_DIRECTORY = 'execution-plans';
export const EVIDENCE_DIRECTORY = 'execution-evidence';
export const RUN_DIRECTORY = 'execution-runs';
export const CLAIM_DIRECTORY = 'execution-claims';
export const REVIEW_STAGES = new Set(['backup', 'development', 'rollback']);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isValidUuid(id: unknown): id is string {
  return typeof id === 'string' && UUID_REGEX.test(id);
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) {
        sorted[key] = sortKeysDeep(item);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

export function canonicalSha256(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(value), 'utf-8').digest('hex');
}

function atomicWriteExclusive(targetPath: string, payload: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  try {
    fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
    fs.linkSync(tmpPath, targetPath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
  }
}

function atomicWriteReplace(targetPath: string, payload: Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  try {
    fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
    throw err;
  }
}

export function saveSnapshot(snapshot: Record<string, unknown>, dataDir: string): string {
  const snapshotId = snapshot.snapshot_id;
  if (!isValidUuid(snapshotId)) {
    throw new Error('Invalid snapshot identifier.');
  }
  const root = path.resolve(dataDir);
  const target = path.join(root, `${snapshotId}.json`);
  const payload = Buffer.from(canonicalJson(snapshot), 'utf-8');
  if (payload.length > MAX_SNAPSHOT_BYTES) {
    throw new Error('Snapshot exceeds the local storage size limit.');
  }
  atomicWriteExclusive(target, payload);
  return target;
}

export function loadSnapshot(snapshotId: string, dataDir: string): Record<string, unknown> {
  if (!isValidUuid(snapshotId)) {
    throw new Error('Invalid snapshot identifier.');
  }
  const root = path.resolve(dataDir);
  const target = path.resolve(root, `${snapshotId}.json`);
  if (path.dirname(target) !== root) {
    throw new Error('Invalid snapshot identifier.');
  }
  if (!fs.existsSync(target)) {
    const err = new Error(snapshotId) as Error & { code?: string };
    err.code = 'ENOENT';
    throw err;
  }
  const value = JSON.parse(fs.readFileSync(target, 'utf-8')) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as Record<string, unknown>).snapshot_id !== snapshotId) {
    throw new Error('Stored snapshot is invalid.');
  }
  return value as Record<string, unknown>;
}

export function saveReview(
  snapshotId: string,
  snapshot: Record<string, unknown>,
  decisions: Array<{ statement_id?: unknown; stage?: unknown; is_assertion?: unknown }>,
  dataDir: string,
): Record<string, unknown> {
  if (snapshot.snapshot_id !== snapshotId) {
    throw new Error('Snapshot identifier does not match.');
  }
  const statements = snapshot.statements;
  if (!Array.isArray(statements) || statements.length === 0) {
    throw new Error('A snapshot with statements is required for review.');
  }
  const statementMap = new Map<string, Record<string, unknown>>();
  for (const stmt of statements) {
    if (!stmt || typeof stmt !== 'object' || typeof (stmt as Record<string, unknown>).id !== 'string') {
      throw new Error('Snapshot statement data is invalid.');
    }
    const rec = stmt as Record<string, unknown>;
    statementMap.set(rec.id as string, rec);
  }
  if (statementMap.size !== statements.length) {
    throw new Error('Snapshot contains duplicate statement identifiers.');
  }
  if (decisions.length !== statementMap.size) {
    throw new Error('A review decision is required for every statement.');
  }

  const reviewed: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const decision of decisions) {
    const statementId = typeof decision.statement_id === 'string' ? decision.statement_id : '';
    const stage = decision.stage;
    const isAssertion = decision.is_assertion ?? false;
    const statement = statementMap.get(statementId);
    if (!statement || seen.has(statementId)) {
      throw new Error('Review contains an unknown or duplicate statement.');
    }
    if (typeof stage !== 'string' || !REVIEW_STAGES.has(stage)) {
      throw new Error('Every statement must be assigned to a valid SOP stage.');
    }
    if (typeof isAssertion !== 'boolean') {
      throw new Error('Assertion choice must be a boolean.');
    }
    const sqlHash = statement.sql_sha256;
    if (typeof sqlHash !== 'string' || !sqlHash) {
      throw new Error('Snapshot statement provenance is incomplete.');
    }
    seen.add(statementId);
    reviewed.push({
      statement_id: statementId,
      stage,
      is_assertion: isAssertion,
      sql_sha256: sqlHash,
    });
  }
  if (seen.size !== statementMap.size) {
    throw new Error('A review decision is missing.');
  }

  const record: Record<string, unknown> = {
    review_id: crypto.randomUUID(),
    snapshot_id: snapshotId,
    snapshot_sha256: canonicalSha256(snapshot),
    reviewed_at: new Date().toISOString(),
    decisions: reviewed,
    execution_enabled: false,
    publication_enabled: false,
  };
  const root = path.resolve(dataDir);
  const target = path.join(root, `review-${record.review_id}.json`);
  const payload = Buffer.from(canonicalJson(record), 'utf-8');
  atomicWriteExclusive(target, payload);
  return record;
}

export function loadReview(reviewId: string, dataDir: string): Record<string, unknown> {
  if (!isValidUuid(reviewId)) {
    throw new Error('Invalid review identifier.');
  }
  const root = path.resolve(dataDir);
  const target = path.resolve(root, `review-${reviewId}.json`);
  if (path.dirname(target) !== root) {
    throw new Error('Invalid review identifier.');
  }
  if (!fs.existsSync(target)) {
    const err = new Error(reviewId) as Error & { code?: string };
    err.code = 'ENOENT';
    throw err;
  }
  const value = JSON.parse(fs.readFileSync(target, 'utf-8')) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as Record<string, unknown>).review_id !== reviewId) {
    throw new Error('Stored review is invalid.');
  }
  return value as Record<string, unknown>;
}

export function saveEvidence(evidence: Record<string, unknown>, dataDir: string): string {
  const runId = evidence.run_id;
  if (!isValidUuid(runId)) {
    throw new Error('Invalid evidence run identifier.');
  }
  const root = path.join(path.resolve(dataDir), EVIDENCE_DIRECTORY);
  const target = path.join(root, `${runId}.json`);
  const payload = Buffer.from(canonicalJson(evidence), 'utf-8');
  if (payload.length > MAX_EVIDENCE_BYTES) {
    throw new Error('Evidence exceeds the local storage limit.');
  }
  atomicWriteReplace(target, payload);
  return target;
}

export function loadEvidence(runId: string, dataDir: string): Record<string, unknown> {
  if (!isValidUuid(runId)) {
    throw new Error('Invalid evidence run identifier.');
  }
  const root = path.resolve(dataDir, EVIDENCE_DIRECTORY);
  const target = path.resolve(root, `${runId}.json`);
  if (path.dirname(target) !== root) {
    throw new Error('Invalid evidence run identifier.');
  }
  if (!fs.existsSync(target)) {
    const err = new Error(runId) as Error & { code?: string };
    err.code = 'ENOENT';
    throw err;
  }
  const stats = fs.statSync(target);
  if (stats.size > MAX_EVIDENCE_BYTES) {
    throw new Error('Stored evidence exceeds the local size limit.');
  }
  const value = JSON.parse(fs.readFileSync(target, 'utf-8')) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as Record<string, unknown>).run_id !== runId) {
    throw new Error('Stored evidence is invalid.');
  }
  return value as Record<string, unknown>;
}

export function savePlanFile(plan: Record<string, unknown>, dataDir: string): string {
  const planId = plan.plan_id;
  if (!isValidUuid(planId)) {
    throw new Error('Invalid execution plan identifier.');
  }
  const root = path.join(path.resolve(dataDir), PLAN_DIRECTORY);
  const target = path.join(root, `${planId}.json`);
  const payload = Buffer.from(canonicalJson(plan), 'utf-8');
  atomicWriteExclusive(target, payload);
  return target;
}

export function loadPlanFile(planId: string, dataDir: string): Record<string, unknown> {
  if (!isValidUuid(planId)) {
    throw new Error('Invalid execution plan identifier.');
  }
  const root = path.resolve(dataDir, PLAN_DIRECTORY);
  const target = path.resolve(root, `${planId}.json`);
  if (path.dirname(target) !== root) {
    throw new Error('Invalid execution plan identifier.');
  }
  if (!fs.existsSync(target)) {
    const err = new Error(planId) as Error & { code?: string };
    err.code = 'ENOENT';
    throw err;
  }
  const value = JSON.parse(fs.readFileSync(target, 'utf-8')) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value as Record<string, unknown>).plan_id !== planId) {
    throw new Error('Stored execution plan is invalid.');
  }
  return value as Record<string, unknown>;
}
