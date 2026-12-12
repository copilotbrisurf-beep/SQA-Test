import assert from 'node:assert/strict';
import test from 'node:test';
import { extractSopItemsFromPageBodies } from './confluence.js';

function codeMacro(sql: string): string {
  return `<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[${sql}]]></ac:plain-text-body></ac:structured-macro>`;
}

function storageTable(items: Array<{ name: string; sql: string }>): string {
  const rows = items
    .map(({ name, sql }) => `<tr><td>BRISURF</td><td>${name}</td><td>${codeMacro(sql)}</td></tr>`)
    .join('');
  return [
    '<h2>A. PRA DEPLOYMENT</h2>',
    '<p>Aplikasi BRISURF di IP 172.18.134.124 (Data)</p>',
    '<table><tr><th>Database</th><th>Item</th><th>Script</th></tr>',
    rows,
    '</table>',
  ].join('');
}

test('uses the more complete SOP parse when Confluence view omits code macros', () => {
  const storageBody = storageTable([
    { name: 'FirstItem', sql: 'UPDATE dbo.FirstItem SET active = 1;' },
    { name: 'SecondItem', sql: 'DELETE FROM dbo.SecondItem WHERE active = 0;' },
  ]);
  const viewBody = storageTable([
    { name: 'FirstItem', sql: 'UPDATE dbo.FirstItem SET active = 1;' },
  ]);

  const parsed = extractSopItemsFromPageBodies(storageBody, viewBody);

  assert.deepEqual(
    parsed.items.map((item) => item.object_name),
    ['FirstItem', 'SecondItem'],
  );
});

test('uses the rendered view when it contains more SQL than storage', () => {
  const storageBody = storageTable([
    { name: 'FirstItem', sql: 'UPDATE dbo.FirstItem SET active = 1;' },
  ]);
  const viewBody = storageTable([
    { name: 'FirstItem', sql: 'UPDATE dbo.FirstItem SET active = 1;' },
    { name: 'SecondItem', sql: 'DELETE FROM dbo.SecondItem WHERE active = 0;' },
  ]);

  const parsed = extractSopItemsFromPageBodies(storageBody, viewBody);

  assert.deepEqual(
    parsed.items.map((item) => item.object_name),
    ['FirstItem', 'SecondItem'],
  );
});

test('prefers fuller storage SQL over a view with one extra short query', () => {
  const fullSql = `UPDATE dbo.FirstItem SET value = '${'x'.repeat(500)}';`;
  const storageBody = storageTable([{ name: 'FirstItem', sql: fullSql }]);
  const viewBody = storageTable([
    { name: 'FirstItem', sql: 'UPDATE dbo.FirstItem SET value = 1;' },
    { name: 'SecondItem', sql: 'DELETE FROM dbo.SecondItem WHERE id = 1;' },
  ]);

  const parsed = extractSopItemsFromPageBodies(storageBody, viewBody);

  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0]?.script_execute, fullSql);
});
