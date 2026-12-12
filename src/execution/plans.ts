import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseProfileStore } from '../database/profiles.js';
import { DataCaptureError, prepareCaptureQueries, validateStoredCaptureQueries } from '../evidence/capture.js';
import { canonicalSha256, loadPlanFile, loadReview, loadSnapshot, savePlanFile } from '../storage/files.js';

export const PLAN_TTL_MINUTES = 60;
const SCHEMA_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const SAFE_STATEMENT_TYPES = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'COMMENT',
]);
const DISALLOWED_TYPES = new Set([
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'CALL',
  'DO',
  'COPY',
  'VACUUM',
  'ANALYZE',
  'EXPLAIN',
  'GRANT',
  'REVOKE',
  'UNKNOWN',
  'WITH',
]);
const LEADING_COMMENTS = /^(?:(?:\s+)|(?:--[^\n]*(?:\n|$))|(?:\/\*[\s\S]*?\*\/))*/;
export const STAGES = ['backup', 'development', 'rollback'] as const;

export class ExecutionPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutionPlanError';
  }
}

function sourceProvenance(snapshot: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [
    'page_id',
    'page_version',
    'page_sha256',
    'selected_attachment_id',
    'selected_attachment_version',
    'attachment_sha256',
    'rule_set_version',
  ]) {
    out[key] = snapshot[key] ?? null;
  }
  return out;
}

export function validateScope(schemas: unknown[]): string[] {
  if (!Array.isArray(schemas) || schemas.length === 0 || schemas.length > 20) {
    throw new ExecutionPlanError('Choose between one and twenty approved PostgreSQL schemas.');
  }
  if (schemas.some((s) => typeof s !== 'string')) {
    throw new ExecutionPlanError('Schema scope contains an invalid schema name.');
  }
  const typed = schemas as string[];
  if (new Set(typed).size !== typed.length) {
    throw new ExecutionPlanError('Schema scope contains duplicates.');
  }
  for (const schema of typed) {
    if (
      !SCHEMA_PATTERN.test(schema) ||
      schema.toLowerCase() === 'information_schema' ||
      schema.toLowerCase().startsWith('pg_')
    ) {
      throw new ExecutionPlanError('Schema scope contains an invalid or system schema name.');
    }
  }
  return [...typed];
}

function validateStatement(statement: Record<string, unknown>, isAssertion: boolean): void {
  const queryType = statement.query_type;
  const sql = statement.sql;
  if (typeof queryType !== 'string') {
    throw new ExecutionPlanError('Statement type is invalid.');
  }
  if (typeof sql !== 'string' || !sql.trim()) {
    throw new ExecutionPlanError('The reviewed snapshot contains an empty SQL statement.');
  }
  if (crypto.createHash('sha256').update(sql, 'utf-8').digest('hex') !== statement.sql_sha256) {
    throw new ExecutionPlanError('The reviewed SQL no longer matches its saved hash.');
  }
  if (isAssertion) {
    if (queryType !== 'SELECT' || /^\s*WITH\b/i.test(sql.replace(LEADING_COMMENTS, ''))) {
      throw new ExecutionPlanError('An assertion must be a single SELECT statement.');
    }
    return;
  }
  if (queryType === 'SELECT') {
    throw new ExecutionPlanError('Every SELECT statement must be explicitly marked as an assertion.');
  }
  if (DISALLOWED_TYPES.has(queryType) || !SAFE_STATEMENT_TYPES.has(queryType)) {
    throw new ExecutionPlanError(`Statement type ${queryType} is not supported by the Stage C worker.`);
  }
  const normalized = sql.replace(LEADING_COMMENTS, '').replace(/\s+/g, ' ').toUpperCase();
  if (
    /^(CREATE\s+(DATABASE|TABLESPACE|EXTENSION)|DROP\s+(DATABASE|TABLESPACE|EXTENSION)|ALTER\s+SYSTEM|CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY|DROP\s+INDEX\s+CONCURRENTLY|REINDEX\s+CONCURRENTLY)\b/.test(
      normalized,
    )
  ) {
    throw new ExecutionPlanError('This PostgreSQL operation cannot run inside the approved per-stage transaction.');
  }
}

export function createExecutionPlan(params: {
  snapshotId: string;
  reviewId: string;
  profileId: string;
  schemas: string[];
  approvalConfirmed: boolean;
  recoveryAcknowledged: boolean;
  dataDir: string;
  profileStore: DatabaseProfileStore;
  captureQueries?: Array<Record<string, unknown>>;
  captureParameterSink?: (planId: string, values: Record<string, unknown[]>) => void;
}): Record<string, unknown> {
  if (!params.approvalConfirmed) {
    throw new ExecutionPlanError('Explicit operator approval is required before creating an execution plan.');
  }
  if (!params.recoveryAcknowledged) {
    throw new ExecutionPlanError('Acknowledge that prior committed stages are not automatically undone.');
  }

  let snapshot: Record<string, unknown>;
  let review: Record<string, unknown>;
  try {
    params.profileStore.getDsn(params.profileId);
    snapshot = loadSnapshot(params.snapshotId, params.dataDir);
    review = loadReview(params.reviewId, params.dataDir);
  } catch (err) {
    if (err instanceof Error && err.name === 'DatabaseProfileError') {
      throw err;
    }
    const errWithCode = err as Error & { code?: string };
    if (errWithCode.code === 'ENOENT') {
      throw new ExecutionPlanError('The selected snapshot or review record was not found locally.');
    }
    throw new ExecutionPlanError('The selected snapshot or review record is invalid.');
  }

  const snapshotHash = canonicalSha256(snapshot);
  if (review.snapshot_id !== params.snapshotId || review.snapshot_sha256 !== snapshotHash) {
    throw new ExecutionPlanError('The review does not match the current immutable snapshot.');
  }

  const snapshotStatements = snapshot.statements;
  const decisions = review.decisions;
  if (!Array.isArray(snapshotStatements) || !snapshotStatements.length || !Array.isArray(decisions)) {
    throw new ExecutionPlanError('The snapshot or review has no usable statements.');
  }

  const statementsById = new Map<string, Record<string, unknown>>();
  for (const item of snapshotStatements) {
    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string') {
      statementsById.set((item as Record<string, unknown>).id as string, item as Record<string, unknown>);
    }
  }
  const decisionsById = new Map<string, Record<string, unknown>>();
  for (const item of decisions) {
    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).statement_id === 'string') {
      decisionsById.set((item as Record<string, unknown>).statement_id as string, item as Record<string, unknown>);
    }
  }

  if (
    statementsById.size !== snapshotStatements.length ||
    decisionsById.size !== decisions.length ||
    Array.from(statementsById.keys()).some((k) => !decisionsById.has(k))
  ) {
    throw new ExecutionPlanError('Review decisions do not cover the snapshot statements exactly.');
  }

  const scopedSchemas = validateScope(params.schemas);
  let preparedCaptureQueries;
  let captureParameters: Record<string, unknown[]>;
  try {
    ({ specs: preparedCaptureQueries, parametersById: captureParameters } = prepareCaptureQueries(
      params.captureQueries,
      scopedSchemas,
    ));
  } catch (err) {
    if (err instanceof DataCaptureError) {
      throw new ExecutionPlanError(err.message);
    }
    throw err;
  }

  if (preparedCaptureQueries.length > 0 && !params.captureParameterSink) {
    throw new ExecutionPlanError('Approved capture query parameters must stay in the local execution process.');
  }

  const orderedStatements = Array.from(statementsById.entries());
  if (
    orderedStatements.some(([, stmt]) => typeof stmt.ordinal !== 'number' || !Number.isInteger(stmt.ordinal) || stmt.ordinal < 1) ||
    new Set(orderedStatements.map(([, stmt]) => stmt.ordinal)).size !== orderedStatements.length
  ) {
    throw new ExecutionPlanError('Snapshot statement ordering is invalid.');
  }
  orderedStatements.sort((a, b) => Number(a[1].ordinal) - Number(b[1].ordinal));

  const references: Array<Record<string, unknown>> = [];
  const stageAssertionSeen: Record<string, boolean> = { backup: false, development: false, rollback: false };
  const stageAssertionClosed: Record<string, boolean> = { backup: false, development: false, rollback: false };
  let previousStageIndex = -1;

  for (const [statementId, statement] of orderedStatements) {
    const decision = decisionsById.get(statementId)!;
    const stage = decision.stage;
    const isAssertion = decision.is_assertion ?? false;
    const ordinal = statement.ordinal as number;
    if (typeof stage !== 'string' || !STAGES.includes(stage as (typeof STAGES)[number]) || typeof isAssertion !== 'boolean') {
      throw new ExecutionPlanError('Review contains an invalid stage or assertion decision.');
    }
    const stageIndex = STAGES.indexOf(stage as (typeof STAGES)[number]);
    if (stageIndex < previousStageIndex) {
      throw new ExecutionPlanError('Statements must follow the approved backup, development, rollback order.');
    }
    previousStageIndex = stageIndex;
    if (decision.sql_sha256 !== statement.sql_sha256) {
      throw new ExecutionPlanError('Review statement hash does not match the imported snapshot.');
    }
    validateStatement(statement, isAssertion);
    if (isAssertion) {
      stageAssertionSeen[stage] = true;
      stageAssertionClosed[stage] = true;
    } else if (stageAssertionClosed[stage]) {
      throw new ExecutionPlanError('Assertion statements must follow all mutations within their stage.');
    }
    references.push({
      statement_id: statementId,
      stage,
      is_assertion: isAssertion,
      sql_sha256: statement.sql_sha256,
      ordinal,
    });
  }

  for (const stage of STAGES) {
    if (!references.some((r) => r.stage === stage)) {
      throw new ExecutionPlanError(`The reviewed SOP has no statements assigned to the ${stage} stage.`);
    }
    if (!stageAssertionSeen[stage]) {
      throw new ExecutionPlanError(`Add at least one explicit SELECT assertion to the ${stage} stage.`);
    }
  }

  const now = new Date();
  const plan: Record<string, unknown> = {
    plan_id: crypto.randomUUID(),
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + PLAN_TTL_MINUTES * 60_000).toISOString(),
    snapshot_id: params.snapshotId,
    snapshot_sha256: snapshotHash,
    source_provenance: sourceProvenance(snapshot),
    review_id: params.reviewId,
    profile_id: params.profileId,
    schema_scope: scopedSchemas,
    transaction_policy: 'per_stage',
    recovery_strategy: 'ROLLBACK_UNCOMMITTED_STAGE_STOP_RUN',
    recovery_acknowledged: true,
    approved: true,
    approved_at: now.toISOString(),
    statement_refs: references,
    capture_queries: preparedCaptureQueries,
    execution_enabled: true,
    publication_enabled: false,
  };

  const savedPath = savePlanFile(plan, params.dataDir);
  if (preparedCaptureQueries.length > 0 && params.captureParameterSink) {
    try {
      params.captureParameterSink(plan.plan_id as string, captureParameters);
    } catch (err) {
      if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
      throw err;
    }
  }
  return plan;
}

export function loadExecutionPlan(planId: string, dataDir: string): Record<string, unknown> {
  return loadPlanFile(planId, dataDir);
}

export type StageStatementPair = [Record<string, unknown>, Record<string, unknown>];

export function resolvePlanStatements(
  plan: Record<string, unknown>,
  dataDir: string,
): Record<string, StageStatementPair[]> {
  const expiresAtMs = Date.parse(String(plan.expires_at || ''));
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new ExecutionPlanError('Execution plan has expired; review and approve a new plan.');
  }

  let snapshot: Record<string, unknown>;
  let review: Record<string, unknown>;
  try {
    snapshot = loadSnapshot(String(plan.snapshot_id), dataDir);
    review = loadReview(String(plan.review_id), dataDir);
  } catch {
    throw new ExecutionPlanError('Stored plan, snapshot, or review is invalid or missing.');
  }

  if (
    !plan.approved ||
    plan.execution_enabled !== true ||
    plan.publication_enabled !== false ||
    plan.transaction_policy !== 'per_stage' ||
    plan.recovery_acknowledged !== true
  ) {
    throw new ExecutionPlanError('Stored plan is not eligible for execution.');
  }
  if (canonicalSha256(snapshot) !== plan.snapshot_sha256) {
    throw new ExecutionPlanError('Snapshot no longer matches the approved plan.');
  }
  if ('source_provenance' in plan && canonicalSha256(plan.source_provenance) !== canonicalSha256(sourceProvenance(snapshot))) {
    throw new ExecutionPlanError('Execution plan source provenance no longer matches the immutable snapshot.');
  }
  if (
    review.review_id !== plan.review_id ||
    review.snapshot_id !== plan.snapshot_id ||
    review.snapshot_sha256 !== plan.snapshot_sha256
  ) {
    throw new ExecutionPlanError('Review no longer matches the approved plan.');
  }

  const snapshotStatements = snapshot.statements;
  const decisionsList = review.decisions;
  const references = plan.statement_refs;
  if (!Array.isArray(snapshotStatements) || !Array.isArray(decisionsList) || !Array.isArray(references)) {
    throw new ExecutionPlanError('Plan statements or review decisions are incomplete.');
  }

  const statements = new Map<string, Record<string, unknown>>();
  for (const s of snapshotStatements) {
    if (s && typeof s === 'object' && typeof (s as Record<string, unknown>).id === 'string') {
      statements.set((s as Record<string, unknown>).id as string, s as Record<string, unknown>);
    }
  }
  const decisions = new Map<string, Record<string, unknown>>();
  for (const d of decisionsList) {
    if (d && typeof d === 'object' && typeof (d as Record<string, unknown>).statement_id === 'string') {
      decisions.set((d as Record<string, unknown>).statement_id as string, d as Record<string, unknown>);
    }
  }

  if (
    statements.size !== snapshotStatements.length ||
    decisions.size !== decisionsList.length ||
    references.length !== statements.size ||
    Array.from(statements.keys()).some((id) => !decisions.has(id))
  ) {
    throw new ExecutionPlanError('Plan statements or review decisions are incomplete.');
  }

  const resolved: Record<string, StageStatementPair[]> = { backup: [], development: [], rollback: [] };
  const seen = new Set<string>();
  let previousStageIndex = -1;
  const assertionClosed = new Set<string>();
  const assertionSeen = new Set<string>();

  for (const reference of references) {
    if (!reference || typeof reference !== 'object') {
      throw new ExecutionPlanError('Stored plan statement reference is invalid.');
    }
    const refRec = reference as Record<string, unknown>;
    const statementId = refRec.statement_id;
    if (typeof statementId !== 'string') {
      throw new ExecutionPlanError('Stored plan statement reference is invalid.');
    }
    const statement = statements.get(statementId);
    const decision = decisions.get(statementId);
    if (
      !statement ||
      !decision ||
      seen.has(statementId) ||
      refRec.sql_sha256 !== statement.sql_sha256 ||
      decision.sql_sha256 !== statement.sql_sha256 ||
      refRec.stage !== decision.stage ||
      Boolean(refRec.is_assertion) !== Boolean(decision.is_assertion) ||
      refRec.ordinal !== statement.ordinal
    ) {
      throw new ExecutionPlanError('Plan statement provenance no longer matches the reviewed SQL.');
    }
    const isAssertion = Boolean(refRec.is_assertion);
    validateStatement(statement, isAssertion);
    const stage = String(refRec.stage);
    if (!(stage in resolved)) {
      throw new ExecutionPlanError('Stored plan contains an invalid statement stage.');
    }
    const stageIndex = STAGES.indexOf(stage as (typeof STAGES)[number]);
    if (stageIndex < previousStageIndex || (assertionClosed.has(stage) && !isAssertion)) {
      throw new ExecutionPlanError('Stored plan stage or assertion order is invalid.');
    }
    previousStageIndex = stageIndex;
    if (isAssertion) {
      assertionSeen.add(stage);
      assertionClosed.add(stage);
    }
    seen.add(statementId);
    resolved[stage].push([refRec, statement]);
  }

  if (seen.size !== statements.size || STAGES.some((s) => resolved[s].length === 0) || assertionSeen.size !== STAGES.length) {
    throw new ExecutionPlanError('Plan does not cover all SOP statements and stages.');
  }

  validateScope(plan.schema_scope as unknown[]);
  try {
    validateStoredCaptureQueries(plan);
  } catch (err) {
    if (err instanceof DataCaptureError) {
      throw new ExecutionPlanError(err.message);
    }
    throw err;
  }

  return resolved;
}
