import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseProfileError, DatabaseProfileStore } from '../database/profiles.js';
import {
  CaptureCollector,
  CaptureQuerySpec,
  DataCaptureError,
  validateCaptureParameters,
  validateStoredCaptureQueries,
} from '../evidence/capture.js';
import { CLAIM_DIRECTORY, isValidUuid, loadEvidence, RUN_DIRECTORY } from '../storage/files.js';
import { ExecutionPlanError, loadExecutionPlan, resolvePlanStatements, StageStatementPair } from './plans.js';
import { CancelToken, PostgresExecutionAdapter } from './postgres.js';

export const CAPTURE_PARAMETER_TTL_MS = 3600 * 1000;
export const MAX_PENDING_CAPTURE_PLANS = 5;
const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'OUTCOME_UNKNOWN']);

export class ExecutionRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutionRunError';
  }
}

export class ExecutionManager {
  readonly dataDir: string;
  profileStore: DatabaseProfileStore | null;
  readonly adapter: PostgresExecutionAdapter;
  private readonly active = new Map<string, { cancelToken: CancelToken; targetKey: string }>();
  private readonly targets = new Set<string>();
  private readonly captureParameters = new Map<string, { createdAt: number; values: Record<string, unknown[]> }>();
  private readonly captureTimers = new Map<string, NodeJS.Timeout>();

  constructor(dataDir: string, profileStore: DatabaseProfileStore | null, adapter?: PostgresExecutionAdapter) {
    this.dataDir = dataDir;
    this.profileStore = profileStore;
    this.adapter = adapter || new PostgresExecutionAdapter();
  }

  storeCaptureParameters(planId: string, values: Record<string, unknown[]>): void {
    if (!isValidUuid(planId)) {
      throw new ExecutionRunError('Execution plan identifier is invalid.');
    }
    this.expireCaptureParameters();
    if (!this.captureParameters.has(planId) && this.captureParameters.size >= MAX_PENDING_CAPTURE_PLANS) {
      throw new ExecutionRunError('Too many pending capture plans; run one or wait for one to expire.');
    }
    const createdAt = Date.now();
    this.captureParameters.set(planId, { createdAt, values });
    const prev = this.captureTimers.get(planId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      const current = this.captureParameters.get(planId);
      if (current && current.createdAt === createdAt) {
        this.captureParameters.delete(planId);
      }
      this.captureTimers.delete(planId);
    }, CAPTURE_PARAMETER_TTL_MS);
    timer.unref();
    this.captureTimers.set(planId, timer);
  }

  start(planId: string): { run_id: string; status: string } {
    if (!this.profileStore) {
      throw new ExecutionRunError('A secure OS keyring is required for database execution.');
    }

    let plan: Record<string, unknown>;
    let stages: Record<string, StageStatementPair[]>;
    let profileId: string;
    let schemas: string[];
    let dsn: string;

    try {
      plan = loadExecutionPlan(planId, this.dataDir);
      stages = resolvePlanStatements(plan, this.dataDir);
      profileId = String(plan.profile_id);
      schemas = (plan.schema_scope as string[]) || [];
      dsn = this.profileStore.getDsn(profileId);
    } catch (err) {
      if (err instanceof ExecutionPlanError || err instanceof DatabaseProfileError) {
        throw new ExecutionRunError(err.message);
      }
      throw new ExecutionRunError(err instanceof Error ? err.message : 'Execution plan is invalid.');
    }

    let captureSpecs: CaptureQuerySpec[];
    let captureParams: Record<string, unknown[]> = {};
    try {
      captureSpecs = validateStoredCaptureQueries(plan);
      if (captureSpecs.length > 0) {
        this.expireCaptureParameters();
        const stored = this.captureParameters.get(planId);
        if (!stored) {
          throw new DataCaptureError('Capture parameters are unavailable; create a new plan in this runtime.');
        }
        captureParams = validateCaptureParameters(captureSpecs, stored.values);
      }
    } catch (err) {
      if (err instanceof DataCaptureError) {
        throw new ExecutionRunError(err.message);
      }
      throw err;
    }

    const targetKey = `${profileId}::${schemas.join(',')}`;
    if (this.targets.has(targetKey)) {
      throw new ExecutionRunError('A run is already active for this database profile and schema scope.');
    }

    const runId = crypto.randomUUID();
    const cancelToken: CancelToken = { cancelled: false };
    this.claimPlan(planId, runId);
    this.captureParameters.delete(planId);
    const timer = this.captureTimers.get(planId);
    if (timer) {
      clearTimeout(timer);
      this.captureTimers.delete(planId);
    }
    this.targets.add(targetKey);
    this.active.set(runId, { cancelToken, targetKey });

    try {
      this.recordEvent(runId, 'QUEUED', 'run_queued', null, planId);
      void this.runAsync(runId, plan, dsn, stages, captureSpecs, captureParams, cancelToken, targetKey);
    } catch (err) {
      this.active.delete(runId);
      this.targets.delete(targetKey);
      throw err;
    }

    return { run_id: runId, status: 'QUEUED' };
  }

  private async runAsync(
    runId: string,
    plan: Record<string, unknown>,
    dsn: string,
    stages: Record<string, StageStatementPair[]>,
    captureSpecs: CaptureQuerySpec[],
    captureParams: Record<string, unknown[]>,
    cancelToken: CancelToken,
    targetKey: string,
  ): Promise<void> {
    let latestStatus: string | null = null;
    let collector: CaptureCollector | null = null;

    const record = (status: string, event: string, stage: string | null): void => {
      this.recordEvent(runId, status, event, stage, String(plan.plan_id));
      latestStatus = status;
    };

    try {
      record('RUNNING', 'run_started', null);
      collector = new CaptureCollector({
        runId,
        plan,
        captureQueries: captureSpecs,
        captureParameters: captureParams,
        dataDir: this.dataDir,
      });
      const finalStatus = await this.adapter.execute({
        runId,
        dsn,
        schemas: (plan.schema_scope as string[]) || [],
        stages,
        collector,
        cancelToken,
        recordEvent: record,
      });
      if (!TERMINAL_STATUSES.has(finalStatus)) {
        throw new Error('The execution adapter returned an invalid terminal status.');
      }
      collector.finish(finalStatus);
    } catch {
      if (!latestStatus || !TERMINAL_STATUSES.has(latestStatus)) {
        record('FAILED', 'worker_failed', null);
      }
      if (collector) {
        try {
          collector.finish(latestStatus || 'FAILED');
        } catch {
          record(latestStatus || 'FAILED', 'evidence_persist_failed', null);
        }
      }
    } finally {
      for (const key of Object.keys(captureParams)) {
        delete captureParams[key];
      }
      this.active.delete(runId);
      this.targets.delete(targetKey);
    }
  }

  status(runId: string): Record<string, unknown> {
    const target = this.runFile(runId);
    if (!fs.existsSync(target)) {
      const err = new Error(runId) as Error & { code?: string };
      err.code = 'ENOENT';
      throw err;
    }
    let events: Array<Record<string, unknown>>;
    try {
      const lines = fs.readFileSync(target, 'utf-8').split('\n').filter((l) => l.trim());
      events = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    } catch {
      throw new ExecutionRunError('Stored execution status is invalid or unavailable.');
    }
    if (!events.length) {
      throw new ExecutionRunError('Stored execution status is empty.');
    }
    const latest = events[events.length - 1];
    const isActive = this.active.has(runId);
    let status = latest.status;
    if (typeof status !== 'string') {
      throw new ExecutionRunError('Stored execution status is invalid.');
    }
    if (!TERMINAL_STATUSES.has(status) && !isActive) {
      status = 'OUTCOME_UNKNOWN';
    }
    return {
      run_id: runId,
      plan_id: latest.plan_id ?? null,
      status,
      stage: latest.stage ?? null,
      event: latest.event ?? null,
      updated_at: latest.timestamp ?? null,
      events: events.map((e) => ({ status: e.status, event: e.event, stage: e.stage })),
    };
  }

  evidence(runId: string): Record<string, unknown> {
    try {
      return loadEvidence(runId, this.dataDir);
    } catch {
      throw new ExecutionRunError('Evidence is not available for this run.');
    }
  }

  cancel(runId: string): { run_id: string; status: string } {
    const active = this.active.get(runId);
    if (!active) {
      const state = this.status(runId);
      return { run_id: runId, status: String(state.status) };
    }
    active.cancelToken.cancelled = true;
    try {
      this.adapter.cancel(runId);
    } catch {
      throw new ExecutionRunError('The database query could not be signalled for cancellation.');
    }
    return { run_id: runId, status: 'CANCEL_REQUESTED' };
  }

  private expireCaptureParameters(): void {
    const now = Date.now();
    for (const [planId, entry] of this.captureParameters.entries()) {
      if (now - entry.createdAt > CAPTURE_PARAMETER_TTL_MS) {
        this.captureParameters.delete(planId);
        const timer = this.captureTimers.get(planId);
        if (timer) {
          clearTimeout(timer);
          this.captureTimers.delete(planId);
        }
      }
    }
  }

  private recordEvent(
    runId: string,
    status: string,
    event: string,
    stage: string | null,
    planId: string | null = null,
  ): void {
    const root = path.join(path.resolve(this.dataDir), RUN_DIRECTORY);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const target = this.runFile(runId);
    const line =
      JSON.stringify({
        timestamp: new Date().toISOString(),
        status,
        event,
        stage,
        plan_id: planId,
      }) + '\n';
    fs.appendFileSync(target, line, { encoding: 'utf-8', mode: 0o600 });
  }

  private claimPlan(planId: string, runId: string): void {
    const root = path.join(path.resolve(this.dataDir), CLAIM_DIRECTORY);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const target = path.join(root, `${planId}.json`);
    const payload = JSON.stringify({
      plan_id: planId,
      run_id: runId,
      claimed_at: new Date().toISOString(),
    });
    try {
      fs.writeFileSync(target, payload, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        throw new ExecutionRunError('This approved plan has already been used; create and approve a new plan.');
      }
      throw err;
    }
  }

  private runFile(runId: string): string {
    if (!isValidUuid(runId)) {
      throw new Error('Invalid run identifier.');
    }
    const root = path.resolve(this.dataDir, RUN_DIRECTORY);
    const target = path.resolve(root, `${runId}.jsonl`);
    if (path.dirname(target) !== root) {
      throw new Error('Invalid run identifier.');
    }
    return target;
  }
}
