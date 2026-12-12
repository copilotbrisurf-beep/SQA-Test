import pg from 'pg';
import type { CaptureCollector } from '../evidence/capture.js';
import type { StageStatementPair } from './plans.js';

const { Client } = pg;

class RunCancelledError extends Error {
  constructor() {
    super('Run cancelled');
  }
}

export interface CancelToken {
  cancelled: boolean;
}

function quoteIdentifier(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export class PostgresExecutionAdapter {
  private readonly connections = new Map<string, pg.Client>();
  private readonly committing = new Set<string>();

  cancel(runId: string): void {
    const client = this.connections.get(runId);
    if (client && !this.committing.has(runId)) {
      client.end().catch(() => {});
    }
  }

  async execute(params: {
    runId: string;
    dsn: string;
    schemas: string[];
    stages: Record<string, StageStatementPair[]>;
    collector: CaptureCollector | null;
    cancelToken: CancelToken;
    recordEvent: (status: string, event: string, stage: string | null) => void;
  }): Promise<string> {
    if (params.cancelToken.cancelled) {
      params.recordEvent('CANCELLED', 'run_cancelled', null);
      return 'CANCELLED';
    }

    const client = new Client({
      connectionString: params.dsn,
      connectionTimeoutMillis: 10_000,
    });
    let commitAttemptedStage: string | null = null;
    this.connections.set(params.runId, client);

    try {
      await client.connect();
      if (params.cancelToken.cancelled) {
        params.recordEvent('CANCELLED', 'run_cancelled', null);
        return 'CANCELLED';
      }

      await client.query("SET statement_timeout = '30000ms'");
      await client.query("SET lock_timeout = '10000ms'");
      await client.query('SELECT pg_advisory_lock(1936747372, 1129333856)');

      for (const [stage, statements] of Object.entries(params.stages)) {
        if (params.cancelToken.cancelled) {
          params.recordEvent('CANCELLED', 'run_cancelled', stage);
          return 'CANCELLED';
        }
        params.recordEvent('RUNNING', 'stage_started', stage);

        try {
          await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
          await client.query("SELECT set_config('statement_timeout', $1, true)", ['30000ms']);
          await client.query("SELECT set_config('lock_timeout', $1, true)", ['10000ms']);
          const searchPath = params.schemas.map(quoteIdentifier).join(', ');
          await client.query(`SET LOCAL search_path TO ${searchPath}`);

          if (params.collector) {
            await params.collector.capture(client, stage, 'before');
          }

          for (const [reference, statement] of statements) {
            if (params.cancelToken.cancelled) {
              throw new RunCancelledError();
            }
            const isAssertion = Boolean(reference.is_assertion);
            try {
              await this.executeStatement(client, statement, isAssertion);
            } catch (err) {
              if (params.collector && isAssertion) {
                params.collector.assertionResult(stage, String(reference.statement_id), false);
              }
              throw err;
            }
            if (params.collector && isAssertion) {
              params.collector.assertionResult(stage, String(reference.statement_id), true);
            }
          }

          if (params.cancelToken.cancelled) {
            throw new RunCancelledError();
          }
          if (params.collector) {
            await params.collector.capture(client, stage, 'after');
          }
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            params.recordEvent('OUTCOME_UNKNOWN', 'stage_rollback_uncertain', stage);
            if (params.collector) {
              try {
                params.collector.stageFailed(stage, 'OUTCOME_UNKNOWN');
              } catch {
                params.recordEvent('OUTCOME_UNKNOWN', 'stage_evidence_unavailable', stage);
              }
            }
            return 'OUTCOME_UNKNOWN';
          }

          if (err instanceof RunCancelledError || params.cancelToken.cancelled) {
            if (params.collector) {
              try {
                params.collector.stageFailed(stage, 'ROLLED_BACK');
              } catch {
                params.recordEvent('CANCELLED', 'stage_evidence_unavailable', stage);
                return 'CANCELLED';
              }
            }
            params.recordEvent('CANCELLED', 'run_cancelled', stage);
            return 'CANCELLED';
          }

          if (params.collector) {
            try {
              params.collector.stageFailed(stage, 'ROLLED_BACK');
            } catch {
              params.recordEvent('FAILED', 'stage_evidence_unavailable', stage);
              return 'FAILED';
            }
          }
          params.recordEvent('FAILED', 'stage_failed_and_rolled_back', stage);
          return 'FAILED';
        }

        this.committing.add(params.runId);
        params.recordEvent('COMMITTING', 'stage_commit_started', stage);
        commitAttemptedStage = stage;
        try {
          await client.query('COMMIT');
          commitAttemptedStage = null;
        } catch {
          params.recordEvent('OUTCOME_UNKNOWN', 'stage_commit_outcome_unknown', stage);
          if (params.collector) {
            try {
              params.collector.stageFailed(stage, 'OUTCOME_UNKNOWN');
            } catch {
              params.recordEvent('OUTCOME_UNKNOWN', 'stage_evidence_unavailable', stage);
            }
          }
          return 'OUTCOME_UNKNOWN';
        } finally {
          this.committing.delete(params.runId);
        }

        try {
          if (params.collector) {
            params.collector.stageCommitted(stage);
          }
          params.recordEvent('RUNNING', 'stage_committed', stage);
        } catch {
          params.recordEvent('FAILED', 'stage_evidence_unavailable', stage);
          return 'FAILED';
        }
      }

      try {
        params.recordEvent('COMPLETED', 'run_completed', null);
      } catch {
        return 'OUTCOME_UNKNOWN';
      }
      return 'COMPLETED';
    } catch {
      if (commitAttemptedStage !== null) {
        try {
          params.recordEvent('OUTCOME_UNKNOWN', 'stage_commit_outcome_unknown', commitAttemptedStage);
        } catch {
          return 'OUTCOME_UNKNOWN';
        }
        if (params.collector) {
          try {
            params.collector.stageFailed(commitAttemptedStage, 'OUTCOME_UNKNOWN');
          } catch {
            params.recordEvent('OUTCOME_UNKNOWN', 'stage_evidence_unavailable', commitAttemptedStage);
          }
        }
        return 'OUTCOME_UNKNOWN';
      }
      if (params.cancelToken.cancelled) {
        params.recordEvent('CANCELLED', 'run_cancelled', null);
        return 'CANCELLED';
      }
      params.recordEvent('FAILED', 'database_connection_or_lock_failed', null);
      return 'FAILED';
    } finally {
      this.connections.delete(params.runId);
      this.committing.delete(params.runId);
      await client.end().catch(() => {});
    }
  }

  private async executeStatement(client: pg.Client, statement: Record<string, unknown>, isAssertion: boolean): Promise<void> {
    const res = await client.query({ text: String(statement.sql), rowMode: 'array' });
    if (!isAssertion) {
      return;
    }
    if (!res.fields || res.fields.length !== 1) {
      throw new Error('Assertion must return exactly one boolean column.');
    }
    if (res.rows.length !== 1 || res.rows[0].length !== 1 || res.rows[0][0] !== true) {
      throw new Error('Assertion must return exactly one row containing boolean true.');
    }
  }
}
