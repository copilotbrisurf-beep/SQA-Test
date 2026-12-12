import crypto from 'node:crypto';
import type { Client } from 'pg';
import { splitSqlStatements } from '../sop/sqlImport.js';
import { canonicalJson, MAX_EVIDENCE_BYTES, saveEvidence } from '../storage/files.js';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const LEADING_COMMENTS = /^(?:(?:\s+)|(?:--[^\n]*(?:\n|$))|(?:\/\*[\s\S]*?\*\/))*/;
const SIDE_EFFECT_FUNCTION =
  /\b(?:nextval|setval|set_config|pg_advisory_[A-Za-z0-9_]+|pg_notify|pg_cancel_backend|pg_terminate_backend|pg_reload_conf|lo_import|lo_export|dblink(?:_[A-Za-z0-9_]+)?|pg_sleep)\s*\(/i;
const STAGES = new Set(['backup', 'development', 'rollback']);

export const MAX_CAPTURE_QUERIES = 20;
export const MAX_CAPTURE_ROWS = 250;
export const MAX_CAPTURE_COLUMNS = 64;
export const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
export const MAX_METADATA_ROWS = 10000;

export class DataCaptureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataCaptureError';
  }
}

export interface CaptureQuerySpec {
  capture_id: string;
  stage: string;
  schema_name: string;
  table_name: string;
  key_columns: string[];
  sql: string;
  sql_sha256: string;
  parameter_count: number;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validateCaptureQuery(
  value: Record<string, unknown>,
  schemas: string[],
  captureIdOverride?: string,
): { spec: CaptureQuerySpec; parameters: unknown[] } {
  const stage = value.stage;
  const schemaName = value.schema_name;
  const tableName = value.table_name;
  const keyColumns = value.key_columns;
  const query = value.sql;
  const hasParameters = 'parameters' in value;
  const storedParamCount = !hasParameters ? value.parameter_count : null;
  const parameters = value.parameters ?? [];

  if (typeof stage !== 'string' || !STAGES.has(stage)) {
    throw new DataCaptureError('Capture query must be assigned to a valid SOP stage.');
  }
  if (
    typeof schemaName !== 'string' ||
    !IDENTIFIER.test(schemaName) ||
    !schemas.includes(schemaName) ||
    typeof tableName !== 'string' ||
    !IDENTIFIER.test(tableName)
  ) {
    throw new DataCaptureError('Capture query must identify a valid table in the approved schema scope.');
  }
  if (
    !Array.isArray(keyColumns) ||
    keyColumns.length === 0 ||
    keyColumns.length > 10 ||
    keyColumns.some((c) => typeof c !== 'string' || !IDENTIFIER.test(c)) ||
    new Set(keyColumns).size !== keyColumns.length
  ) {
    throw new DataCaptureError('Capture query must specify one to ten unique key column names.');
  }
  if (typeof query !== 'string' || !query.trim() || query.length > 16384) {
    throw new DataCaptureError('Capture query must contain at most 16 KB of SQL.');
  }
  const { statements, warnings } = splitSqlStatements(query);
  const normalized = query.replace(LEADING_COMMENTS, '').trim();
  if (
    warnings.length > 0 ||
    statements.length !== 1 ||
    !/^SELECT\b/i.test(normalized) ||
    /^SELECT\b[\s\S]*?\bINTO\b/i.test(normalized) ||
    /\bFOR\s+(UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b/i.test(normalized)
  ) {
    throw new DataCaptureError('Capture must be a single read-only SELECT without SELECT INTO or row locks.');
  }
  if (SIDE_EFFECT_FUNCTION.test(normalized)) {
    throw new DataCaptureError('Capture query uses a blocked PostgreSQL function with possible side effects.');
  }

  let parameterCount: number;
  if (storedParamCount === null) {
    if (!Array.isArray(parameters) || parameters.length > 100) {
      throw new DataCaptureError('Capture query supports at most 100 positional parameters.');
    }
    for (const p of parameters) {
      const ok =
        p === null ||
        typeof p === 'string' ||
        typeof p === 'boolean' ||
        (typeof p === 'number' && Number.isFinite(p));
      if (!ok || (typeof p === 'string' && p.length > 2048)) {
        throw new DataCaptureError('Capture parameters must be bounded scalar values.');
      }
    }
    parameterCount = parameters.length;
  } else {
    if (typeof storedParamCount !== 'number' || !Number.isInteger(storedParamCount) || storedParamCount < 0 || storedParamCount > 100) {
      throw new DataCaptureError('Stored capture parameter count is invalid.');
    }
    parameterCount = storedParamCount;
  }

  const placeholders = query.match(/(?<!%)%s/g) || [];
  if (placeholders.length !== parameterCount) {
    throw new DataCaptureError('Capture query placeholders must match the supplied parameter count.');
  }

  const digest = crypto.createHash('sha256').update(query, 'utf-8').digest('hex');
  if (value.sql_sha256 !== undefined && value.sql_sha256 !== null && value.sql_sha256 !== digest) {
    throw new DataCaptureError('Capture query no longer matches its saved hash.');
  }

  let captureId = captureIdOverride;
  if (!captureId) {
    captureId = crypto.randomUUID();
  } else if (!UUID_REGEX.test(captureId)) {
    throw new DataCaptureError('Capture query identifier is invalid.');
  }

  return {
    spec: {
      capture_id: captureId,
      stage,
      schema_name: schemaName,
      table_name: tableName,
      key_columns: keyColumns as string[],
      sql: query,
      sql_sha256: digest,
      parameter_count: parameterCount,
    },
    parameters: Array.isArray(parameters) ? parameters : [],
  };
}

export function prepareCaptureQueries(
  values: Array<Record<string, unknown>> | undefined | null,
  schemas: string[],
): { specs: CaptureQuerySpec[]; parametersById: Record<string, unknown[]> } {
  if (!values) {
    return { specs: [], parametersById: {} };
  }
  if (!Array.isArray(values) || values.length > MAX_CAPTURE_QUERIES) {
    throw new DataCaptureError(`At most ${MAX_CAPTURE_QUERIES} approved capture queries are allowed.`);
  }
  const specs: CaptureQuerySpec[] = [];
  const parametersById: Record<string, unknown[]> = {};
  for (const val of values) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new DataCaptureError('Capture query specification is invalid.');
    }
    const { spec, parameters } = validateCaptureQuery(val, schemas);
    specs.push(spec);
    parametersById[spec.capture_id] = parameters;
  }
  return { specs, parametersById };
}

export function validateStoredCaptureQueries(plan: Record<string, unknown>): CaptureQuerySpec[] {
  const rawSpecs = plan.capture_queries ?? [];
  const schemas = plan.schema_scope;
  if (!Array.isArray(rawSpecs) || !Array.isArray(schemas) || rawSpecs.length > MAX_CAPTURE_QUERIES) {
    throw new DataCaptureError('Stored capture query configuration is invalid.');
  }
  const result: CaptureQuerySpec[] = [];
  const seen = new Set<string>();
  for (const raw of rawSpecs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DataCaptureError('Stored capture query configuration is invalid.');
    }
    const rec = raw as Record<string, unknown>;
    const capId = typeof rec.capture_id === 'string' ? rec.capture_id : undefined;
    const { spec, parameters } = validateCaptureQuery(rec, schemas as string[], capId);
    if (parameters.length > 0 || rec.parameter_count !== spec.parameter_count || seen.has(spec.capture_id)) {
      throw new DataCaptureError('Capture query parameter metadata is invalid.');
    }
    seen.add(spec.capture_id);
    result.push(spec);
  }
  return result;
}

export function validateCaptureParameters(
  specs: CaptureQuerySpec[],
  parametersById: Record<string, unknown[]>,
): Record<string, unknown[]> {
  const specIds = new Set(specs.map((s) => s.capture_id));
  const paramKeys = new Set(Object.keys(parametersById));
  if (specIds.size !== paramKeys.size || Array.from(specIds).some((id) => !paramKeys.has(id))) {
    throw new DataCaptureError('Capture parameters do not match the approved query set.');
  }
  const result: Record<string, unknown[]> = {};
  for (const spec of specs) {
    const values = parametersById[spec.capture_id];
    if (!Array.isArray(values) || values.length !== spec.parameter_count) {
      throw new DataCaptureError('Capture query parameter count does not match the approved plan.');
    }
    result[spec.capture_id] = values;
  }
  return result;
}

function toPgPlaceholders(sql: string): string {
  let idx = 0;
  return sql.replace(/(?<!%)%s/g, () => {
    idx += 1;
    return `$${idx}`;
  });
}

function safeValue(value: unknown, depth = 0): unknown {
  if (depth > 8) {
    throw new DataCaptureError('Capture result contains an excessively nested value.');
  }
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (value.length > 8192) {
      throw new DataCaptureError('Capture result contains a value that exceeds the local evidence limit.');
    }
    return value;
  }
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new DataCaptureError('Capture result contains an unsupported numeric value.');
    }
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    if (value.length > 8192) {
      throw new DataCaptureError('Capture result contains a value that exceeds the local evidence limit.');
    }
    return { bytes_sha256: crypto.createHash('sha256').update(value).digest('hex') };
  }
  if (Array.isArray(value)) {
    if (value.length > 1000) {
      throw new DataCaptureError('Capture result contains an oversized array.');
    }
    return value.map((item) => safeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 1000) {
      throw new DataCaptureError('Capture result contains an oversized object.');
    }
    const result: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      if (key.length > 1024) {
        throw new DataCaptureError('Capture result contains an oversized object key.');
      }
      result[key] = safeValue(item, depth + 1);
    }
    return result;
  }
  throw new DataCaptureError('Capture result contains a value type that cannot be safely fingerprinted.');
}

function valueSize(value: unknown, depth = 0): number {
  if (depth > 8) throw new DataCaptureError('Capture result contains an excessively nested value.');
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf-8');
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.length;
  if (value instanceof Date) return value.toISOString().length;
  if (Array.isArray(value)) return value.reduce((acc, v) => acc + valueSize(v, depth + 1), 0);
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).reduce(
      (acc, [k, v]) => acc + Buffer.byteLength(k, 'utf-8') + valueSize(v, depth + 1),
      0,
    );
  }
  return Buffer.byteLength(canonicalJson(safeValue(value, depth)), 'utf-8');
}

function fingerprint(secret: Buffer, value: unknown): string {
  return crypto.createHmac('sha256', secret).update(canonicalJson(value), 'utf-8').digest('hex');
}

async function readRows(
  client: Client,
  query: string,
  parameters: unknown[],
  limit: number,
): Promise<{ columns: string[]; rows: Array<Record<string, unknown>> }> {
  const res = await client.query(query, parameters);
  if (!res.fields || res.fields.length === 0) {
    throw new DataCaptureError('Capture query did not return tabular data.');
  }
  if (res.rows.length > limit) {
    throw new DataCaptureError('Capture result exceeded the approved local evidence limit.');
  }
  return {
    columns: res.fields.map((f) => f.name),
    rows: res.rows as Array<Record<string, unknown>>,
  };
}

export async function metadataSnapshot(client: Client, schemas: string[]): Promise<Record<string, unknown>> {
  const queries: Record<string, string> = {
    relations: `
      SELECT n.nspname, c.relname, c.relkind, c.relpersistence, c.relrowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
      ORDER BY n.nspname, c.relname`,
    columns: `
      SELECT n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS format_type,
             a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid) AS pg_get_expr
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY n.nspname, c.relname, a.attnum`,
    indexes: `
      SELECT n.nspname AS schema_name, t.relname AS table_name, i.relname AS index_name,
             x.indisunique, x.indisprimary, x.indisvalid,
             pg_get_indexdef(x.indexrelid) AS definition
      FROM pg_index x
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = ANY($1)
      ORDER BY n.nspname, t.relname, i.relname`,
    constraints: `
      SELECT n.nspname AS schema_name, t.relname AS table_name, c.conname AS constraint_name,
             c.contype, c.convalidated, pg_get_constraintdef(c.oid, true) AS definition
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = ANY($1)
      ORDER BY n.nspname, t.relname, c.conname`,
    routines: `
      SELECT n.nspname AS schema_name, p.proname AS routine_name,
             pg_get_function_identity_arguments(p.oid) AS identity_args,
             pg_get_function_result(p.oid) AS result_type, p.prokind, p.prosecdef,
             pg_get_functiondef(p.oid) AS definition
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY($1)
      ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)`,
    unique_keys: `
      SELECT n.nspname AS schema_name, t.relname AS table_name, i.relname AS index_name,
             array_agg(a.attname ORDER BY k.ordinality) AS key_columns
      FROM pg_index x
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ordinality)
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
      WHERE n.nspname = ANY($1) AND x.indisunique AND x.indisvalid
        AND x.indpred IS NULL AND x.indexprs IS NULL
      GROUP BY n.nspname, t.relname, i.relname
      ORDER BY n.nspname, t.relname, i.relname`,
  };

  const raw: Record<string, Array<Record<string, unknown>>> = {};
  for (const [name, q] of Object.entries(queries)) {
    const { rows } = await readRows(client, q, [schemas], MAX_METADATA_ROWS);
    raw[name] = rows;
  }

  const relations: Record<string, unknown> = {};
  for (const row of raw.relations) {
    relations[`${row.nspname}.${row.relname}`] = {
      kind: row.relkind,
      persistence: row.relpersistence,
      row_security: row.relrowsecurity,
    };
  }

  const columns: Record<string, unknown> = {};
  for (const row of raw.columns) {
    const def = typeof row.pg_get_expr === 'string' ? row.pg_get_expr : '';
    columns[`${row.nspname}.${row.relname}.${row.attname}`] = {
      type: row.format_type,
      not_null: row.attnotnull,
      identity: row.attidentity,
      generated: row.attgenerated,
      default_sha256: def ? crypto.createHash('sha256').update(def, 'utf-8').digest('hex') : null,
    };
  }

  const indexes: Record<string, unknown> = {};
  for (const row of raw.indexes) {
    indexes[`${row.schema_name}.${row.table_name}.${row.index_name}`] = {
      unique: row.indisunique,
      primary: row.indisprimary,
      valid: row.indisvalid,
      definition_sha256: crypto.createHash('sha256').update(String(row.definition || ''), 'utf-8').digest('hex'),
    };
  }

  const constraints: Record<string, unknown> = {};
  for (const row of raw.constraints) {
    constraints[`${row.schema_name}.${row.table_name}.${row.constraint_name}`] = {
      kind: row.contype,
      validated: row.convalidated,
      definition_sha256: crypto.createHash('sha256').update(String(row.definition || ''), 'utf-8').digest('hex'),
    };
  }

  const routines: Record<string, unknown> = {};
  for (const row of raw.routines) {
    routines[`${row.schema_name}.${row.routine_name}(${row.identity_args})`] = {
      result: row.result_type,
      kind: row.prokind,
      security_definer: row.prosecdef,
      definition_sha256: crypto.createHash('sha256').update(String(row.definition || ''), 'utf-8').digest('hex'),
    };
  }

  const uniqueKeys: Record<string, unknown> = {};
  const uniqueKeyLookup: Record<string, string[][]> = {};
  for (const row of raw.unique_keys) {
    const relKey = `${row.schema_name}.${row.table_name}`;
    const cols = Array.isArray(row.key_columns) ? row.key_columns.map(String) : [];
    uniqueKeyLookup[relKey] = uniqueKeyLookup[relKey] || [];
    uniqueKeyLookup[relKey].push(cols);
    uniqueKeys[`${relKey}.${row.index_name}`] = { columns: cols };
  }

  const total =
    Object.keys(relations).length +
    Object.keys(columns).length +
    Object.keys(indexes).length +
    Object.keys(constraints).length +
    Object.keys(routines).length +
    Object.keys(uniqueKeys).length;
  if (total > MAX_METADATA_ROWS) {
    throw new DataCaptureError('Approved schema metadata exceeded the local evidence limit.');
  }

  return {
    relations,
    columns,
    indexes,
    constraints,
    routines,
    unique_keys: uniqueKeys,
    unique_key_lookup: uniqueKeyLookup,
  };
}

async function explainCaptureQuery(
  client: Client,
  spec: CaptureQuerySpec,
  parameters: unknown[],
  schemas: string[],
): Promise<void> {
  const pgSql = toPgPlaceholders(spec.sql);
  const { rows } = await readRows(client, `EXPLAIN (FORMAT JSON) ${pgSql}`, parameters, 1);
  if (!rows.length) {
    throw new DataCaptureError('Capture query could not be safely planned.');
  }
  const firstVal = Object.values(rows[0])[0];
  const planValue = typeof firstVal === 'string' ? JSON.parse(firstVal) : firstVal;
  if (!Array.isArray(planValue) || !planValue.length || typeof planValue[0] !== 'object') {
    throw new DataCaptureError('Capture query plan is invalid.');
  }

  const nodes: Array<Record<string, unknown>> = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    nodes.push(rec);
    if (Array.isArray(rec.Plans)) {
      rec.Plans.forEach(visit);
    }
  };
  visit((planValue[0] as Record<string, unknown>).Plan);

  const relationMatches = nodes.filter(
    (n) => n.Schema === spec.schema_name && n['Relation Name'] === spec.table_name,
  );
  if (!relationMatches.length) {
    throw new DataCaptureError('Capture query plan does not reference its approved table.');
  }
  if (
    nodes.some(
      (n) =>
        (n['Node Type'] === 'Seq Scan' || n['Node Type'] === 'Parallel Seq Scan') &&
        typeof n.Schema === 'string' &&
        schemas.includes(n.Schema),
    )
  ) {
    throw new DataCaptureError('Capture query plan would scan a full table in the approved schema scope.');
  }
}

async function captureRows(
  client: Client,
  spec: CaptureQuerySpec,
  parameters: unknown[],
  metadata: Record<string, unknown>,
  secret: Buffer,
  schemas: string[],
): Promise<Record<string, unknown>> {
  const relation = `${spec.schema_name}.${spec.table_name}`;
  const relations = (metadata.relations as Record<string, unknown>) || {};
  if (!(relation in relations)) {
    return { status: 'TABLE_ABSENT', row_count: 0, rows: [] };
  }
  const uniqueKeys = ((metadata.unique_key_lookup as Record<string, string[][]>) || {})[relation] || [];
  if (!uniqueKeys.some((k) => k.length === spec.key_columns.length && k.every((col, i) => col === spec.key_columns[i]))) {
    throw new DataCaptureError('The selected capture columns are not a discovered primary/unique key.');
  }
  await explainCaptureQuery(client, spec, parameters, schemas);

  const pgSql = toPgPlaceholders(spec.sql);
  const { columns, rows } = await readRows(client, pgSql, parameters, MAX_CAPTURE_ROWS);
  if (
    columns.length > MAX_CAPTURE_COLUMNS ||
    new Set(columns).size !== columns.length ||
    spec.key_columns.some((k) => !columns.includes(k))
  ) {
    throw new DataCaptureError('Capture query must return at most 64 uniquely named columns including its stable key.');
  }

  const captured: Array<{
    key_fingerprint: string;
    row_fingerprint: string;
    column_fingerprints: Record<string, string>;
  }> = [];
  const seenKeys = new Set<string>();
  let byteCount = 0;

  for (const row of rows) {
    const safeRow: Record<string, unknown> = {};
    for (const col of columns) {
      safeRow[col] = safeValue(row[col]);
      byteCount += valueSize(row[col]);
    }
    if (byteCount > MAX_CAPTURE_BYTES) {
      throw new DataCaptureError('Capture results exceeded the local evidence size limit.');
    }
    const key = spec.key_columns.map((c) => safeRow[c]);
    if (key.some((v) => v === null)) {
      throw new DataCaptureError('Capture query returned a null value for a stable key.');
    }
    const keyFp = fingerprint(secret, [relation, key]);
    if (seenKeys.has(keyFp)) {
      throw new DataCaptureError('Capture query returned duplicate values for its stable key.');
    }
    seenKeys.add(keyFp);
    const colFps: Record<string, string> = {};
    for (const col of columns) {
      colFps[col] = fingerprint(secret, [col, safeRow[col]]);
    }
    captured.push({
      key_fingerprint: keyFp,
      row_fingerprint: fingerprint(secret, safeRow),
      column_fingerprints: colFps,
    });
  }

  captured.sort((a, b) => a.key_fingerprint.localeCompare(b.key_fingerprint));
  return { status: 'COMPLETE', row_count: captured.length, rows: captured };
}

function diffMetadata(before: Record<string, unknown>, after: Record<string, unknown>): Array<Record<string, unknown>> {
  const changes: Array<Record<string, unknown>> = [];
  const categories = ['relations', 'columns', 'indexes', 'constraints', 'routines', 'unique_keys'];
  for (const category of categories) {
    const oldMap = (before[category] as Record<string, Record<string, unknown>>) || {};
    const newMap = (after[category] as Record<string, Record<string, unknown>>) || {};
    const allIds = Array.from(new Set([...Object.keys(oldMap), ...Object.keys(newMap)])).sort();
    for (const objectId of allIds) {
      if (!(objectId in oldMap)) {
        changes.push({ object_type: category, object: objectId, status: 'ADDED' });
      } else if (!(objectId in newMap)) {
        changes.push({ object_type: category, object: objectId, status: 'REMOVED' });
      } else if (canonicalJson(oldMap[objectId]) !== canonicalJson(newMap[objectId])) {
        const oldFields = oldMap[objectId];
        const newFields = newMap[objectId];
        const changedFields = Array.from(new Set([...Object.keys(oldFields), ...Object.keys(newFields)]))
          .filter((k) => canonicalJson(oldFields[k]) !== canonicalJson(newFields[k]))
          .sort();
        changes.push({
          object_type: category,
          object: objectId,
          status: 'MODIFIED',
          changed_fields: changedFields,
        });
      }
    }
  }
  if (!changes.length) {
    changes.push({ object_type: 'metadata', object: 'approved_schema_scope', status: 'UNCHANGED' });
  }
  return changes;
}

function diffRows(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  spec: CaptureQuerySpec,
): Array<Record<string, unknown>> {
  if (!['COMPLETE', 'TABLE_ABSENT'].includes(String(before.status)) || !['COMPLETE', 'TABLE_ABSENT'].includes(String(after.status))) {
    return [{ capture_id: spec.capture_id, status: 'INCOMPLETE' }];
  }
  const oldRows = new Map(
    ((before.rows as Array<Record<string, unknown>>) || []).map((r) => [String(r.key_fingerprint), r]),
  );
  const newRows = new Map(
    ((after.rows as Array<Record<string, unknown>>) || []).map((r) => [String(r.key_fingerprint), r]),
  );
  const fps = Array.from(new Set([...oldRows.keys(), ...newRows.keys()])).sort();
  const changes: Array<Record<string, unknown>> = [];
  for (const fp of fps) {
    const oldRow = oldRows.get(fp);
    const newRow = newRows.get(fp);
    if (!oldRow) {
      changes.push({ capture_id: spec.capture_id, key_fingerprint: fp, status: 'ROW_ADDED' });
    } else if (!newRow) {
      changes.push({ capture_id: spec.capture_id, key_fingerprint: fp, status: 'ROW_REMOVED' });
    } else {
      const beforeCols = (oldRow.column_fingerprints as Record<string, unknown>) || {};
      const afterCols = (newRow.column_fingerprints as Record<string, unknown>) || {};
      const changedColumns = Array.from(new Set([...Object.keys(beforeCols), ...Object.keys(afterCols)]))
        .filter((name) => beforeCols[name] !== afterCols[name])
        .sort();
      if (changedColumns.length) {
        changes.push({
          capture_id: spec.capture_id,
          key_fingerprint: fp,
          status: 'ROW_MODIFIED',
          changed_columns: changedColumns,
        });
      } else {
        changes.push({ capture_id: spec.capture_id, key_fingerprint: fp, status: 'UNCHANGED' });
      }
    }
  }
  return changes;
}

export class CaptureCollector {
  readonly runId: string;
  readonly plan: Record<string, unknown>;
  readonly schemas: string[];
  readonly specs: CaptureQuerySpec[];
  readonly parameters: Record<string, unknown[]>;
  readonly dataDir: string;
  private readonly fingerprintSecret = crypto.randomBytes(32);
  private readonly stageData: Record<string, Record<string, unknown>> = {};
  readonly document: Record<string, unknown>;

  constructor(params: {
    runId: string;
    plan: Record<string, unknown>;
    captureQueries: CaptureQuerySpec[];
    captureParameters: Record<string, unknown[]>;
    dataDir: string;
  }) {
    this.runId = params.runId;
    this.plan = params.plan;
    this.schemas = (params.plan.schema_scope as string[]) || [];
    this.specs = params.captureQueries;
    this.parameters = params.captureParameters;
    this.dataDir = params.dataDir;
    this.document = {
      run_id: params.runId,
      plan_id: params.plan.plan_id,
      snapshot_id: params.plan.snapshot_id,
      snapshot_sha256: params.plan.snapshot_sha256,
      source: params.plan.source_provenance || {},
      profile_id: params.plan.profile_id,
      schema_scope: [...this.schemas],
      recovery: {
        transaction_policy: params.plan.transaction_policy || 'per_stage',
        recovery_strategy: params.plan.recovery_strategy || 'ROLLBACK_UNCOMMITTED_STAGE_STOP_RUN',
        recovery_acknowledged: Boolean(params.plan.recovery_acknowledged),
      },
      created_at: new Date().toISOString(),
      status: 'RUNNING',
      stages: {},
      publication: { status: 'NOT_CONFIGURED' },
    };
    saveEvidence(this.document, this.dataDir);
  }

  async capture(client: Client, stage: string, phase: 'before' | 'after'): Promise<void> {
    const metadata = await metadataSnapshot(client, this.schemas);
    const rowCaptures: Record<string, Record<string, unknown>> = {};
    const specs = this.specs.filter((s) => s.stage === stage);
    for (const spec of specs) {
      const params = this.parameters[spec.capture_id];
      if (!params) {
        throw new DataCaptureError('Approved capture parameters are unavailable in memory.');
      }
      rowCaptures[spec.capture_id] = await captureRows(
        client,
        spec,
        params,
        metadata,
        this.fingerprintSecret,
        this.schemas,
      );
    }
    delete metadata.unique_key_lookup;

    this.stageData[stage] = this.stageData[stage] || { capture_queries: specs };
    const current = this.stageData[stage];
    current[phase] = {
      captured_at: new Date().toISOString(),
      metadata,
      rows: rowCaptures,
    };

    const stagesMap = this.document.stages as Record<string, Record<string, unknown>>;
    const refs = (this.plan.statement_refs as Array<Record<string, unknown>>) || [];

    if (phase === 'before') {
      stagesMap[stage] = {
        step_id: `${this.runId}:${stage}`,
        stage,
        status: 'RUNNING',
        source_sha256: this.plan.snapshot_sha256,
        statement_hashes: refs.filter((i) => i.stage === stage).map((i) => i.sql_sha256),
        assertion_statement_ids: refs.filter((i) => i.stage === stage && i.is_assertion).map((i) => i.statement_id),
        assertions: [],
        capture_queries: specs.map((s) => ({
          capture_id: s.capture_id,
          schema_name: s.schema_name,
          table_name: s.table_name,
          key_columns: s.key_columns,
          sql_sha256: s.sql_sha256,
          parameter_count: s.parameter_count,
        })),
        before: current.before,
        row_capture_status: specs.length === 0 ? 'INCOMPLETE' : 'PENDING',
        attribution: 'REPEATABLE_READ_TRANSACTION',
      };
      this.save();
    } else {
      const before = current.before as Record<string, unknown> | undefined;
      if (!before) {
        throw new DataCaptureError('Before capture is missing for this stage.');
      }
      const metadataChanges = diffMetadata(before.metadata as Record<string, unknown>, metadata);
      const rowChanges: Array<Record<string, unknown>> = [];
      for (const spec of specs) {
        rowChanges.push(
          ...diffRows(
            ((before.rows as Record<string, Record<string, unknown>>) || {})[spec.capture_id] || {},
            rowCaptures[spec.capture_id] || {},
            spec,
          ),
        );
      }
      const stageDoc = stagesMap[stage];
      Object.assign(stageDoc, {
        after: current.after,
        metadata_changes: metadataChanges,
        row_changes: rowChanges,
        row_capture_status: specs.length > 0 ? 'COMPLETE' : 'INCOMPLETE',
        diff_status: specs.length > 0 ? 'COMPLETE' : 'INCOMPLETE',
        attribution: 'REPEATABLE_READ_TRANSACTION',
      });
      this.save();
    }
  }

  assertionResult(stage: string, statementId: string, passed: boolean): void {
    const stagesMap = this.document.stages as Record<string, Record<string, unknown>>;
    const stageDoc = stagesMap[stage];
    if (!stageDoc) {
      throw new DataCaptureError('Assertion evidence has no matching stage checkpoint.');
    }
    const assertions = (stageDoc.assertions as Array<Record<string, unknown>>) || [];
    assertions.push({
      statement_id: statementId,
      status: passed ? 'PASSED' : 'FAILED',
      recorded_at: new Date().toISOString(),
    });
    stageDoc.assertions = assertions;
    this.save();
  }

  stageCommitted(stage: string): void {
    const stagesMap = this.document.stages as Record<string, Record<string, unknown>>;
    const stageDoc = stagesMap[stage];
    if (!stageDoc || !('after' in stageDoc)) {
      this.stageFailed(stage, 'INCOMPLETE');
      return;
    }
    stageDoc.status = 'COMMITTED';
    stageDoc.committed_at = new Date().toISOString();
    this.save();
  }

  stageFailed(stage: string, status: string): void {
    const stagesMap = this.document.stages as Record<string, Record<string, unknown>>;
    const refs = (this.plan.statement_refs as Array<Record<string, unknown>>) || [];
    if (!stagesMap[stage]) {
      stagesMap[stage] = {
        step_id: `${this.runId}:${stage}`,
        stage,
        source_sha256: this.plan.snapshot_sha256,
        statement_hashes: refs.filter((i) => i.stage === stage).map((i) => i.sql_sha256),
      };
    }
    const stageDoc = stagesMap[stage];
    stageDoc.status = status;
    if (!('after' in stageDoc)) {
      stageDoc.diff_status = 'INCOMPLETE';
      stageDoc.row_capture_status = 'INCOMPLETE';
      stageDoc.attribution = 'ATTRIBUTION_UNCERTAIN';
    } else if (status === 'ROLLED_BACK') {
      stageDoc.metadata_changes = ((stageDoc.metadata_changes as Array<Record<string, unknown>>) || []).map((c) => ({
        ...c,
        status: 'OBSERVED_DURING_RUN',
      }));
      stageDoc.row_changes = ((stageDoc.row_changes as Array<Record<string, unknown>>) || []).map((c) => ({
        ...c,
        status: 'OBSERVED_DURING_RUN',
      }));
      stageDoc.attribution = 'OBSERVED_DURING_RUN';
    } else {
      stageDoc.metadata_changes = ((stageDoc.metadata_changes as Array<Record<string, unknown>>) || []).map((c) => ({
        ...c,
        status: 'ATTRIBUTION_UNCERTAIN',
      }));
      stageDoc.row_changes = ((stageDoc.row_changes as Array<Record<string, unknown>>) || []).map((c) => ({
        ...c,
        status: 'ATTRIBUTION_UNCERTAIN',
      }));
      stageDoc.attribution = 'ATTRIBUTION_UNCERTAIN';
    }
    this.save();
  }

  finish(status: string): void {
    this.document.status = status;
    this.document.finished_at = new Date().toISOString();
    this.save();
  }

  private save(): void {
    const encoded = Buffer.from(canonicalJson(this.document), 'utf-8');
    if (encoded.length > MAX_EVIDENCE_BYTES - 8192) {
      throw new DataCaptureError('Evidence is approaching the local storage limit; capture was stopped safely.');
    }
    saveEvidence(this.document, this.dataDir);
  }
}
