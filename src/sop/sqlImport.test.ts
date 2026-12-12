import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStatements, extractCodeBlocks, extractSopItems } from './sqlImport.js';

function codeMacro(sql: string): string {
  return `<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[${sql}]]></ac:plain-text-body></ac:structured-macro>`;
}

function tableStorage(
  headers: string[],
  values: string[],
  context = '<p>Aplikasi QA di IP 172.18.134.124 (Data)</p>',
): string {
  const headerRow = `<tr>${headers.map((header) => `<th>${header}</th>`).join('')}</tr>`;
  const valueRow = `<tr>${values.map((value) => `<td>${value}</td>`).join('')}</tr>`;
  return `<h2>A. PRA DEPLOYMENT</h2>${context}<table><tbody>${headerRow}${valueRow}</tbody></table>`;
}

test('uses Value Item and header-mapped database/IP when extracting a table row', () => {
  const storage = tableStorage(
    ['Script Execute', 'Value Item', 'Database'],
    [codeMacro('UPDATE dbo.TableFromSql SET active = 1;'), 'CoveringInstallmentReject', 'BRISURF'],
    '<p>Aplikasi BRISURF di IP 172.18.134.124 (Data)</p>',
  );
  const [item] = extractSopItems(storage).items;

  assert.ok(item);
  assert.equal(item.object_name, 'CoveringInstallmentReject');
  assert.equal(item.database, 'BRISURF');
  assert.equal(item.ip_address, '172.18.134.124');
  assert.equal(item.category, 'Update Data');
});

test('falls back to the SQL object name when there is no Item column', () => {
  const storage = tableStorage(
    ['Database', 'SQL'],
    ['BRISURF', codeMacro('UPDATE dbo.TableFromSql SET active = 1;')],
  );
  const [item] = extractSopItems(storage).items;

  assert.equal(item?.object_name, 'TableFromSql');
});

test('discovers metadata headers rendered as table cells, independent of their order', () => {
  const storage = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Data)</p>',
    '<table><tbody>',
    '<tr><td>Query</td><td>Database</td><td>Item</td></tr>',
    `<tr><td>${codeMacro('UPDATE dbo.TableFromSql SET active = 1;')}</td><td>BRISURF_HIST</td><td>ExplicitTable</td></tr>`,
    '</tbody></table>',
  ].join('');
  const [item] = extractSopItems(storage).items;

  assert.equal(item?.object_name, 'ExplicitTable');
  assert.equal(item?.database, 'BRISURF_HIST');
});

test('classifies rollback before stored-procedure deployment rules', () => {
  const storage = tableStorage(
    ['Item', 'Query'],
    ['ProcToRestore', codeMacro('ALTER PROCEDURE dbo.ProcToRestore AS SELECT 1;')],
    '<p>C. ROLLBACK - Stored Procedure</p>',
  );
  const [item] = extractSopItems(storage).items;

  assert.equal(item?.group_key, 'group-rb-sp');
  assert.equal(item?.category, 'Alter SP');
});

test('generates one VALUES-based check for multiple stored procedures', () => {
  const procedureNames = [
    'AmortizationPeriodlyHouseKeeping_VA1_M61',
    'AmortizationAnnuallyHouseKeeping_VA2_M61',
    'GetDataCoveringRenewalFromAmortization_VA1_M61',
    'GenerateAmortizationCoveringRenewal_VA1_M61',
  ];
  const sql = [
    'USE [BRISURF_CHANNEL];',
    'GO',
    ...procedureNames.map((name) => `DROP PROCEDURE IF EXISTS dbo.${name};`),
  ].join('\n');
  const storage = [
    '<h2>C. ROLLBACK</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Stored Procedure)</p>',
    '<table><tr><th>Database</th><th>Item</th><th>Script</th></tr>',
    `<tr><td>BRISURF_CHANNEL</td><td><ul>${procedureNames.map((name) => `<li>${name}</li>`).join('')}</ul></td><td>${codeMacro(sql)}</td></tr></table>`,
  ].join('');
  const items = extractSopItems(storage).items;
  const [item] = items;
  const check = item?.script_check || '';

  assert.equal(items.length, 1);
  assert.equal(item?.category, 'Drop SP');
  assert.match(check, /FROM \(VALUES[\s\S]*AS v\(procedure_name\)/);
  assert.equal((check.match(/\bSELECT\b/gi) || []).length, 1);
  assert.doesNotMatch(check, /^\s*GO\s*$/m);
  for (const name of procedureNames) {
    assert.ok(check.includes(`N'${name}'`), `missing target ${name}`);
  }
});

test('preserves an explicit Script Check for multiple stored procedures', () => {
  const procedureNames = ['FirstProcedure', 'SecondProcedure'];
  const sql = procedureNames.map((name) => `DROP PROCEDURE IF EXISTS dbo.${name};`).join('\n');
  const explicitCheck = "SELECT N'explicit check' AS verification;";
  const storage = [
    '<h2>C. ROLLBACK</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Stored Procedure)</p>',
    '<table><tr><th>Database</th><th>Item</th><th>Script Execute</th><th>Script Check</th></tr>',
    `<tr><td>BRISURF_CHANNEL</td><td><ul>${procedureNames.map((name) => `<li>${name}</li>`).join('')}</ul></td><td>${codeMacro(sql)}</td><td>${codeMacro(explicitCheck)}</td></tr></table>`,
  ].join('');
  const [item] = extractSopItems(storage).items;

  assert.equal(item?.script_check, explicitCheck);
});

test('generates one VALUES-based check for multiple tables', () => {
  const tableNames = ['FirstTable', 'SecondTable', 'ThirdTable'];
  const sql = tableNames.map((name) => `DROP TABLE IF EXISTS dbo.${name};`).join('\n');
  const storage = [
    '<h2>C. ROLLBACK</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Table)</p>',
    '<table><tr><th>Database</th><th>Item</th><th>Script</th></tr>',
    `<tr><td>BRISURF_CHANNEL</td><td><ul>${tableNames.map((name) => `<li>${name}</li>`).join('')}</ul></td><td>${codeMacro(sql)}</td></tr></table>`,
  ].join('');
  const items = extractSopItems(storage).items;
  const [item] = items;
  const check = item?.script_check || '';

  assert.equal(items.length, 1);
  assert.equal(item?.category, 'Drop Table');
  assert.match(check, /FROM \(VALUES[\s\S]*AS v\(table_name\)/);
  assert.match(check, /is_absent/);
  assert.equal((check.match(/\bSELECT\b/gi) || []).length, 1);
  for (const name of tableNames) {
    assert.ok(check.includes(`N'dbo.${name}'`), `missing target ${name}`);
  }
});

test('splits GO batches and classifies backup before data modification', () => {
  const storage = tableStorage(
    ['Value Item', 'Query'],
    ['CustomerData', codeMacro('SELECT * INTO dbo.CustomerData_BAK FROM dbo.CustomerData;\nGO\nUPDATE dbo.CustomerData SET active = 1;')],
    '<p>Aplikasi di IP 172.18.134.124 (Data)</p>',
  );
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.category), ['Backup Table', 'Update Data']);
  assert.deepEqual(items.map((item) => item.object_name), ['CustomerData', 'CustomerData']);
});

test('classifies INSERT into a backup-suffixed table as backup', () => {
  const storage = tableStorage(
    ['Value Item', 'Query'],
    ['CustomerData', codeMacro('INSERT INTO dbo.CustomerData_BAK SELECT * FROM dbo.CustomerData;')],
    '<p>Aplikasi di IP 172.18.134.124 (Backup)</p>',
  );
  const [item] = extractSopItems(storage).items;

  assert.equal(item?.group_stage, 'backup');
  assert.equal(item?.category, 'Backup Table');
});

test('recognizes DML and Config context hints for data changes', () => {
  const storage = tableStorage(
    ['Item', 'Query'],
    ['Configuration', codeMacro('UPDATE dbo.Configuration SET enabled = 1;')],
    '<p>Aplikasi di IP 172.18.134.124 (Config)</p>',
  );
  const [item] = extractSopItems(storage).items;

  assert.equal(item?.category, 'Update Data');
});

test('uses a standalone USE batch as database context without creating a SOP item for it', () => {
  const storage = tableStorage(
    ['Value Item', 'Query'],
    ['TableFromUse', codeMacro('USE [BRISURF];\nGO\nUPDATE dbo.TableFromUse SET active = 1;')],
    '<p>Aplikasi di IP 172.18.134.124 (Data)</p>',
  );
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 1);
  assert.equal(items[0]?.database, 'BRISURF');
  assert.equal(items[0]?.category, 'Update Data');
  assert.match(items[0]?.script_execute || '', /^USE \[BRISURF\];\s*GO\s*UPDATE/i);
});

test('joins a leading USE statement to the following query in statement previews', () => {
  const sql = 'USE [BRISURF_CHANNEL];\nGO\nUPDATE dbo.Customer SET active = 1;';
  const { statements } = buildStatements(
    [{ index: 1, text: sql, heading: 'A. PRA DEPLOYMENT' }],
    { sourceKind: 'page', sourceId: '123', sourceVersion: 1 },
  );

  assert.equal(statements.length, 1);
  assert.equal(statements[0]?.sql, sql);
  assert.equal(statements[0]?.query_type, 'UPDATE');
});

test('joins each USE statement to its corresponding following query', () => {
  const sql = [
    'USE [DB_ONE];',
    'GO',
    'UPDATE dbo.FirstTable SET active = 1;',
    'GO',
    'USE [DB_TWO];',
    'GO',
    'UPDATE dbo.SecondTable SET active = 1;',
  ].join('\n');
  const { statements } = buildStatements(
    [{ index: 1, text: sql, heading: 'A. PRA DEPLOYMENT' }],
    { sourceKind: 'page', sourceId: '123', sourceVersion: 1 },
  );

  assert.equal(statements.length, 2);
  assert.match(statements[0]?.sql || '', /^USE \[DB_ONE\];\s*GO\s*UPDATE dbo\.FirstTable/i);
  assert.match(statements[1]?.sql || '', /^USE \[DB_TWO\];\s*GO\s*UPDATE dbo\.SecondTable/i);
});

test('keeps a USE-prefixed stored procedure definition as one query', () => {
  const sql = [
    'USE [BRISURF_CHANNEL]',
    'GO',
    'SET ANSI_NULLS ON',
    'GO',
    'SET QUOTED_IDENTIFIER ON',
    'GO',
    'CREATE PROCEDURE [dbo].[AmortizationAnnuallyHouseKeeping_VA2_M61]',
    'AS',
    'BEGIN',
    '    SET NOCOUNT ON;',
    '    UPDATE dbo.Customer SET active = 1;',
    'END',
    'GO',
  ].join('\n');
  const { statements } = buildStatements(
    [{ index: 1, text: sql, heading: 'A. PRA DEPLOYMENT' }],
    { sourceKind: 'page', sourceId: '123', sourceVersion: 1 },
  );

  assert.equal(statements.length, 1);
  assert.equal(statements[0]?.sql, sql);
  assert.equal(statements[0]?.query_type, 'CREATE');
});

test('joins adjacent USE and query blocks', () => {
  const procedure = 'CREATE PROCEDURE dbo.Demo AS\nBEGIN\n    SELECT 1;\nEND';
  const { statements } = buildStatements(
    [
      { index: 1, text: 'USE [BRISURF_CHANNEL]\nGO', heading: 'A. PRA DEPLOYMENT' },
      { index: 2, text: procedure, heading: 'A. PRA DEPLOYMENT' },
    ],
    { sourceKind: 'page', sourceId: '123', sourceVersion: 1 },
  );

  assert.equal(statements.length, 1);
  assert.equal(statements[0]?.sql, `USE [BRISURF_CHANNEL]\nGO\n${procedure}`);
});

test('keeps DML inside a CREATE PROCEDURE block classified as a procedure', () => {
  const sql = 'CREATE PROCEDURE dbo.UpdateCustomer AS\nUPDATE dbo.Customer SET active = 1;\nGO\nSELECT 1;';
  const storage = tableStorage(
    ['Value Item', 'Query'],
    ['UpdateCustomer', codeMacro(sql)],
    '<p>Aplikasi di IP 172.18.134.124 (Data)</p>',
  );
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 1);
  assert.equal(items[0]?.group_key, 'group-sp');
  assert.equal(items[0]?.category, 'Create SP');
  assert.equal(items[0]?.script_execute, sql);
});

test('does not classify temporary table DDL as a table deployment', () => {
  const storage = tableStorage(
    ['Item', 'Query'],
    ['#Work', codeMacro('CREATE TABLE #Work (id int);')],
    '<p>Aplikasi di IP 172.18.134.124 (Table)</p>',
  );
  const [item] = extractSopItems(storage).items;

  assert.equal(item?.category, 'Perubahan Data');
});

test('keeps index creation in the existing index group', () => {
  const storage = tableStorage(
    ['Item', 'Query'],
    ['IX_Customer_Name', codeMacro('CREATE INDEX IX_Customer_Name ON dbo.Customer (name);')],
    '<p>Aplikasi di IP 172.18.134.124 (Index)</p>',
  );
  const [item] = extractSopItems(storage).items;

  assert.equal(item?.group_key, 'group-index');
  assert.equal(item?.category, 'Create Index');
});

test('separates table operations into categories with operation-specific checks', () => {
  const sql = [
    'CREATE TABLE dbo.Customer (id int);',
    'GO',
    'ALTER TABLE dbo.Customer ADD active bit;',
    'GO',
    'INSERT INTO dbo.Customer (id) VALUES (1);',
  ].join('\n');
  const items = extractSopItems(
    tableStorage(
      ['Item', 'Query'],
      ['Customer', codeMacro(sql)],
      '<p>Aplikasi di IP 172.18.134.124 (Table)</p>',
    ),
  ).items;

  assert.deepEqual(items.map((item) => item.category), ['Create Table', 'Alter Table', 'Insert Data']);
  assert.ok(items.every((item) => item.context_type === 'Table'));
  assert.match(items[0]?.script_check || '', /OBJECT_ID[\s\S]*object_id/);
  assert.match(items[1]?.script_check || '', /sys\.columns/);
  assert.match(items[2]?.script_check || '', /N'INSERT'[\s\S]*COUNT_BIG/);
  assert.equal(new Set(items.map((item) => item.script_check)).size, 3);
});

test('uses category-specific checks for stored procedure and index operations', () => {
  const cases = [
    {
      sql: 'CREATE PROCEDURE dbo.CustomerRefresh AS SELECT 1;',
      category: 'Create SP',
      check: /create_date/,
      context: 'SP',
    },
    {
      sql: 'ALTER PROCEDURE dbo.CustomerRefresh AS SELECT 2;',
      category: 'Alter SP',
      check: /OBJECT_DEFINITION/,
      context: 'SP',
    },
    {
      sql: 'DROP PROCEDURE dbo.CustomerRefresh;',
      category: 'Drop SP',
      check: /is_absent/,
      context: 'SP',
    },
    {
      sql: 'CREATE INDEX IX_Customer_Id ON dbo.Customer (id);',
      category: 'Create Index',
      check: /is_disabled/,
      context: 'Index',
    },
    {
      sql: 'ALTER INDEX IX_Customer_Id ON dbo.Customer REBUILD;',
      category: 'Alter Index',
      check: /fill_factor/,
      context: 'Index',
    },
    {
      sql: 'DROP INDEX IX_Customer_Id ON dbo.Customer;',
      category: 'Drop Index',
      check: /OBJECT_ID\(N'dbo\.Customer', N'U'\)[\s\S]*is_absent/,
      context: 'Index',
    },
  ];

  for (const { sql, category, check, context } of cases) {
    const [item] = extractSopItems(
      tableStorage(
        ['Item', 'Query'],
        ['CustomerRefresh', codeMacro(sql)],
        `<p>Aplikasi di IP 172.18.134.124 (${context})</p>`,
      ),
    ).items;
    assert.equal(item?.category, category, sql);
    assert.match(item?.script_check || '', check, sql);
  }
});

test('skips application deployment sections and processes rollback sections', () => {
  const storage = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Data)</p>',
    '<table><tr><th>Database</th><th>Item</th><th>Query</th></tr>',
    `<tr><td>BRISURF</td><td>FirstItem</td><td>${codeMacro('UPDATE dbo.FirstItem SET active = 1;')}</td></tr></table>`,
    '<h2>B. DEPLOYMENT</h2>',
    '<p>Aplikasi di IP 172.18.134.125 (Data)</p>',
    '<table><tr><th>Database</th><th>Item</th><th>Query</th></tr>',
    `<tr><td>BRISURF</td><td>SkipItem</td><td>${codeMacro('UPDATE dbo.SkipItem SET active = 1;')}</td></tr></table>`,
    '<h2>C. ROLLBACK</h2>',
    '<p>Aplikasi di IP 172.18.134.126 (Table)</p>',
    '<table><tr><th>Database</th><th>Item</th><th>Query</th></tr>',
    `<tr><td>BRISURF</td><td>RestoreItem</td><td>${codeMacro('DROP TABLE dbo.RestoreItem;')}</td></tr></table>`,
  ].join('');
  const items = extractSopItems(storage).items;

  assert.deepEqual(items.map((item) => item.object_name), ['FirstItem', 'RestoreItem']);
  assert.deepEqual(items.map((item) => item.source_phase), ['pra_deployment', 'rollback']);
  assert.equal(items[1]?.group_stage, 'rollback');
  assert.equal(items[1]?.ip_address, '172.18.134.126');
});

test('keeps phase from the Confluence section separate from query classification', () => {
  const storage = tableStorage(
    ['Database', 'Item', 'Query'],
    ['BRISURF', 'FirstItem', codeMacro('-- Rollback note in SQL comment\nUPDATE dbo.FirstItem SET active = 1;')],
    '<p>Aplikasi di IP 172.18.134.124 (Data)</p>',
  );
  const [item] = extractSopItems(storage).items;

  assert.equal(item?.group_stage, 'rollback');
  assert.equal(item?.source_phase, 'pra_deployment');
});

test('extracts all expanded SQL cells, maps SP-column hints, and ignores dash cells', () => {
  const storage = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Data)</p>',
    '<table><tr><th>Database</th><th>Value Item</th><th>Script</th><th>SP</th><th>Index</th></tr>',
    '<tr><td>BRISURF</td><td>ExplicitItem</td>',
    '<td><div class="expand-container"><div class="expand-content"><pre class="syntaxhighlighter-pre">UPDATE dbo.Source SET active = 1;</pre></div></div></td>',
    '<td><div class="expand-container"><div class="expand-content"><code>EXEC dbo.UpdateSource;</code></div></div></td>',
    '<td>-</td></tr></table>',
  ].join('');
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.object_name), ['ExplicitItem', 'ExplicitItem']);
  assert.equal(items.find((item) => item.script_execute.startsWith('EXEC'))?.category, 'Execute SP');
});

test('joins a separate Expand source USE block to the procedure script in the same row', () => {
  const procedure = 'CREATE PROCEDURE dbo.AmortizationAnnuallyHouseKeeping AS\nBEGIN\n    SELECT 1;\nEND';
  const storage = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Stored Procedure)</p>',
    '<table><tr><th>Database</th><th>Value Item</th><th>Script</th><th>SP</th></tr>',
    `<tr><td>BRISURF_CHANNEL</td><td>AmortizationAnnuallyHouseKeeping</td><td>${codeMacro('USE [BRISURF_DASHBOARD]\nGO')}</td><td>${codeMacro(procedure)}</td></tr></table>`,
  ].join('');
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 1);
  assert.equal(items[0]?.script_execute, `USE [BRISURF_DASHBOARD]\nGO\n${procedure}`);
  assert.equal(items[0]?.group_key, 'group-sp');
});

test('joins preceding USE and SET directive rows to the next stored procedure', () => {
  const procedure = 'CREATE PROCEDURE dbo.AmortizationAnnuallyHouseKeeping AS\nBEGIN\n    SELECT 1;\nEND';
  const rows = [
    ['BRISURF_CHANNEL', 'Covering Expand source', 'Covering Expand source\nUSE [BRISURF_DASHBOARD]'],
    ['BRISURF_CHANNEL', 'Options', codeMacro('SET ANSI_NULLS ON')],
    ['BRISURF_CHANNEL', 'Options', codeMacro('SET QUOTED_IDENTIFIER ON')],
    ['BRISURF_CHANNEL', 'AmortizationAnnuallyHouseKeeping', codeMacro(procedure)],
  ].map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`);
  const storage = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Stored Procedure)</p>',
    '<table><tr><th>Database</th><th>Value Item</th><th>Script</th></tr>',
    ...rows,
    '</table>',
  ].join('');
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 1);
  assert.equal(
    items[0]?.script_execute,
    `USE [BRISURF_DASHBOARD]\nGO\nSET ANSI_NULLS ON\nGO\nSET QUOTED_IDENTIFIER ON\nGO\n${procedure}`,
  );
  assert.equal(items[0]?.group_key, 'group-sp');
});

test('joins a USE-only row to the CREATE TABLE query below it', () => {
  const createTable = 'CREATE TABLE [dbo].[ReferenceFeeSummary] ([MakerId] varchar(8) NULL);';
  const rows = [
    `<tr><td>BRISURF_DASHBOARD</td><td>ReferenceFeeSummary</td><td>Covering Expand source\nUSE [BRISURF_DASHBOARD]</td></tr>`,
    `<tr><td>BRISURF_DASHBOARD</td><td>ReferenceFeeSummary</td><td>${codeMacro(createTable)}</td></tr>`,
  ];
  const storage = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Table)</p>',
    '<table><tr><th>Database</th><th>Value Item</th><th>Script</th></tr>',
    ...rows,
    '</table>',
  ].join('');
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 1);
  assert.equal(items[0]?.script_execute, `USE [BRISURF_DASHBOARD]\nGO\n${createTable}`);
  assert.equal(items[0]?.category, 'Create Table');
});

test('keeps USE and SET directives on every GO-separated query from one code block', () => {
  const sql = [
    'USE [BRISURF_CHANNEL]',
    'GO',
    'SET ANSI_NULLS ON',
    'GO',
    'CREATE NONCLUSTERED INDEX [IX_First] ON dbo.FirstTable (Id)',
    'GO',
    'CREATE NONCLUSTERED INDEX [IX_Second] ON dbo.SecondTable (Id)',
  ].join('\n');
  const items = extractSopItems(
    tableStorage(
      ['Database', 'Item', 'Script'],
      ['BRISURF_CHANNEL', 'TwoIndexes', codeMacro(sql)],
      '<p>Aplikasi BRISURF di IP 172.18.134.124 (Index)</p>',
    ),
  ).items;

  assert.equal(items.length, 1);
  assert.deepEqual(items[0]?.object_names, ['IX_First', 'IX_Second']);
  assert.match(items[0]?.script_execute || '', /^USE \[BRISURF_CHANNEL\]\nGO\nSET ANSI_NULLS ON\nGO\nCREATE NONCLUSTERED INDEX/);
  assert.match(items[0]?.script_execute || '', /GO\s+USE \[BRISURF_CHANNEL\]\nGO\nSET ANSI_NULLS ON\nGO\nCREATE NONCLUSTERED INDEX \[IX_Second\]/);
});

test('ignores a prose code block containing the word rollback', () => {
  const items = extractSopItems(
    tableStorage(
      ['Database', 'Item', 'Script'],
      ['BRISURF', 'RollbackGuide', codeMacro('How to Run Bamboo Rollback Release Plan')],
      '<p>C. ROLLBACK</p>',
    ),
  ).items;

  assert.equal(items.length, 0);
});

test('captures rendered Expand code blocks with section and context state', () => {
  const html = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi di IP 172.18.134.124 (Stored Procedure)</p>',
    '<div class="expand-content"><code>EXEC dbo.UpdateSource;</code></div>',
  ].join('');
  const [block] = extractCodeBlocks(html);

  assert.ok(block);
  assert.equal(block.text, 'EXEC dbo.UpdateSource;');
  assert.equal(block.phase, 'pra_deployment');
  assert.equal(block.ip_address, '172.18.134.124');
  assert.equal(block.object_hint, 'Stored Procedure');
});

test('preserves Confluence context order and separates source tables by IP and object type', () => {
  const storage = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi BRISURF di IP 172.18.134.124 (Stored Procedure)</p>',
    `<table><tr><th>Database</th><th>Value Item</th><th>Script</th></tr><tr><td>BRISURF</td><td>FirstItem</td><td>${codeMacro('-- script mentions IP 172.18.134.200\nCREATE PROCEDURE dbo.FirstItem AS SELECT 1;')}</td></tr></table>`,
    '<p>Aplikasi BRISURF di IP 172.18.134.126 (Table)</p>',
    `<table><tr><th>Database</th><th>Value Item</th><th>Script</th></tr><tr><td>BRISURF_HIST</td><td>SecondItem</td><td>${codeMacro('CREATE TABLE dbo.SecondItem (id int);')}</td></tr></table>`,
  ].join('');
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.ordinal), [1, 2]);
  assert.deepEqual(items.map((item) => item.ip_address), ['172.18.134.124', '172.18.134.126']);
  assert.deepEqual(items.map((item) => item.context_type), ['Stored Procedure', 'Table']);
  assert.notEqual(items[0]?.context_id, items[1]?.context_id);
});

test('removes the Expand source caption while retaining the SQL preamble', () => {
  const sql = 'Covering Expand source\nUSE [BRISURF_DASHBOARD]\nGO\nSET ANSI_NULLS ON\nGO\nCREATE PROCEDURE dbo.CaptionTest AS SELECT 1;';
  const storage = tableStorage(
    ['Database', 'Value Item', 'Script'],
    ['BRISURF_DASHBOARD', 'CaptionTest', codeMacro(sql)],
    '<p>Aplikasi BRISURF di IP 172.18.134.124 (Stored Procedure)</p>',
  );
  const [item] = extractSopItems(storage).items;

  assert.ok(item);
  assert.equal(item.context_type, 'Stored Procedure');
  assert.equal(item.script_execute.startsWith('Covering Expand source'), false);
  assert.match(item.script_execute, /^USE \[BRISURF_DASHBOARD\]/);
});

test('does not treat SQL inside a block comment as the start of a rollback script', () => {
  const block = {
    index: 1,
    heading: 'C. ROLLBACK',
    phase: 'rollback' as const,
    ip_address: '172.18.75.18',
    object_hint: 'Table',
    context_id: 'context-1',
    text: [
      '/* ROLLBACK DEPLOYMENT',
      '   Stored Procedure and Table',
      '*/',
      'USE [BRISURF_CHANNEL]',
      'GO',
      '/*',
      'SELECT name, type_desc FROM sys.objects;',
      '*/',
      'DROP PROCEDURE IF EXISTS dbo.RollbackProcedure;',
      'GO',
      'DROP TABLE IF EXISTS dbo.RollbackTable;',
      'GO',
      'SELECT name, type_desc FROM sys.objects;',
      'GO',
    ].join('\n'),
  };
  const items = extractSopItems('', { blocks: [block] }).items;

  assert.equal(items.length, 3);
  assert.match(items[0]!.script_execute, /DROP PROCEDURE IF EXISTS dbo\.RollbackProcedure/);
  assert.match(items[1]!.script_execute, /DROP TABLE IF EXISTS dbo\.RollbackTable/);
  assert.match(items[2]!.script_execute, /^\/\* ROLLBACK DEPLOYMENT[\s\S]*USE \[BRISURF_CHANNEL\]\nGO\nSELECT name, type_desc FROM sys\.objects;/);
  assert.equal(items.some((item) => item.script_execute.includes('ROLLBACK DEPLOYMENT')), true);
});

test('preserves ordered Item values for the Object/Table column', () => {
  const storage = tableStorage(
    ['Database', 'Item', 'Script'],
    [
      'BRISURF',
      '<ol><li>dbo.FirstObject</li><li>dbo.SecondObject</li><li>dbo.ThirdObject</li></ol>',
      codeMacro('DROP TABLE dbo.FirstObject;'),
    ],
    '<p>Aplikasi BRISURF di IP 172.18.134.124 (Table)</p>',
  );
  const [item] = extractSopItems(storage).items;

  assert.deepEqual(item?.object_names, ['dbo.FirstObject', 'dbo.SecondObject', 'dbo.ThirdObject']);
  assert.equal(item?.object_list_type, 'ordered');
});

test('separates different SQL operation categories from one Expand source cell', () => {
  const storage = tableStorage(
    ['Database', 'Item', 'Script'],
    [
      'BRISURF',
      'MultipleQueries',
      `<ac:structured-macro ac:name="expand"><ac:rich-text-body>${codeMacro('UPDATE dbo.FirstTable SET active = 1;')}${codeMacro('DELETE FROM dbo.SecondTable WHERE active = 0;')}</ac:rich-text-body></ac:structured-macro>`,
    ],
    '<p>Aplikasi BRISURF di IP 172.18.134.124 (Data)</p>',
  );
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.category), ['Update Data', 'Delete Data']);
  assert.deepEqual(
    items.map((item) => item.script_execute),
    ['UPDATE dbo.FirstTable SET active = 1;', 'DELETE FROM dbo.SecondTable WHERE active = 0;'],
  );
  assert.match(items[0]?.script_check || '', /\[dbo\]\.\[FirstTable\]/);
  assert.match(items[1]?.script_check || '', /\[dbo\]\.\[SecondTable\]/);
});

test('groups multi-database rollback by database and object type and keeps verification on the final run', () => {
  const sql = [
    '/* Optional backup query; must not run:',
    'SELECT * INTO BRISURF_DASHBOARD.dbo.ReferenceFeeSummary_BAK_ROLLBACK FROM BRISURF_DASHBOARD.dbo.ReferenceFeeSummary;',
    '*/',
    'USE [BRISURF_DASHBOARD]',
    'GO',
    'DROP PROCEDURE IF EXISTS dbo.InquiryReferenceFeeSummary_VA1_M61;',
    'DROP PROCEDURE IF EXISTS dbo.SummaryReferenceFee_VA1_M61;',
    'GO',
    'USE [BRISURF_HIST]',
    'GO',
    'DROP PROCEDURE IF EXISTS dbo.GetDataCoveringRenewalForAmortization_VA1_M61;',
    'GO',
    'USE [BRISURF_DASHBOARD]',
    'GO',
    "IF OBJECT_ID('dbo.ReferenceFeeSummary', 'U') IS NOT NULL",
    'BEGIN',
    '    DROP INDEX IF EXISTS IX_ReferenceFeeSummary_MakerId ON dbo.ReferenceFeeSummary;',
    '    DROP INDEX IF EXISTS IX_ReferenceFeeSummary_SummaryDate ON dbo.ReferenceFeeSummary;',
    'END',
    'GO',
    'USE [BRISURF_DASHBOARD]',
    'GO',
    'DROP TABLE IF EXISTS dbo.ReferenceFeeSummary;',
    'GO',
    'USE [BRISURF_HIST]',
    'GO',
    'DROP TABLE IF EXISTS dbo.CoveringRenewalTemp;',
    'GO',
    '-- 4. Verifikasi (harus kosong)',
    'SELECT name, type_desc FROM BRISURF_DASHBOARD.sys.objects WHERE name IN (',
    "'InquiryReferenceFeeSummary_VA1_M61', 'SummaryReferenceFee_VA1_M61', 'ReferenceFeeSummary'",
    ')',
    'UNION ALL',
    'SELECT name, type_desc FROM BRISURF_HIST.sys.objects WHERE name IN (',
    "'GetDataCoveringRenewalForAmortization_VA1_M61', 'CoveringRenewalTemp'",
    ');',
    'GO',
  ].join('\n');
  const storage = [
    '<h2>C. ROLLBACK</h2>',
    '<p>Aplikasi BRISURF di IP 172.18.141.66</p>',
    '<table><tr><th>Database</th><th>Item</th><th>Script</th></tr>',
    `<tr><td>BRISURF_DASHBOARD BRISURF_HIST</td><td><ul>${[
      'BRISURF_DASHBOARD.dbo.InquiryReferenceFeeSummary_VA1_M61',
      'BRISURF_DASHBOARD.dbo.SummaryReferenceFee_VA1_M61',
      'BRISURF_HIST.dbo.GetDataCoveringRenewalForAmortization_VA1_M61',
      'BRISURF_DASHBOARD.dbo.ReferenceFeeSummary.IX_ReferenceFeeSummary_MakerId',
      'BRISURF_DASHBOARD.dbo.ReferenceFeeSummary.IX_ReferenceFeeSummary_SummaryDate',
      'BRISURF_DASHBOARD.dbo.ReferenceFeeSummary',
      'BRISURF_HIST.dbo.CoveringRenewalTemp',
    ].map((item) => `<li>${item}</li>`).join('')}</ul></td><td>${codeMacro(sql)}</td></tr></table>`,
  ].join('');
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 5);
  assert.deepEqual(
    items.map((item) => [item.database, item.context_type]),
    [
      ['BRISURF_DASHBOARD', 'Stored Procedure'],
      ['BRISURF_HIST', 'Stored Procedure'],
      ['BRISURF_DASHBOARD', 'Index'],
      ['BRISURF_DASHBOARD', 'Table'],
      ['BRISURF_HIST', 'Table'],
    ],
  );
  assert.deepEqual(items[0]?.object_names, [
    'BRISURF_DASHBOARD.dbo.InquiryReferenceFeeSummary_VA1_M61',
    'BRISURF_DASHBOARD.dbo.SummaryReferenceFee_VA1_M61',
  ]);
  assert.deepEqual(items[2]?.object_names, [
    'BRISURF_DASHBOARD.dbo.ReferenceFeeSummary.IX_ReferenceFeeSummary_MakerId',
    'BRISURF_DASHBOARD.dbo.ReferenceFeeSummary.IX_ReferenceFeeSummary_SummaryDate',
  ]);
  assert.match(items[2]?.script_check || '', /FROM \(VALUES[\s\S]*AS v\(index_name, table_name\)/);
  assert.match(items[2]?.script_check || '', /IX_ReferenceFeeSummary_MakerId[\s\S]*IX_ReferenceFeeSummary_SummaryDate/);
  assert.match(items[2]?.script_execute || '', /IF OBJECT_ID[\s\S]*DROP INDEX IF EXISTS IX_ReferenceFeeSummary_MakerId[\s\S]*DROP INDEX IF EXISTS IX_ReferenceFeeSummary_SummaryDate[\s\S]*END/);
  assert.equal(
    items.some((item) =>
      item.script_execute
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/--[^\r\n]*/g, '')
        .includes('SELECT * INTO'),
    ),
    false,
  );
  assert.equal(items.slice(0, 4).some((item) => item.script_check.includes('sys.objects')), false);
  assert.match(items[4]?.script_check || '', /4\. Verifikasi[\s\S]*sys\.objects/);
});

test('classifies SSMS SET-prefixed Create Table, Alter Table, and Insert Data under Table with distinct checks', () => {
  const storage = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi BRISURF di IP 172.18.141.66 (Table)</p>',
    '<table><tr><th>Database</th><th>Value Item</th><th>Script</th></tr>',
    `<tr><td>BRISURF_DASHBOARD</td><td>ReferenceFeeSummary</td><td>${codeMacro('USE [BRISURF_DASHBOARD]\nGO\nSET ANSI_NULLS ON\nGO\nSET QUOTED_IDENTIFIER ON\nGO\nCREATE TABLE [dbo].[ReferenceFeeSummary] ([MakerId] varchar(8) NULL);')}</td></tr>`,
    `<tr><td>BRISURF_DASHBOARD</td><td>ReferenceFeeSummary</td><td>${codeMacro('USE [BRISURF_DASHBOARD]\nGO\nALTER TABLE [dbo].[ReferenceFeeSummary] ADD [Note] varchar(50) NULL;')}</td></tr>`,
    `<tr><td>BRISURF_DASHBOARD</td><td>ReferenceFeeSummary</td><td>${codeMacro("USE [BRISURF_DASHBOARD]\nGO\nINSERT INTO [dbo].[ReferenceFeeSummary] ([MakerId]) VALUES ('1234');")}</td></tr>`,
    '</table>',
  ].join('');
  const items = extractSopItems(storage).items;

  assert.deepEqual(items.map((item) => item.category), ['Create Table', 'Alter Table', 'Insert Data']);
  assert.ok(items.every((item) => item.context_type === 'Table'));
  assert.match(items[0]?.script_check || '', /OBJECT_ID\(N'dbo\.ReferenceFeeSummary', N'U'\)[\s\S]*table_status/);
  assert.match(items[1]?.script_check || '', /max_length[\s\S]*sys\.columns/);
  assert.match(items[2]?.script_check || '', /N'INSERT'[\s\S]*COUNT_BIG/);
  assert.equal(new Set(items.map((item) => item.script_check)).size, 3);
});

test('keeps SET ANSI_PADDING ON indexes and pre-deployment DROP INDEX in Index group with exact table filter', () => {
  const storage = [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi BRISURF di IP 172.18.141.66 (Index)</p>',
    '<table><tr><th>Database</th><th>Value Item</th><th>SP</th><th>Index</th></tr>',
    `<tr><td>BRISURF_DASHBOARD</td><td>IX_ReferenceFeeSummary_MakerId</td><td>-</td><td>${codeMacro('USE [BRISURF_DASHBOARD]\nGO\nSET ANSI_PADDING ON\nGO\nCREATE NONCLUSTERED INDEX [IX_ReferenceFeeSummary_MakerId] ON [dbo].[ReferenceFeeSummary] ([MakerId]);')}</td></tr>`,
    `<tr><td>BRISURF_CHANNEL</td><td>IX_CoveringRenewalTemp_isGenerate</td><td>-</td><td>${codeMacro("USE [BRISURF_CHANNEL]\nGO\nIF EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_CoveringRenewalTemp_isGenerate')\nBEGIN\n  DROP INDEX [IX_CoveringRenewalTemp_isGenerate] ON [dbo].[CoveringRenewalTemp];\nEND\nGO\nCREATE NONCLUSTERED INDEX [IX_CoveringRenewalTemp_isGenerate] ON [dbo].[CoveringRenewalTemp] ([isGenerate]);")}</td></tr>`,
    '</table>',
  ].join('');
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 3);
  assert.deepEqual(items.map((item) => item.group_key), ['group-index', 'group-index', 'group-index']);
  assert.deepEqual(items.map((item) => item.category), ['Create Index', 'Drop Index', 'Create Index']);
  assert.match(items[0]?.script_check || '', /OBJECT_ID\(N'dbo\.ReferenceFeeSummary', N'U'\)/);
  assert.doesNotMatch(items[0]?.script_check || '', /dbo\.GO/);
  assert.match(items[1]?.script_check || '', /OBJECT_ID\(N'dbo\.CoveringRenewalTemp', N'U'\)[\s\S]*is_absent/);
});

test('does not misclassify a pre-deployment SP as rollback when body mentions rollback in comments', () => {
  const sp = [
    'USE [BRISURF_CHANNEL_AMOR]',
    'GO',
    'SET ANSI_NULLS ON',
    'GO',
    'CREATE PROCEDURE [dbo].[GenerateAmortization]',
    'AS',
    'BEGIN',
    '  -- rollback semua jika gagal',
    '  DELETE a FROM dbo.AmortizationCurrent a WHERE a.Id = 1;',
    'END',
  ].join('\n');
  const [item] = extractSopItems(
    tableStorage(
      ['Database', 'Value Item', 'Script'],
      ['BRISURF_CHANNEL_AMOR', 'GenerateAmortization', codeMacro(sp)],
      '<p>Aplikasi BRISURF di IP 172.18.75.18 (Stored Procedure)</p>',
    ),
  ).items;

  assert.equal(item?.group_key, 'group-sp');
  assert.equal(item?.group_stage, 'development');
  assert.equal(item?.category, 'Create SP');
  assert.match(item?.script_check || '', /create_date/);
});

test('differentiates Drop Table and Delete Data in Rollback with distinct Script Check queries', () => {
  const storage = [
    '<h2>C. ROLLBACK</h2>',
    '<p>Aplikasi BRISURF di IP 172.18.141.66 (Table)</p>',
    '<table><tr><th>Database</th><th>Value Item</th><th>Script</th></tr>',
    `<tr><td>BRISURF_DASHBOARD</td><td>ReferenceFeeSummary</td><td>${codeMacro('USE [BRISURF_DASHBOARD]\nGO\nDROP TABLE IF EXISTS [dbo].[ReferenceFeeSummary];\nGO\nDELETE a FROM [dbo].[ReferenceFeeAudit] a WHERE a.BatchId = 1;')}</td></tr>`,
    '</table>',
  ].join('');
  const items = extractSopItems(storage).items;

  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.group_stage), ['rollback', 'rollback']);
  assert.deepEqual(items.map((item) => item.category), ['Drop Table', 'Delete Data']);
  assert.match(items[0]?.script_check || '', /OBJECT_ID\(N'dbo\.ReferenceFeeSummary', N'U'\)[\s\S]*is_absent/);
  assert.match(items[1]?.script_check || '', /N'DELETE'[\s\S]*remaining_rows FROM \[dbo\]\.\[ReferenceFeeAudit\]/);
  assert.notEqual(items[0]?.script_check, items[1]?.script_check);
});
