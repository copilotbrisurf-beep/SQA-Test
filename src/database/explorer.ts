import sql from 'mssql';
import pg from 'pg';
import {
  DatabaseProfileError,
  DatabaseProfileStore,
  engineDisplayLabel,
  type ProfileConnectionConfig,
} from './profiles.js';

const { Client } = pg;
const TABLE_PREVIEW_PAGE_SIZE = 200;

export interface ExplorerTableItem {
  schema: string;
  name: string;
  full_name: string;
}

export interface ExplorerDatabaseItem {
  name: string;
  is_current: boolean;
}

export interface ExplorerSchemaItem {
  name: string;
}

export interface ExplorerNamedObject {
  schema: string;
  name: string;
  full_name: string;
}

export interface ExplorerProcItem {
  schema: string;
  name: string;
  full_name: string;
}

export interface ExplorerIndexItem {
  schema: string;
  table_name: string;
  name: string;
  type: string;
  uniqueness: string;
  key_columns: string;
}

export interface DatabaseExplorerOverview {
  profile_id: string;
  label: string;
  database: string;
  host: string;
  port: number;
  engine: string;
  engine_label: string;
  server_version: string;
  recovery_model: string;
  collation: string;
  size_label: string;
  status: 'Online' | 'Offline';
  error?: string;
  databases: ExplorerDatabaseItem[];
  schemas: ExplorerSchemaItem[];
  tables: ExplorerTableItem[];
  external_tables: ExplorerNamedObject[];
  views: ExplorerTableItem[];
  procedures: ExplorerProcItem[];
  functions: ExplorerProcItem[];
  indexes: ExplorerIndexItem[];
  sequences: ExplorerNamedObject[];
  synonyms: ExplorerNamedObject[];
  triggers: ExplorerNamedObject[];
  database_triggers: ExplorerNamedObject[];
  data_types: ExplorerNamedObject[];
}

async function withMssqlPool<T>(cfg: ProfileConnectionConfig, fn: (pool: sql.ConnectionPool) => Promise<T>): Promise<T> {
  const timeoutMs = Math.min(Math.max(cfg.timeout_sec, 3), 30) * 1000;
  const pool = new sql.ConnectionPool({
    server: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.username,
    password: cfg.password,
    connectionTimeout: timeoutMs,
    requestTimeout: timeoutMs,
    options: {
      encrypt: cfg.encrypt !== false,
      trustServerCertificate: cfg.trust_server_certificate !== false,
    },
  });
  await pool.connect();
  try {
    return await fn(pool);
  } finally {
    await pool.close().catch(() => {});
  }
}

async function withPgClient<T>(cfg: ProfileConnectionConfig, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const timeoutMs = Math.min(Math.max(cfg.timeout_sec, 3), 30) * 1000;
  const client = new Client({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.username,
    password: cfg.password,
    connectionTimeoutMillis: timeoutMs,
    ssl: cfg.sslmode === 'verify-full' ? { rejectUnauthorized: true } : undefined,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function listDatabases(cfg: ProfileConnectionConfig): Promise<ExplorerDatabaseItem[]> {
  let databases: ExplorerDatabaseItem[];
  if (cfg.engine === 'mssql') {
    databases = await withMssqlPool(cfg, async (pool) => {
      const res = await pool.request().query(`
        SELECT name, CAST(CASE WHEN name = DB_NAME() THEN 1 ELSE 0 END AS bit) AS is_current
        FROM sys.databases
        WHERE state_desc = 'ONLINE' AND HAS_DBACCESS(name) = 1
        ORDER BY name
      `);
      return (res.recordset || []).map((row: Record<string, unknown>) => ({
        name: String(row.name),
        is_current: Boolean(row.is_current),
      }));
    });
  } else if (cfg.engine === 'postgresql') {
    databases = await withPgClient(cfg, async (client) => {
      const res = await client.query<{ name: string; is_current: boolean }>(`
        SELECT datname AS name, datname = current_database() AS is_current
        FROM pg_database
        WHERE datallowconn AND has_database_privilege(datname, 'CONNECT')
        ORDER BY datname
      `);
      return res.rows.map((row) => ({ name: row.name, is_current: row.is_current }));
    });
  } else {
    throw new DatabaseProfileError(`Database Explorer belum mendukung daftar database untuk engine ${cfg.engine}.`);
  }

  if (!databases.some((database) => database.name === cfg.database)) {
    databases.push({ name: cfg.database, is_current: true });
  }
  return databases;
}

async function getDatabaseConfig(
  store: DatabaseProfileStore,
  profileId: string,
  databaseName?: string,
): Promise<ProfileConnectionConfig> {
  const cfg = store.getConnectionConfig(profileId, false);
  if (!databaseName || databaseName === cfg.database) return cfg;
  const databases = await listDatabases(cfg);
  if (!databases.some((database) => database.name === databaseName)) {
    throw new DatabaseProfileError(`Database ${databaseName} tidak terlihat pada koneksi ini.`);
  }
  return { ...cfg, database: databaseName };
}

export async function exploreDatabaseProfile(
  store: DatabaseProfileStore,
  profileId: string,
  databaseName?: string,
): Promise<DatabaseExplorerOverview> {
  const meta = store.listProfiles().find((p) => p.profile_id === profileId);
  const profileConfig = store.getConnectionConfig(profileId, false);
  const databases = await listDatabases(profileConfig);
  const targetDatabase = databaseName || profileConfig.database;
  if (!databases.some((database) => database.name === targetDatabase)) {
    throw new DatabaseProfileError(`Database ${targetDatabase} tidak terlihat pada koneksi ini.`);
  }
  const cfg = targetDatabase === profileConfig.database ? profileConfig : { ...profileConfig, database: targetDatabase };
  const databaseItems = databases.map((database) => ({
    ...database,
    is_current: database.name === targetDatabase,
  }));
  const label = meta?.label || profileId;

  if (cfg.engine === 'mssql') {
    return withMssqlPool(cfg, async (pool) => {
      const dbMetaRes = await pool.request().query(`
        SELECT
          @@VERSION AS server_version,
          d.recovery_model_desc,
          d.collation_name,
          CAST(SUM(mf.size) * 8.0 / 1024 AS DECIMAL(18, 2)) AS size_mb
        FROM sys.databases d
        LEFT JOIN sys.master_files mf ON d.database_id = mf.database_id
        WHERE d.name = DB_NAME()
        GROUP BY d.recovery_model_desc, d.collation_name
      `);
      const dbRow = (dbMetaRes.recordset?.[0] || {}) as Record<string, unknown>;
      const tablesRes = await pool.request().query(`
        SELECT s.name AS schema_name, t.name AS table_name
        FROM sys.tables t
        INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE t.is_ms_shipped = 0
        ORDER BY s.name, t.name
      `);
      const externalTablesRes = await pool.request().query(`
        SELECT s.name AS schema_name, t.name AS table_name
        FROM sys.external_tables t
        INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
        ORDER BY s.name, t.name
      `);
      const viewsRes = await pool.request().query(`
        SELECT s.name AS schema_name, v.name AS view_name
        FROM sys.views v
        INNER JOIN sys.schemas s ON v.schema_id = s.schema_id
        WHERE v.is_ms_shipped = 0
        ORDER BY s.name, v.name
      `);
      const schemasRes = await pool.request().query(`
        SELECT name
        FROM sys.schemas
        WHERE name NOT IN ('sys', 'INFORMATION_SCHEMA')
        ORDER BY name
      `);
      const procsRes = await pool.request().query(`
        SELECT s.name AS schema_name, p.name AS proc_name
        FROM sys.procedures p
        INNER JOIN sys.schemas s ON p.schema_id = s.schema_id
        WHERE p.is_ms_shipped = 0
        ORDER BY s.name, p.name
      `);
      const functionsRes = await pool.request().query(`
        SELECT s.name AS schema_name, o.name AS object_name
        FROM sys.objects o
        INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
        WHERE o.type IN ('FN', 'IF', 'TF', 'FS', 'FT') AND o.is_ms_shipped = 0
        ORDER BY s.name, o.name
      `);
      const idxRes = await pool.request().query(`
        SELECT
          s.name AS schema_name,
          t.name AS table_name,
          i.name AS index_name,
          i.type_desc,
          CASE WHEN i.is_unique = 1 THEN 'UNIQUE' ELSE 'NON-UNIQUE' END AS uniqueness,
          STUFF((
            SELECT ', ' + c2.name + CASE WHEN ic2.is_descending_key = 1 THEN ' DESC' ELSE ' ASC' END
            FROM sys.index_columns ic2
            INNER JOIN sys.columns c2 ON ic2.object_id = c2.object_id AND ic2.column_id = c2.column_id
            WHERE ic2.object_id = i.object_id AND ic2.index_id = i.index_id AND ic2.is_included_column = 0
            ORDER BY ic2.key_ordinal
            FOR XML PATH(''), TYPE
          ).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS key_columns
        FROM sys.indexes i
        INNER JOIN sys.objects t ON i.object_id = t.object_id
        INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE i.name IS NOT NULL AND t.type IN ('U', 'V') AND t.is_ms_shipped = 0
        ORDER BY t.name, i.name
      `);
      const sequencesRes = await pool.request().query(`
        SELECT s.name AS schema_name, q.name
        FROM sys.sequences q
        INNER JOIN sys.schemas s ON q.schema_id = s.schema_id
        ORDER BY s.name, q.name
      `);
      const synonymsRes = await pool.request().query(`
        SELECT s.name AS schema_name, y.name
        FROM sys.synonyms y
        INNER JOIN sys.schemas s ON y.schema_id = s.schema_id
        ORDER BY s.name, y.name
      `);
      const triggersRes = await pool.request().query(`
        SELECT s.name AS schema_name, tr.name
        FROM sys.triggers tr
        INNER JOIN sys.objects parent ON tr.parent_id = parent.object_id
        INNER JOIN sys.schemas s ON parent.schema_id = s.schema_id
        WHERE tr.parent_class = 1
        ORDER BY s.name, tr.name
      `);
      const databaseTriggersRes = await pool.request().query(`
        SELECT tr.name
        FROM sys.triggers tr
        WHERE tr.parent_class = 0
        ORDER BY tr.name
      `);
      const dataTypesRes = await pool.request().query(`
        SELECT s.name AS schema_name, t.name
        FROM sys.types t
        INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE t.is_user_defined = 1
        ORDER BY s.name, t.name
      `);
      const sizeMb = Number(dbRow.size_mb || 0);
      const sizeLabel = sizeMb >= 1024 ? `${(sizeMb / 1024).toFixed(2)} GB` : `${sizeMb.toFixed(1)} MB`;

      return {
        profile_id: profileId,
        label,
        database: cfg.database,
        host: cfg.host,
        port: cfg.port,
        engine: cfg.engine,
        engine_label: engineDisplayLabel(cfg.engine),
        server_version: String(dbRow.server_version || 'Microsoft SQL Server').split('\n')[0].slice(0, 120),
        recovery_model: String(dbRow.recovery_model_desc || 'FULL'),
        collation: String(dbRow.collation_name || 'SQL_Latin1_General_CP1_CI_AS'),
        size_label: sizeLabel,
        status: 'Online',
        databases: databaseItems,
        schemas: (schemasRes.recordset || []).map((r: Record<string, unknown>) => ({ name: String(r.name) })),
        tables: (tablesRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          name: String(r.table_name),
          full_name: `${r.schema_name}.${r.table_name}`,
        })),
        external_tables: (externalTablesRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          name: String(r.table_name),
          full_name: `${r.schema_name}.${r.table_name}`,
        })),
        views: (viewsRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          name: String(r.view_name),
          full_name: `${r.schema_name}.${r.view_name}`,
        })),
        procedures: (procsRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          name: String(r.proc_name),
          full_name: `${r.schema_name}.${r.proc_name}`,
        })),
        functions: (functionsRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          name: String(r.object_name),
          full_name: `${r.schema_name}.${r.object_name}`,
        })),
        indexes: (idxRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          table_name: `${r.schema_name}.${r.table_name}`,
          name: String(r.index_name),
          type: String(r.type_desc || 'NONCLUSTERED'),
          uniqueness: String(r.uniqueness || 'NON-UNIQUE'),
          key_columns: String(r.key_columns || ''),
        })),
        sequences: (sequencesRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          name: String(r.name),
          full_name: `${r.schema_name}.${r.name}`,
        })),
        synonyms: (synonymsRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          name: String(r.name),
          full_name: `${r.schema_name}.${r.name}`,
        })),
        triggers: (triggersRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          name: String(r.name),
          full_name: `${r.schema_name}.${r.name}`,
        })),
        database_triggers: (databaseTriggersRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: '',
          name: String(r.name),
          full_name: String(r.name),
        })),
        data_types: (dataTypesRes.recordset || []).map((r: Record<string, unknown>) => ({
          schema: String(r.schema_name),
          name: String(r.name),
          full_name: `${r.schema_name}.${r.name}`,
        })),
      };
    });
  }

  if (cfg.engine === 'postgresql') {
    return withPgClient(cfg, async (client) => {
      const metaRes = await client.query<{ v: string; size_bytes: string; coll: string }>(
        `SELECT version() AS v, pg_database_size(current_database())::text AS size_bytes,
         (SELECT datcollate FROM pg_database WHERE datname = current_database()) AS coll`,
      );
      const metaRow = metaRes.rows[0];
      const tablesRes = await client.query<{ schema_name: string; table_name: string }>(
        `SELECT table_schema AS schema_name, table_name
         FROM information_schema.tables
         WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
         ORDER BY table_schema, table_name`,
      );
      const externalTablesRes = await client.query<{ schema_name: string; table_name: string }>(`
        SELECT n.nspname AS schema_name, c.relname AS table_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_foreign_table f ON f.ftrelid = c.oid
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        ORDER BY n.nspname, c.relname
      `);
      const viewsRes = await client.query<{ schema_name: string; view_name: string }>(`
        SELECT n.nspname AS schema_name, c.relname AS view_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        ORDER BY n.nspname, c.relname
      `);
      const schemasRes = await client.query<{ name: string }>(`
        SELECT schema_name AS name
        FROM information_schema.schemata
        WHERE schema_name NOT IN ('pg_catalog', 'information_schema')
        ORDER BY schema_name
      `);
      const procsRes = await client.query<{ schema_name: string; proc_name: string }>(
        `SELECT n.nspname AS schema_name, p.proname AS proc_name
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prokind = 'p' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY n.nspname, p.proname`,
      );
      const functionsRes = await client.query<{ schema_name: string; proc_name: string }>(
        `SELECT n.nspname AS schema_name, p.proname AS proc_name
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prokind <> 'p' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY n.nspname, p.proname`,
      );
      const idxRes = await client.query<{ schemaname: string; tablename: string; indexname: string; indexdef: string }>(
        `SELECT schemaname, tablename, indexname, indexdef
         FROM pg_indexes
         WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY schemaname, tablename, indexname`,
      );
      const sequencesRes = await client.query<{ schema_name: string; name: string }>(`
        SELECT sequence_schema AS schema_name, sequence_name AS name
        FROM information_schema.sequences
        WHERE sequence_schema NOT IN ('pg_catalog', 'information_schema')
        ORDER BY sequence_schema, sequence_name
      `);
      const triggersRes = await client.query<{ schema_name: string; name: string }>(`
        SELECT n.nspname AS schema_name, t.tgname AS name
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        ORDER BY n.nspname, t.tgname
      `);
      const databaseTriggersRes = await client.query<{ name: string }>(`
        SELECT evtname AS name
        FROM pg_event_trigger
        ORDER BY evtname
      `);
      const dataTypesRes = await client.query<{ schema_name: string; name: string }>(`
        SELECT n.nspname AS schema_name, t.typname AS name
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typtype IN ('d', 'e', 'c', 'r')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        ORDER BY n.nspname, t.typname
      `);
      const sizeMb = Number(metaRow?.size_bytes || 0) / (1024 * 1024);
      return {
        profile_id: profileId,
        label,
        database: cfg.database,
        host: cfg.host,
        port: cfg.port,
        engine: cfg.engine,
        engine_label: engineDisplayLabel(cfg.engine),
        server_version: String(metaRow?.v || 'PostgreSQL').slice(0, 120),
        recovery_model: 'WAL',
        collation: String(metaRow?.coll || 'UTF8'),
        size_label: sizeMb >= 1024 ? `${(sizeMb / 1024).toFixed(2)} GB` : `${sizeMb.toFixed(1)} MB`,
        status: 'Online',
        databases: databaseItems,
        schemas: schemasRes.rows.map((r) => ({ name: r.name })),
        tables: tablesRes.rows.map((r) => ({
          schema: r.schema_name,
          name: r.table_name,
          full_name: `${r.schema_name}.${r.table_name}`,
        })),
        external_tables: externalTablesRes.rows.map((r) => ({
          schema: r.schema_name,
          name: r.table_name,
          full_name: `${r.schema_name}.${r.table_name}`,
        })),
        views: viewsRes.rows.map((r) => ({
          schema: r.schema_name,
          name: r.view_name,
          full_name: `${r.schema_name}.${r.view_name}`,
        })),
        procedures: procsRes.rows.map((r) => ({
          schema: r.schema_name,
          name: r.proc_name,
          full_name: `${r.schema_name}.${r.proc_name}`,
        })),
        functions: functionsRes.rows.map((r) => ({
          schema: r.schema_name,
          name: r.proc_name,
          full_name: `${r.schema_name}.${r.proc_name}`,
        })),
        indexes: idxRes.rows.map((r) => ({
          schema: r.schemaname,
          table_name: `${r.schemaname}.${r.tablename}`,
          name: r.indexname,
          type: 'BTREE',
          uniqueness: /CREATE\s+UNIQUE/i.test(r.indexdef) ? 'UNIQUE' : 'NON-UNIQUE',
          key_columns: /\(([^)]+)\)/.exec(r.indexdef)?.[1] || '',
        })),
        sequences: sequencesRes.rows.map((r) => ({
          schema: r.schema_name,
          name: r.name,
          full_name: `${r.schema_name}.${r.name}`,
        })),
        synonyms: [],
        triggers: triggersRes.rows.map((r) => ({
          schema: r.schema_name,
          name: r.name,
          full_name: `${r.schema_name}.${r.name}`,
        })),
        database_triggers: databaseTriggersRes.rows.map((r) => ({
          schema: '',
          name: r.name,
          full_name: r.name,
        })),
        data_types: dataTypesRes.rows.map((r) => ({
          schema: r.schema_name,
          name: r.name,
          full_name: `${r.schema_name}.${r.name}`,
        })),
      };
    });
  }

  throw new DatabaseProfileError(`Database Explorer belum mendukung query metadata untuk engine ${cfg.engine}.`);
}

export async function exploreTableRows(
  store: DatabaseProfileStore,
  profileId: string,
  schemaName: string,
  tableName: string,
  databaseName?: string,
  offset = 0,
): Promise<{ full_name: string; columns: string[]; rows: Array<Record<string, unknown>>; has_more: boolean }> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483647) {
    throw new DatabaseProfileError('Offset halaman tabel tidak valid.');
  }
  const cfg = await getDatabaseConfig(store, profileId, databaseName);
  if (cfg.engine === 'mssql') {
    return withMssqlPool(cfg, async (pool) => {
      const check = await pool
        .request()
        .input('schemaName', sql.NVarChar, schemaName)
        .input('tableName', sql.NVarChar, tableName)
        .query(`
          SELECT s.name AS schema_name, o.name AS table_name
          FROM sys.objects o
          INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
          WHERE s.name = @schemaName AND o.name = @tableName AND o.type IN ('U', 'V', 'ET')
        `);
      const matched = check.recordset?.[0] as { schema_name: string; table_name: string } | undefined;
      if (!matched) {
        throw new DatabaseProfileError(`Tabel ${schemaName}.${tableName} tidak ditemukan.`);
      }
      const qSchema = `[${matched.schema_name.replace(/\]/g, ']]')}]`;
      const qTable = `[${matched.table_name.replace(/\]/g, ']]')}]`;
      const dataRes = await pool
        .request()
        .input('offset', sql.Int, offset)
        .query(`
          SELECT * FROM ${qSchema}.${qTable}
          ORDER BY (SELECT NULL)
          OFFSET @offset ROWS FETCH NEXT ${TABLE_PREVIEW_PAGE_SIZE} ROWS ONLY
        `);
      const rows = (dataRes.recordset || []) as Array<Record<string, unknown>>;
      const cols = rows.length > 0 ? Object.keys(rows[0]) : Object.keys((dataRes.recordset as unknown as { columns?: Record<string, unknown> })?.columns || {});
      const hasMore = rows.length === TABLE_PREVIEW_PAGE_SIZE
        ? Boolean((await pool
          .request()
          .input('nextOffset', sql.BigInt, offset + TABLE_PREVIEW_PAGE_SIZE)
          .query(`
            SELECT CASE WHEN EXISTS (
              SELECT 1 FROM ${qSchema}.${qTable}
              ORDER BY (SELECT NULL)
              OFFSET @nextOffset ROWS FETCH NEXT 1 ROWS ONLY
            ) THEN 1 ELSE 0 END AS has_more
          `)).recordset?.[0]?.has_more)
        : false;
      return {
        full_name: `${matched.schema_name}.${matched.table_name}`,
        columns: cols,
        has_more: hasMore,
        rows: rows.map((r) => {
          const clean: Record<string, unknown> = {};
          for (const k of cols) {
            const val = r[k];
            clean[k] = val instanceof Date ? val.toISOString().replace('T', ' ').slice(0, 23) : val;
          }
          return clean;
        }),
      };
    });
  }

  if (cfg.engine === 'postgresql') {
    return withPgClient(cfg, async (client) => {
      const check = await client.query<{ table_schema: string; table_name: string }>(
        `SELECT table_schema, table_name FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = $2
           AND table_type IN ('BASE TABLE', 'VIEW', 'FOREIGN')`,
        [schemaName, tableName],
      );
      const matched = check.rows[0];
      if (!matched) {
        throw new DatabaseProfileError(`Tabel ${schemaName}.${tableName} tidak ditemukan.`);
      }
      const qSchema = `"${matched.table_schema.replace(/"/g, '""')}"`;
      const qTable = `"${matched.table_name.replace(/"/g, '""')}"`;
      const dataRes = await client.query(
        `SELECT * FROM ${qSchema}.${qTable} LIMIT ${TABLE_PREVIEW_PAGE_SIZE} OFFSET $1`,
        [offset],
      );
      const columns = dataRes.fields.map((f) => f.name);
      const hasMore = dataRes.rows.length === TABLE_PREVIEW_PAGE_SIZE
        ? (await client.query<{ has_more: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM ${qSchema}.${qTable} LIMIT 1 OFFSET $1) AS has_more`,
          [offset + TABLE_PREVIEW_PAGE_SIZE],
        )).rows[0]?.has_more === true
        : false;
      return {
        full_name: `${matched.table_schema}.${matched.table_name}`,
        columns,
        rows: dataRes.rows as Array<Record<string, unknown>>,
        has_more: hasMore,
      };
    });
  }

  throw new DatabaseProfileError(`Engine ${cfg.engine} belum mendukung preview data tabel.`);
}

export async function exploreProcedureDefinition(
  store: DatabaseProfileStore,
  profileId: string,
  schemaName: string,
  procName: string,
  databaseName?: string,
): Promise<{ full_name: string; definition: string }> {
  const cfg = await getDatabaseConfig(store, profileId, databaseName);
  if (cfg.engine === 'mssql') {
    return withMssqlPool(cfg, async (pool) => {
      const res = await pool
        .request()
        .input('schemaName', sql.NVarChar, schemaName)
        .input('procName', sql.NVarChar, procName)
        .query(`
          SELECT s.name AS schema_name, o.name AS proc_name, OBJECT_DEFINITION(o.object_id) AS def
          FROM sys.objects o
          INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
          WHERE s.name = @schemaName AND o.name = @procName
            AND o.type IN ('P', 'FN', 'IF', 'TF', 'FS', 'FT')
        `);
      const row = res.recordset?.[0] as { schema_name: string; proc_name: string; def: string | null } | undefined;
      if (!row) {
        throw new DatabaseProfileError(`Store Procedure ${schemaName}.${procName} tidak ditemukan.`);
      }
      return {
        full_name: `${row.schema_name}.${row.proc_name}`,
        definition: row.def || '-- Definisi tidak tersedia (kemungkinan terenkripsi WITH ENCRYPTION).',
      };
    });
  }

  if (cfg.engine === 'postgresql') {
    return withPgClient(cfg, async (client) => {
      const res = await client.query<{ schema_name: string; proc_name: string; def: string | null }>(
        `SELECT n.nspname AS schema_name, p.proname AS proc_name, pg_get_functiondef(p.oid) AS def
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = $1 AND p.proname = $2 LIMIT 1`,
        [schemaName, procName],
      );
      const row = res.rows[0];
      if (!row) {
        throw new DatabaseProfileError(`Store Procedure ${schemaName}.${procName} tidak ditemukan.`);
      }
      return {
        full_name: `${row.schema_name}.${row.proc_name}`,
        definition: row.def || '-- Definisi fungsi tidak tersedia.',
      };
    });
  }

  throw new DatabaseProfileError(`Engine ${cfg.engine} belum mendukung inspeksi Store Procedure.`);
}

export type ExplorerObjectKind =
  | 'external_table'
  | 'function'
  | 'sequence'
  | 'synonym'
  | 'trigger'
  | 'database_trigger'
  | 'data_type'
  | 'view';

export async function exploreDatabaseObject(
  store: DatabaseProfileStore,
  profileId: string,
  databaseName: string,
  schemaName: string,
  objectName: string,
  kind: ExplorerObjectKind,
): Promise<{ full_name: string; kind: ExplorerObjectKind; details: Record<string, unknown>; definition: string | null }> {
  const cfg = await getDatabaseConfig(store, profileId, databaseName);
  if (cfg.engine === 'mssql') {
    return withMssqlPool(cfg, async (pool) => {
      const request = pool
        .request()
        .input('schemaName', sql.NVarChar, schemaName)
        .input('objectName', sql.NVarChar, objectName);
      let query: string;
      switch (kind) {
        case 'external_table':
          query = `
            SELECT s.name AS schema_name, t.name AS object_name, t.location,
                   d.name AS data_source, f.name AS file_format
            FROM sys.external_tables t
            JOIN sys.schemas s ON s.schema_id = t.schema_id
            LEFT JOIN sys.external_data_sources d ON d.data_source_id = t.data_source_id
            LEFT JOIN sys.external_file_formats f ON f.file_format_id = t.file_format_id
            WHERE s.name = @schemaName AND t.name = @objectName
          `;
          break;
        case 'function':
          query = `
            SELECT s.name AS schema_name, o.name AS object_name, o.type_desc,
                   OBJECT_DEFINITION(o.object_id) AS definition
            FROM sys.objects o
            JOIN sys.schemas s ON s.schema_id = o.schema_id
            WHERE s.name = @schemaName AND o.name = @objectName
              AND o.type IN ('FN', 'IF', 'TF', 'FS', 'FT')
          `;
          break;
        case 'view':
          query = `
            SELECT s.name AS schema_name, v.name AS object_name,
                   OBJECT_DEFINITION(v.object_id) AS definition
            FROM sys.views v
            JOIN sys.schemas s ON s.schema_id = v.schema_id
            WHERE s.name = @schemaName AND v.name = @objectName
          `;
          break;
        case 'sequence':
          query = `
            SELECT s.name AS schema_name, q.name AS object_name, TYPE_NAME(q.user_type_id) AS data_type,
                   q.start_value, q.increment, q.minimum_value, q.maximum_value,
                   q.current_value, q.is_cycling, q.cache_size
            FROM sys.sequences q
            JOIN sys.schemas s ON s.schema_id = q.schema_id
            WHERE s.name = @schemaName AND q.name = @objectName
          `;
          break;
        case 'synonym':
          query = `
            SELECT s.name AS schema_name, y.name AS object_name, y.base_object_name
            FROM sys.synonyms y
            JOIN sys.schemas s ON s.schema_id = y.schema_id
            WHERE s.name = @schemaName AND y.name = @objectName
          `;
          break;
        case 'trigger':
          query = `
            SELECT s.name AS schema_name, tr.name AS object_name, parent.name AS parent_object,
                   tr.is_disabled, OBJECT_DEFINITION(tr.object_id) AS definition
            FROM sys.triggers tr
            JOIN sys.objects parent ON parent.object_id = tr.parent_id
            JOIN sys.schemas s ON s.schema_id = parent.schema_id
            WHERE tr.parent_class = 1 AND s.name = @schemaName AND tr.name = @objectName
          `;
          break;
        case 'database_trigger':
          query = `
            SELECT tr.name AS object_name, tr.is_disabled, OBJECT_DEFINITION(tr.object_id) AS definition
            FROM sys.triggers tr
            WHERE tr.parent_class = 0 AND tr.name = @objectName
          `;
          break;
        case 'data_type':
          query = `
            SELECT s.name AS schema_name, t.name AS object_name, TYPE_NAME(t.system_type_id) AS base_type,
                   t.is_table_type, t.max_length, t.precision, t.scale, t.is_nullable
            FROM sys.types t
            JOIN sys.schemas s ON s.schema_id = t.schema_id
            WHERE s.name = @schemaName AND t.name = @objectName AND t.is_user_defined = 1
          `;
          break;
      }
      const res = await request.query(query);
      const row = res.recordset?.[0] as Record<string, unknown> | undefined;
      if (!row) throw new DatabaseProfileError(`${kind} ${schemaName ? `${schemaName}.` : ''}${objectName} tidak ditemukan atau tidak dapat diakses.`);
      const definition = typeof row.definition === 'string' ? row.definition : null;
      return {
        full_name: `${schemaName ? `${schemaName}.` : ''}${objectName}`,
        kind,
        details: row,
        definition,
      };
    });
  }

  if (cfg.engine === 'postgresql') {
    return withPgClient(cfg, async (client) => {
      let result: { rows: Array<Record<string, unknown>> };
      switch (kind) {
        case 'external_table':
          result = await client.query(
            `SELECT n.nspname AS schema_name, c.relname AS object_name,
                    s.srvname AS server, f.ftoptions AS options
             FROM pg_foreign_table f
             JOIN pg_class c ON c.oid = f.ftrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_foreign_server s ON s.oid = f.ftserver
             WHERE n.nspname = $1 AND c.relname = $2`,
            [schemaName, objectName],
          );
          break;
        case 'function':
          result = await client.query(
            `SELECT n.nspname AS schema_name, p.proname AS object_name,
                    pg_get_functiondef(p.oid) AS definition
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind <> 'p'
             ORDER BY p.oid LIMIT 1`,
            [schemaName, objectName],
          );
          break;
        case 'view':
          result = await client.query(
            `SELECT n.nspname AS schema_name, c.relname AS object_name,
                    pg_get_viewdef(c.oid, true) AS definition
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('v', 'm')`,
            [schemaName, objectName],
          );
          break;
        case 'sequence':
          result = await client.query(
            `SELECT schemaname AS schema_name, sequencename AS object_name, data_type,
                    start_value, min_value, max_value, increment_by, cycle
             FROM pg_sequences WHERE schemaname = $1 AND sequencename = $2`,
            [schemaName, objectName],
          );
          break;
        case 'trigger':
          result = await client.query(
            `SELECT n.nspname AS schema_name, t.tgname AS object_name, c.relname AS parent_object,
                    pg_get_triggerdef(t.oid) AS definition
             FROM pg_trigger t
             JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE NOT t.tgisinternal AND n.nspname = $1 AND t.tgname = $2`,
            [schemaName, objectName],
          );
          break;
        case 'database_trigger':
          result = await client.query(
            `SELECT evtname AS object_name, evtevent AS event, evtowner::regrole::text AS owner,
                    evtfoid::regprocedure::text AS function
             FROM pg_event_trigger WHERE evtname = $1`,
            [objectName],
          );
          break;
        case 'data_type':
          result = await client.query(
            `SELECT n.nspname AS schema_name, t.typname AS object_name, t.typtype AS type_kind,
                    format_type(t.oid, NULL) AS formatted_type
             FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
             WHERE n.nspname = $1 AND t.typname = $2 AND t.typtype IN ('d', 'e', 'c', 'r')`,
            [schemaName, objectName],
          );
          break;
        case 'synonym':
          throw new DatabaseProfileError('PostgreSQL tidak memiliki objek Synonym.');
      }
      const row = result.rows[0];
      if (!row) throw new DatabaseProfileError(`${kind} ${schemaName ? `${schemaName}.` : ''}${objectName} tidak ditemukan atau tidak dapat diakses.`);
      return {
        full_name: `${schemaName ? `${schemaName}.` : ''}${objectName}`,
        kind,
        details: row,
        definition: typeof row.definition === 'string' ? row.definition : null,
      };
    });
  }

  throw new DatabaseProfileError(`Database Explorer belum mendukung inspeksi objek untuk engine ${cfg.engine}.`);
}

export async function exploreIndexDetail(
  store: DatabaseProfileStore,
  profileId: string,
  indexName: string,
  tableName?: string,
  databaseName?: string,
): Promise<{
  index_name: string;
  table_name: string;
  type: string;
  uniqueness: string;
  key_columns: string;
  ddl: string;
}> {
  const cfg = await getDatabaseConfig(store, profileId, databaseName);
  if (cfg.engine === 'mssql') {
    return withMssqlPool(cfg, async (pool) => {
      const req = pool.request().input('indexName', sql.NVarChar, indexName);
      if (tableName) {
        req.input('tableName', sql.NVarChar, tableName.replace(/^[^.]+\./, ''));
      }
      const res = await req.query(`
        SELECT TOP 1
          s.name AS schema_name,
          t.name AS table_name,
          i.name AS index_name,
          i.type_desc,
          CASE WHEN i.is_unique = 1 THEN 'UNIQUE' ELSE 'NON-UNIQUE' END AS uniqueness,
          STUFF((
            SELECT ', [' + c2.name + ']' + CASE WHEN ic2.is_descending_key = 1 THEN ' DESC' ELSE ' ASC' END
            FROM sys.index_columns ic2
            INNER JOIN sys.columns c2 ON ic2.object_id = c2.object_id AND ic2.column_id = c2.column_id
            WHERE ic2.object_id = i.object_id AND ic2.index_id = i.index_id AND ic2.is_included_column = 0
            ORDER BY ic2.key_ordinal
            FOR XML PATH(''), TYPE
          ).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS key_columns_quoted,
          STUFF((
            SELECT ', ' + c2.name + CASE WHEN ic2.is_descending_key = 1 THEN ' DESC' ELSE ' ASC' END
            FROM sys.index_columns ic2
            INNER JOIN sys.columns c2 ON ic2.object_id = c2.object_id AND ic2.column_id = c2.column_id
            WHERE ic2.object_id = i.object_id AND ic2.index_id = i.index_id AND ic2.is_included_column = 0
            ORDER BY ic2.key_ordinal
            FOR XML PATH(''), TYPE
          ).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS key_columns
        FROM sys.indexes i
        INNER JOIN sys.objects t ON i.object_id = t.object_id
        INNER JOIN sys.schemas s ON t.schema_id = s.schema_id
        WHERE i.name = @indexName AND t.type IN ('U', 'V') ${tableName ? 'AND t.name = @tableName' : ''}
        ORDER BY s.name, t.name, i.name
      `);
      const row = res.recordset?.[0] as Record<string, unknown> | undefined;
      if (!row) {
        throw new DatabaseProfileError(`Index ${indexName} tidak ditemukan.`);
      }
      const uniqueSql = row.uniqueness === 'UNIQUE' ? 'UNIQUE ' : '';
      const ddl = `USE [${cfg.database}];\nGO\nCREATE ${uniqueSql}${row.type_desc} INDEX [${row.index_name}]\nON [${row.schema_name}].[${row.table_name}] (${row.key_columns_quoted});\nGO`;
      return {
        index_name: String(row.index_name),
        table_name: `${row.schema_name}.${row.table_name}`,
        type: String(row.type_desc),
        uniqueness: String(row.uniqueness),
        key_columns: String(row.key_columns),
        ddl,
      };
    });
  }

  if (cfg.engine === 'postgresql') {
    return withPgClient(cfg, async (client) => {
      const res = await client.query<{ schemaname: string; tablename: string; indexname: string; indexdef: string }>(
        `SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes WHERE indexname = $1 LIMIT 1`,
        [indexName],
      );
      const row = res.rows[0];
      if (!row) {
        throw new DatabaseProfileError(`Index ${indexName} tidak ditemukan.`);
      }
      return {
        index_name: row.indexname,
        table_name: `${row.schemaname}.${row.tablename}`,
        type: 'BTREE',
        uniqueness: /CREATE\s+UNIQUE/i.test(row.indexdef) ? 'UNIQUE' : 'NON-UNIQUE',
        key_columns: /\(([^)]+)\)/.exec(row.indexdef)?.[1] || '',
        ddl: `${row.indexdef};`,
      };
    });
  }

  throw new DatabaseProfileError(`Engine ${cfg.engine} belum mendukung inspeksi Index.`);
}
