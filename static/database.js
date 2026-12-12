const byId = (id) => document.getElementById(id);

const ENGINE_DEFAULTS = {
  mssql: { port: 1433, label: 'SQL Server' },
  postgresql: { port: 5432, label: 'PostgreSQL' },
  mysql: { port: 3306, label: 'MySQL / MariaDB' },
  oracle: { port: 1521, label: 'Oracle Database' },
};

const state = {
  profiles: [],
  testResults: new Map(), // profile_id -> { ok, message }
  dbOverviews: new Map(),
  connectionTreeNodes: new Map(),
  databaseTreeNodes: new Map(),
  editingProfileId: '',
  portTouched: false,
};
let activeTableContext = null;

function showWorkspaceView(viewPanelId, label) {
  const allPanels = ['konfigurasi-db-main', 'panel-db-detail', 'panel-table', 'panel-sp', 'panel-index'];
  for (const id of allPanels) {
    const el = byId(id);
    if (el) el.classList.toggle('hidden', id !== viewPanelId);
  }
  const topLabel = byId('top-view-label');
  if (topLabel) topLabel.textContent = label;

  const navDb = byId('nav-konfigurasi-db');
  const navBadge = byId('nav-konfigurasi-badge');
  const isConfig = viewPanelId === 'konfigurasi-db-main';
  if (navDb && navBadge) {
    navDb.setAttribute('aria-current', isConfig ? 'page' : 'false');
    if (isConfig) {
      navDb.className = 'flex items-center justify-between px-3 py-2 rounded bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer transition-colors duration-state-change text-left';
      navBadge.classList.remove('hidden');
    } else {
      navDb.className = 'flex items-center justify-between px-3 py-2 rounded text-light-on-surface hover:bg-light-surface-container font-label text-label-md cursor-pointer transition-colors duration-state-change text-left';
      navBadge.classList.add('hidden');
    }
  }
}

function showPageFeedback(text, type = 'info') {
  const el = byId('db-page-feedback');
  if (!el) return;
  if (!text) {
    el.classList.add('hidden');
    return;
  }
  el.textContent = text;
  el.classList.remove(
    'hidden',
    'bg-light-error-container',
    'border-light-error',
    'text-light-on-error-container',
    'bg-light-secondary-container',
    'border-light-secondary',
    'text-light-on-secondary-container',
    'bg-light-surface-container-low',
    'border-light-outline-variant',
    'text-light-on-surface',
  );
  if (type === 'error') {
    el.classList.add('bg-light-error-container', 'border-light-error', 'text-light-on-error-container');
  } else if (type === 'success') {
    el.classList.add('bg-light-secondary-container', 'border-light-secondary', 'text-light-on-secondary-container');
  } else {
    el.classList.add('bg-light-surface-container-low', 'border-light-outline-variant', 'text-light-on-surface');
  }
}

function setFormFeedback(text, isError = false, isSuccess = false) {
  const el = byId('conn-feedback');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('text-light-on-surface-variant', 'text-light-error', 'text-light-secondary');
  if (isError) el.classList.add('text-light-error');
  else if (isSuccess) el.classList.add('text-light-secondary');
  else el.classList.add('text-light-on-surface-variant');
}

function syncEngineFields() {
  const engine = byId('cfg-engine')?.value || 'mssql';
  const isPg = engine === 'postgresql';
  byId('cfg-sslmode-wrap')?.classList.toggle('hidden', !isPg);
  byId('cfg-sslrootcert-wrap')?.classList.toggle('hidden', !isPg);
  if (!state.editingProfileId && !state.portTouched) {
    const def = ENGINE_DEFAULTS[engine] || ENGINE_DEFAULTS.mssql;
    const portEl = byId('cfg-port');
    if (portEl) portEl.value = String(def.port);
  }
}

function resetFormToNew() {
  state.editingProfileId = '';
  state.portTouched = false;
  byId('cfg-profile-id').value = '';
  byId('cfg-label').value = '';
  byId('cfg-engine').value = 'mssql';
  byId('cfg-database').value = '';
  byId('cfg-host').value = '';
  byId('cfg-port').value = '1433';
  byId('cfg-timeout').value = '30';
  byId('cfg-username').value = '';
  byId('cfg-password').value = '';
  byId('cfg-password').required = true;
  byId('cfg-password-hint').textContent = '';
  byId('cfg-sslmode').value = '';
  byId('cfg-sslrootcert').value = '';
  byId('cfg-allowlisted').checked = true;
  byId('db-form-mode').textContent = 'Mode: Koneksi Baru';
  syncEngineFields();
  setFormFeedback('Masukkan detail server database baru lalu klik Test Koneksi atau Simpan Konfigurasi.');
}

function fillFormForEdit(profile) {
  state.editingProfileId = profile.profile_id;
  state.portTouched = true;
  byId('cfg-profile-id').value = profile.profile_id;
  byId('cfg-label').value = profile.label || '';
  byId('cfg-engine').value = profile.engine || 'mssql';
  byId('cfg-database').value = profile.database || '';
  byId('cfg-host').value = profile.host || '';
  byId('cfg-port').value = String(profile.port || (ENGINE_DEFAULTS[profile.engine]?.port ?? 1433));
  byId('cfg-timeout').value = String(profile.timeout_sec || 30);
  byId('cfg-username').value = profile.username || '';
  byId('cfg-password').value = '';
  byId('cfg-password').required = false;
  byId('cfg-password-hint').textContent = '(kosongkan untuk mempertahankan password OS keyring)';
  byId('cfg-sslmode').value = profile.sslmode || '';
  byId('cfg-sslrootcert').value = '';
  byId('cfg-allowlisted').checked = profile.allowlisted === true;
  byId('db-form-mode').textContent = `Mode: Edit ${profile.label || profile.profile_id}`;
  syncEngineFields();
  setFormFeedback(`Mengedit "${profile.label}". Klik Simpan Konfigurasi atau Test Koneksi.`);
  byId('cfg-label')?.focus();
}

function makeStatusBadge(profile) {
  const testRes = state.testResults.get(profile.profile_id);
  const span = document.createElement('span');
  const icon = document.createElement('span');
  icon.className = 'material-symbols-outlined text-sm';
  icon.setAttribute('aria-hidden', 'true');
  const text = document.createElement('span');

  if (testRes && testRes.ok === false) {
    span.className = 'inline-flex items-center gap-1 px-2.5 py-0.5 rounded bg-light-error-container text-light-on-error-container font-label text-label-md';
    icon.textContent = 'error';
    text.textContent = 'Gagal';
    span.title = testRes.message;
  } else if (testRes && testRes.ok === true) {
    span.className = 'inline-flex items-center gap-1 px-2.5 py-0.5 rounded bg-light-secondary-container text-light-on-secondary-container font-label text-label-md';
    icon.textContent = 'check_circle';
    text.textContent = 'Terhubung';
    span.title = testRes.message;
  } else if (profile.allowlisted) {
    span.className = 'inline-flex items-center gap-1 px-2.5 py-0.5 rounded bg-light-secondary-container text-light-on-secondary-container font-label text-label-md';
    icon.textContent = 'check_circle';
    text.textContent = 'Allowlisted';
  } else {
    span.className = 'inline-flex items-center gap-1 px-2.5 py-0.5 rounded bg-light-surface-variant text-light-on-surface-variant font-label text-label-md';
    icon.textContent = 'pause_circle';
    text.textContent = 'Nonaktif';
  }
  span.append(icon, text);
  return span;
}

function renderConnectionsTable(profiles) {
  const tbody = byId('db-connections-tbody');
  const badge = byId('db-active-count');
  const allowlistedCount = profiles.filter((p) => p.allowlisted).length;
  if (badge) badge.textContent = `${allowlistedCount} Allowlisted • ${profiles.length} Total`;
  if (!tbody) return;
  tbody.replaceChildren();

  if (!profiles.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'px-gutter-md py-6 text-center text-body-md text-light-on-surface-variant';
    td.textContent = 'Belum ada koneksi database tersimpan di OS keyring. Gunakan form Detail Konfigurasi Koneksi di bawah untuk menambahkan.';
    tr.append(td);
    tbody.append(tr);
    return;
  }

  for (const profile of profiles) {
    const tr = document.createElement('tr');
    tr.className = 'hover:bg-light-surface-container-low transition-colors duration-state-change';

    const tdLabel = document.createElement('td');
    tdLabel.className = 'px-gutter-md py-3 font-label text-label-lg text-light-on-surface';
    tdLabel.textContent = profile.label || profile.profile_id;

    const tdEngine = document.createElement('td');
    tdEngine.className = 'px-gutter-md py-3 font-mono text-mono-sm text-light-on-surface-variant';
    tdEngine.textContent = profile.engine_label || ENGINE_DEFAULTS[profile.engine]?.label || 'SQL Server';

    const tdHost = document.createElement('td');
    tdHost.className = 'px-gutter-md py-3 font-mono text-mono-sm text-light-on-surface tabular-nums whitespace-nowrap';
    tdHost.textContent = `${profile.host || '—'}:${profile.port || '—'}`;

    const tdDb = document.createElement('td');
    tdDb.className = 'px-gutter-md py-3 font-mono text-mono-md text-light-on-surface';
    tdDb.textContent = profile.database || '—';

    const tdUser = document.createElement('td');
    tdUser.className = 'px-gutter-md py-3 font-mono text-mono-sm text-light-on-surface-variant';
    tdUser.textContent = profile.username || '—';

    const tdStatus = document.createElement('td');
    tdStatus.className = 'px-gutter-md py-3';
    tdStatus.append(makeStatusBadge(profile));

    const tdAction = document.createElement('td');
    tdAction.className = 'px-gutter-md py-3 text-right whitespace-nowrap';
    const actions = document.createElement('div');
    actions.className = 'inline-flex items-center gap-gutter-xs';

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'px-2.5 py-1 rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-secondary hover:bg-light-surface-container font-label text-label-md cursor-pointer transition-colors duration-state-change';
    testBtn.textContent = 'Test Koneksi';
    testBtn.addEventListener('click', () => testSavedConnection(profile, testBtn));

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'px-2.5 py-1 rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-variant font-label text-label-md cursor-pointer transition-colors duration-state-change';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => {
      showWorkspaceView('konfigurasi-db-main', 'Konfigurasi DB');
      fillFormForEdit(profile);
    });

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'px-2.5 py-1 rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface-variant hover:bg-light-surface-container font-label text-label-md cursor-pointer transition-colors duration-state-change';
    toggleBtn.textContent = profile.allowlisted ? 'Nonaktifkan' : 'Aktifkan';
    toggleBtn.addEventListener('click', () => toggleAllowlist(profile.profile_id, !profile.allowlisted));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.title = 'Hapus koneksi';
    delBtn.setAttribute('aria-label', `Hapus ${profile.label || profile.profile_id}`);
    delBtn.className = 'inline-flex items-center justify-center p-1.5 rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-error hover:bg-light-error-container hover:text-light-on-error-container cursor-pointer transition-colors duration-state-change';
    const delIcon = document.createElement('span');
    delIcon.className = 'material-symbols-outlined text-base';
    delIcon.setAttribute('aria-hidden', 'true');
    delIcon.textContent = 'delete';
    delBtn.append(delIcon);
    delBtn.addEventListener('click', () => removeProfile(profile.profile_id));

    actions.append(testBtn, editBtn, toggleBtn, delBtn);
    tdAction.append(actions);
    tr.append(tdLabel, tdEngine, tdHost, tdDb, tdUser, tdStatus, tdAction);
    tbody.append(tr);
  }
}

function invalidateDatabaseOverviews(profileId) {
  const prefix = `${profileId}::`;
  for (const key of state.dbOverviews.keys()) {
    if (key.startsWith(prefix)) state.dbOverviews.delete(key);
  }
}

async function testSavedConnection(profile, button) {
  button.disabled = true;
  setFormFeedback(`Menguji koneksi ke ${profile.host || '—'}:${profile.port || '—'} (${profile.database || '—'})...`);
  try {
    const res = await fetch(`/api/database/profiles/${encodeURIComponent(profile.profile_id)}/test`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Koneksi gagal.');
    const msg = `Berhasil terhubung ke ${data.database} (${profile.host}:${profile.port}) • Latency ${data.latency_ms ?? '—'} ms`;
    state.testResults.set(profile.profile_id, { ok: true, message: msg });
    setFormFeedback(msg, false, true);
    showPageFeedback(msg, 'success');
    invalidateDatabaseOverviews(profile.profile_id);
    await openDatabaseProfile(profile.profile_id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Koneksi gagal.';
    state.testResults.set(profile.profile_id, { ok: false, message: msg });
    setFormFeedback(msg, true, false);
    showPageFeedback(msg, 'error');
  } finally {
    button.disabled = false;
    renderConnectionsTable(state.profiles);
  }
}

async function toggleAllowlist(profileId, allowed) {
  try {
    const res = await fetch(`/api/database/profiles/${encodeURIComponent(profileId)}/allowlist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ allowed }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Gagal mengubah allowlist.');
    state.profiles = data.profiles || [];
    renderConnectionsTable(state.profiles);
    renderSidebarDatabaseTree(state.profiles);
    showPageFeedback(`Profil "${profileId}" ${allowed ? 'diaktifkan pada' : 'dinonaktifkan dari'} allowlist eksekusi.`, 'success');
  } catch (err) {
    showPageFeedback(err instanceof Error ? err.message : 'Gagal mengubah allowlist.', 'error');
  }
}

async function removeProfile(profileId) {
  try {
    const res = await fetch(`/api/database/profiles/${encodeURIComponent(profileId)}`, {
      method: 'DELETE',
      headers: { Accept: 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Gagal menghapus profil.');
    state.profiles = data.profiles || [];
    state.testResults.delete(profileId);
    if (state.editingProfileId === profileId) resetFormToNew();
    renderConnectionsTable(state.profiles);
    renderSidebarDatabaseTree(state.profiles);
    showPageFeedback(`Profil "${profileId}" dihapus dari OS keyring.`, 'success');
  } catch (err) {
    showPageFeedback(err instanceof Error ? err.message : 'Gagal menghapus profil.', 'error');
  }
}

function collectFormPayload() {
  const portValue = Number.parseInt(byId('cfg-port').value, 10);
  const timeoutValue = Number.parseInt(byId('cfg-timeout').value, 10);
  return {
    profile_id: byId('cfg-profile-id').value.trim() || undefined,
    label: byId('cfg-label').value.trim(),
    engine: byId('cfg-engine').value,
    database: byId('cfg-database').value.trim(),
    host: byId('cfg-host').value.trim(),
    port: Number.isFinite(portValue) ? portValue : 1433,
    timeout_sec: Number.isFinite(timeoutValue) ? timeoutValue : 30,
    username: byId('cfg-username').value.trim(),
    password: byId('cfg-password').value,
    sslmode: byId('cfg-sslmode').value || null,
    sslrootcert: byId('cfg-sslrootcert').value.trim() || null,
    allowlisted: byId('cfg-allowlisted').checked,
  };
}

// Shared Explorer Helpers (1 Active Panel at a Time)
function renderResultTableElement(tableData, includeRowNumbers = false, startIndex = 0) {
  const cols = tableData?.columns || [];
  const rows = tableData?.rows || [];
  if (!cols.length && !rows.length) {
    const empty = document.createElement('div');
    empty.className = 'px-3 py-2 bg-light-surface-container-lowest font-mono text-mono-sm text-light-on-surface-variant';
    empty.textContent = '(0 rows returned)';
    return empty;
  }
  const table = document.createElement('table');
  table.className = 'w-full text-left border-collapse font-mono text-mono-sm';
  const thead = document.createElement('thead');
  thead.className = 'bg-light-surface-container-low border-b border-light-outline-variant text-light-on-surface-variant';
  const headTr = document.createElement('tr');
  if (includeRowNumbers) {
    const numberHeader = document.createElement('th');
    numberHeader.className = 'px-3 py-2 whitespace-nowrap';
    numberHeader.textContent = 'No';
    headTr.append(numberHeader);
  }
  for (const col of cols) {
    const th = document.createElement('th');
    th.className = 'px-3 py-2 whitespace-nowrap';
    th.textContent = col;
    headTr.append(th);
  }
  thead.append(headTr);

  const tbody = document.createElement('tbody');
  tbody.className = 'divide-y divide-light-outline-variant';
  appendResultTableRows(tbody, cols, rows, includeRowNumbers, startIndex);
  table.append(thead, tbody);
  return table;
}

function appendResultTableRows(tbody, columns, rows, includeRowNumbers = false, startIndex = 0) {
  for (const [index, row] of rows.entries()) {
    const tr = document.createElement('tr');
    tr.className = 'bg-light-surface-container-lowest text-light-on-surface';
    if (includeRowNumbers) {
      const numberCell = document.createElement('td');
      numberCell.className = 'px-3 py-2 whitespace-nowrap tabular-nums';
      numberCell.textContent = String(startIndex + index + 1);
      tr.append(numberCell);
    }
    for (const col of columns) {
      const td = document.createElement('td');
      td.className = 'px-3 py-2 whitespace-nowrap';
      const val = row[col];
      td.textContent = val === null || val === undefined ? 'NULL' : String(val);
      if (typeof val === 'number') td.classList.add('tabular-nums');
      tr.append(td);
    }
    tbody.append(tr);
  }
}

function renderSidebarDatabaseTree(profiles) {
  const tree = byId('sidebar-db-tree');
  const statusEl = byId('sidebar-db-status');
  if (!tree || !statusEl) return;

  statusEl.textContent = profiles.length ? 'Siap' : 'Kosong';
  statusEl.className = profiles.length ? 'font-mono text-mono-sm text-light-secondary' : 'font-mono text-mono-sm text-light-on-surface-variant';
  tree.replaceChildren();
  state.connectionTreeNodes.clear();
  state.databaseTreeNodes.clear();

  if (!profiles.length) {
    const msg = document.createElement('p');
    msg.className = 'px-2 text-xs text-light-on-surface-variant';
    msg.textContent = 'Belum ada koneksi DB.';
    tree.append(msg);
    return;
  }

  const firstProfileWithHost = profiles.find((profile) => profile.host);
  if (firstProfileWithHost) {
    const hostBox = document.createElement('div');
    hostBox.className = 'px-2 py-1.5 rounded bg-light-surface-container-low border border-light-outline-variant flex items-center gap-gutter-xs';
    const hIcon = document.createElement('span');
    hIcon.className = 'material-symbols-outlined text-sm text-light-secondary';
    hIcon.setAttribute('aria-hidden', 'true');
    hIcon.textContent = 'dns';
    const hText = document.createElement('span');
    hText.id = 'sidebar-db-selected-host';
    hText.className = 'font-mono text-mono-sm text-light-on-surface truncate';
    hText.textContent = firstProfileWithHost.host;
    hostBox.append(hIcon, hText);
    tree.append(hostBox);
  }

  for (const profile of profiles) {
    const connectionWrap = document.createElement('div');
    connectionWrap.className = 'flex flex-col gap-1';

    const connectionBtn = document.createElement('button');
    connectionBtn.type = 'button';
    connectionBtn.className = 'flex items-center justify-between w-full px-2 py-1.5 rounded hover:bg-light-surface-container text-left cursor-pointer transition-colors duration-state-change';
    connectionBtn.setAttribute('aria-expanded', 'false');

    const inner = document.createElement('span');
    inner.className = 'flex items-center gap-1.5 min-w-0';
    const chev = document.createElement('span');
    chev.className = 'material-symbols-outlined text-base text-light-on-surface-variant db-chevron';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = 'chevron_right';
    const connectionIcon = document.createElement('span');
    connectionIcon.className = 'material-symbols-outlined text-base text-light-primary';
    connectionIcon.setAttribute('aria-hidden', 'true');
    connectionIcon.textContent = 'dns';
    const connectionName = document.createElement('span');
    connectionName.className = 'font-mono text-mono-sm font-semibold text-light-on-surface truncate';
    connectionName.textContent = profile.label || profile.database;
    inner.append(chev, connectionIcon, connectionName);
    connectionBtn.append(inner);

    const childrenWrap = document.createElement('div');
    childrenWrap.className = 'hidden pl-4 flex flex-col gap-1';

    connectionBtn.addEventListener('click', async () => {
      const selectedHost = byId('sidebar-db-selected-host');
      if (selectedHost) selectedHost.textContent = profile.host || profile.label || profile.database || '—';
      const isHidden = childrenWrap.classList.contains('hidden');
      if (!isHidden) {
        childrenWrap.classList.add('hidden');
        connectionBtn.setAttribute('aria-expanded', 'false');
        chev.textContent = 'chevron_right';
        return;
      }
      childrenWrap.classList.remove('hidden');
      connectionBtn.setAttribute('aria-expanded', 'true');
      chev.textContent = 'expand_more';
      await openDatabaseCatalogPanel(profile, childrenWrap);
    });

    connectionWrap.append(connectionBtn, childrenWrap);
    tree.append(connectionWrap);
    state.connectionTreeNodes.set(profile.profile_id, { button: connectionBtn, childrenWrap });
  }
}

async function openDatabaseProfile(profileId) {
  const treeNode = state.connectionTreeNodes.get(profileId);
  const profile = state.profiles.find((item) => item.profile_id === profileId);
  if (!treeNode || !profile) return;

  const selectedHost = byId('sidebar-db-selected-host');
  if (selectedHost) selectedHost.textContent = profile.host || profile.label || profile.database || '—';
  if (treeNode.childrenWrap.classList.contains('hidden')) {
    treeNode.childrenWrap.classList.remove('hidden');
    treeNode.button.setAttribute('aria-expanded', 'true');
    const chevron = treeNode.button.querySelector('.db-chevron');
    if (chevron) chevron.textContent = 'expand_more';
  }
  await openDatabaseCatalogPanel(profile, treeNode.childrenWrap);
}

async function loadDatabaseOverview(profile, databaseName) {
  showWorkspaceView('panel-db-detail', 'Database Explorer (DBeaver View)');
  byId('exp-db-title').textContent = databaseName || profile.label;
  byId('exp-db-subtitle').textContent = `${profile.host || '—'}:${profile.port || '—'} • ${profile.engine_label || 'Database'} • Memuat metadata...`;
  byId('exp-db-status').textContent = 'Menghubungkan...';
  byId('exp-db-databases').replaceChildren();

  const cacheKey = `${profile.profile_id}::${databaseName}`;
  let overview = state.dbOverviews.get(cacheKey);
  if (!overview) {
    const res = await fetch(
      `/api/database/profiles/${encodeURIComponent(profile.profile_id)}/explore?database=${encodeURIComponent(databaseName)}`,
      { headers: { Accept: 'application/json' }, cache: 'no-store' },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Gagal membaca metadata DB.');
    overview = data;
    state.dbOverviews.set(cacheKey, overview);
  }

  byId('exp-db-title').textContent = overview.database;
  byId('exp-db-status').textContent = overview.status;
  byId('exp-db-subtitle').textContent = `${overview.host}:${overview.port} • ${overview.engine_label} • Recovery Model: ${overview.recovery_model}`;
  byId('exp-db-collation').textContent = `Collation: ${overview.collation}`;
  byId('exp-db-size').textContent = `Size: ${overview.size_label}`;
  byId('exp-db-databases-count').textContent = String(overview.databases.length);
  byId('exp-db-tables-count').textContent = String(overview.tables.length);
  byId('exp-db-sp-count').textContent = String(overview.procedures.length);
  byId('exp-db-idx-count').textContent = String(overview.indexes.length);

  renderDatabaseCatalogButtons(profile, overview);
  return overview;
}

function renderDatabaseCatalogButtons(profile, overview) {
  const databaseCatalog = byId('exp-db-databases');
  if (databaseCatalog) {
    databaseCatalog.replaceChildren();
    for (const database of overview.databases) {
      const databaseBtn = document.createElement('button');
      databaseBtn.type = 'button';
      databaseBtn.className = database.is_current
        ? 'px-3 py-1.5 rounded border border-light-primary bg-light-primary-container text-light-on-primary-container font-mono text-mono-sm cursor-pointer'
        : 'px-3 py-1.5 rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface hover:bg-light-surface-container font-mono text-mono-sm cursor-pointer';
      databaseBtn.textContent = database.name;
      databaseBtn.setAttribute('aria-current', database.is_current ? 'true' : 'false');
      databaseBtn.addEventListener('click', () => openDatabaseTreeNode(profile.profile_id, database.name));
      databaseCatalog.append(databaseBtn);
    }
    if (!overview.databases.length) {
      const empty = document.createElement('span');
      empty.className = 'font-mono text-mono-sm text-light-on-surface-variant';
      empty.textContent = 'Tidak ada database yang dapat diakses.';
      databaseCatalog.append(empty);
    }
  }
}

async function openDatabaseCatalogPanel(profile, connectionWrap) {
  try {
    const overview = await loadDatabaseOverview(profile, profile.database);
    renderDatabaseCatalogTree(profile, overview, connectionWrap);
  } catch (err) {
    showDatabaseExplorerError(err, connectionWrap);
  }
}

function renderDatabaseCatalogTree(profile, overview, connectionWrap) {
  connectionWrap.replaceChildren();
  const databaseNodes = new Map();
  for (const database of overview.databases) {
    const databaseWrap = document.createElement('div');
    databaseWrap.className = 'flex flex-col gap-1';

    const databaseBtn = document.createElement('button');
    databaseBtn.type = 'button';
    databaseBtn.className = 'flex items-center gap-1.5 w-full px-1.5 py-1 rounded hover:bg-light-surface-container text-left cursor-pointer';
    databaseBtn.setAttribute('aria-expanded', 'false');

    const chev = document.createElement('span');
    chev.className = 'material-symbols-outlined text-sm text-light-on-surface-variant';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = 'chevron_right';
    const icon = document.createElement('span');
    icon.className = 'material-symbols-outlined text-sm text-light-primary';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = 'database';
    const name = document.createElement('span');
    name.className = 'font-mono text-mono-sm text-light-on-surface truncate';
    name.textContent = database.name;
    databaseBtn.append(chev, icon, name);

    const childrenWrap = document.createElement('div');
    childrenWrap.className = 'hidden pl-4 flex flex-col gap-1';
    databaseBtn.addEventListener('click', async () => {
      const isHidden = childrenWrap.classList.contains('hidden');
      if (!isHidden) {
        childrenWrap.classList.add('hidden');
        databaseBtn.setAttribute('aria-expanded', 'false');
        chev.textContent = 'chevron_right';
        return;
      }
      childrenWrap.classList.remove('hidden');
      databaseBtn.setAttribute('aria-expanded', 'true');
      chev.textContent = 'expand_more';
      await openDatabaseDetailPanel(profile, database.name, childrenWrap);
    });

    databaseWrap.append(databaseBtn, childrenWrap);
    connectionWrap.append(databaseWrap);
    databaseNodes.set(database.name, { button: databaseBtn, childrenWrap });
  }
  state.databaseTreeNodes.set(profile.profile_id, databaseNodes);
}

async function openDatabaseTreeNode(profileId, databaseName) {
  const profile = state.profiles.find((item) => item.profile_id === profileId);
  const databaseNode = state.databaseTreeNodes.get(profileId)?.get(databaseName);
  if (!profile || !databaseNode) return;
  if (databaseNode.childrenWrap.classList.contains('hidden')) {
    databaseNode.childrenWrap.classList.remove('hidden');
    databaseNode.button.setAttribute('aria-expanded', 'true');
    const chevron = databaseNode.button.querySelector('.material-symbols-outlined');
    if (chevron) chevron.textContent = 'expand_more';
  }
  await openDatabaseDetailPanel(profile, databaseName, databaseNode.childrenWrap);
}

async function openDatabaseDetailPanel(profile, databaseName, databaseWrap) {
  databaseWrap.replaceChildren();
  const loading = document.createElement('span');
  loading.className = 'px-2 py-1 font-mono text-mono-sm text-light-on-surface-variant';
  loading.textContent = 'Memuat schema...';
  databaseWrap.append(loading);
  try {
    const overview = await loadDatabaseOverview(profile, databaseName);
    renderDatabaseTreeFolders({ ...profile, database: overview.database }, overview, databaseWrap);
  } catch (err) {
    showDatabaseExplorerError(err, databaseWrap);
  }
}

function showDatabaseExplorerError(err, container) {
  const message = err instanceof Error ? err.message : 'Database tidak dapat dijangkau.';
  byId('exp-db-status').textContent = 'Offline';
  byId('exp-db-subtitle').textContent = message;
  const errorEl = document.createElement('span');
  errorEl.className = 'px-2 py-1 font-mono text-mono-sm text-light-error';
  errorEl.textContent = message;
  container.replaceChildren(errorEl);
}

function renderDatabaseTreeFolders(profile, overview, container) {
  container.replaceChildren();
  const schemas = new Map(overview.schemas.map((schema) => [schema.name, {
    tables: [],
    external_tables: [],
    views: [],
    procedures: [],
    functions: [],
    indexes: [],
    sequences: [],
    synonyms: [],
    triggers: [],
    data_types: [],
  }]));
  const schemaObjects = [
    ...overview.tables,
    ...overview.external_tables,
    ...overview.views,
    ...overview.procedures,
    ...overview.functions,
    ...overview.indexes,
    ...overview.sequences,
    ...overview.synonyms,
    ...overview.triggers,
    ...overview.data_types,
  ];
  for (const item of schemaObjects) {
    if (!schemas.has(item.schema)) {
      schemas.set(item.schema, {
        tables: [],
        external_tables: [],
        views: [],
        procedures: [],
        functions: [],
        indexes: [],
        sequences: [],
        synonyms: [],
        triggers: [],
        data_types: [],
      });
    }
  }
  for (const item of overview.tables) schemas.get(item.schema).tables.push(item);
  for (const item of overview.external_tables) schemas.get(item.schema).external_tables.push(item);
  for (const item of overview.views) schemas.get(item.schema).views.push(item);
  for (const item of overview.procedures) schemas.get(item.schema).procedures.push(item);
  for (const item of overview.functions) schemas.get(item.schema).functions.push(item);
  for (const item of overview.indexes) schemas.get(item.schema).indexes.push(item);
  for (const item of overview.sequences) schemas.get(item.schema).sequences.push(item);
  for (const item of overview.synonyms) schemas.get(item.schema).synonyms.push(item);
  for (const item of overview.triggers) schemas.get(item.schema).triggers.push(item);
  for (const item of overview.data_types) schemas.get(item.schema).data_types.push(item);

  const makeFolder = (label, icon, items, onItemClick) => {
    const wrap = document.createElement('div');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'flex items-center gap-1.5 w-full px-1.5 py-1 rounded hover:bg-light-surface-container text-left cursor-pointer';
    btn.setAttribute('aria-expanded', 'false');

    const chev = document.createElement('span');
    chev.className = 'material-symbols-outlined text-sm text-light-on-surface-variant';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = 'chevron_right';
    const iconEl = document.createElement('span');
    iconEl.className = 'material-symbols-outlined text-sm text-light-secondary';
    iconEl.setAttribute('aria-hidden', 'true');
    iconEl.textContent = icon;
    const title = document.createElement('span');
    title.className = 'font-label text-label-sm text-light-on-surface truncate';
    title.textContent = `${label} (${items.length})`;
    btn.append(chev, iconEl, title);

    const list = document.createElement('ul');
    list.className = 'hidden pl-5 py-0.5 flex flex-col gap-0.5 font-mono text-mono-sm';
    btn.addEventListener('click', () => {
      const hidden = list.classList.toggle('hidden');
      btn.setAttribute('aria-expanded', hidden ? 'false' : 'true');
      chev.textContent = hidden ? 'chevron_right' : 'expand_more';
    });
    for (const item of items) {
      const li = document.createElement('li');
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = 'obj-nav-btn w-full text-left px-2 py-1 rounded text-light-on-surface-variant hover:text-light-primary truncate cursor-pointer';
      itemBtn.title = item.full_name || item.name;
      itemBtn.textContent = item.full_name || item.name;
      itemBtn.addEventListener('click', () => onItemClick(item));
      li.append(itemBtn);
      list.append(li);
    }
    if (!items.length) {
      const empty = document.createElement('li');
      empty.className = 'px-2 py-1 text-light-on-surface-variant';
      empty.textContent = `Tidak ada ${label.toLowerCase()} yang dapat diakses.`;
      list.append(empty);
    }
    wrap.append(btn, list);
    return wrap;
  };

  const schemasWrap = document.createElement('div');
  schemasWrap.className = 'flex flex-col gap-1';
  const schemasButton = document.createElement('button');
  schemasButton.type = 'button';
  schemasButton.className = 'flex items-center gap-1.5 w-full px-1.5 py-1 rounded hover:bg-light-surface-container text-left cursor-pointer';
  schemasButton.setAttribute('aria-expanded', 'true');
  const schemasChev = document.createElement('span');
  schemasChev.className = 'material-symbols-outlined text-sm text-light-on-surface-variant';
  schemasChev.setAttribute('aria-hidden', 'true');
  schemasChev.textContent = 'expand_more';
  const schemasIcon = document.createElement('span');
  schemasIcon.className = 'material-symbols-outlined text-sm text-light-tertiary';
  schemasIcon.setAttribute('aria-hidden', 'true');
  schemasIcon.textContent = 'schema';
  const schemasLabel = document.createElement('span');
  schemasLabel.className = 'font-label text-label-sm text-light-on-surface';
  schemasLabel.textContent = `Schemas (${schemas.size})`;
  schemasButton.append(schemasChev, schemasIcon, schemasLabel);

  const schemasList = document.createElement('div');
  schemasList.className = 'pl-4 flex flex-col gap-1';
  schemasButton.addEventListener('click', () => {
    const hidden = schemasList.classList.toggle('hidden');
    schemasButton.setAttribute('aria-expanded', hidden ? 'false' : 'true');
    schemasChev.textContent = hidden ? 'chevron_right' : 'expand_more';
  });

  const schemaEntries = Array.from(schemas.entries()).sort(([a], [b]) => {
    if (a === 'dbo') return -1;
    if (b === 'dbo') return 1;
    return a.localeCompare(b);
  });
  const defaultSchema = schemaEntries.find(([name]) => name === 'dbo')?.[0]
    || schemaEntries.find(([, objects]) => Object.values(objects).some((items) => items.length > 0))?.[0];
  for (const [schemaName, objects] of schemaEntries) {
    const schemaWrap = document.createElement('div');
    schemaWrap.className = 'flex flex-col gap-1';
    const schemaButton = document.createElement('button');
    schemaButton.type = 'button';
    schemaButton.className = 'flex items-center gap-1.5 w-full px-1.5 py-1 rounded hover:bg-light-surface-container text-left cursor-pointer';
    const isDefaultSchema = schemaName === defaultSchema;
    schemaButton.setAttribute('aria-expanded', isDefaultSchema ? 'true' : 'false');
    const schemaChevron = document.createElement('span');
    schemaChevron.className = 'material-symbols-outlined text-sm text-light-on-surface-variant';
    schemaChevron.setAttribute('aria-hidden', 'true');
    schemaChevron.textContent = isDefaultSchema ? 'expand_more' : 'chevron_right';
    const schemaIcon = document.createElement('span');
    schemaIcon.className = 'material-symbols-outlined text-sm text-light-secondary';
    schemaIcon.setAttribute('aria-hidden', 'true');
    schemaIcon.textContent = 'database';
    const schemaLabel = document.createElement('span');
    schemaLabel.className = 'font-mono text-mono-sm text-light-on-surface';
    schemaLabel.textContent = schemaName;
    schemaButton.append(schemaChevron, schemaIcon, schemaLabel);

    const objectFolders = document.createElement('div');
    objectFolders.className = `${isDefaultSchema ? '' : 'hidden '}pl-4 flex flex-col gap-1`;
    schemaButton.addEventListener('click', () => {
      const hidden = objectFolders.classList.toggle('hidden');
      schemaButton.setAttribute('aria-expanded', hidden ? 'false' : 'true');
      schemaChevron.textContent = hidden ? 'chevron_right' : 'expand_more';
    });
    objectFolders.append(
      makeFolder('Tables', 'table_chart', objects.tables, (table) => openTablePanel(profile, table)),
      makeFolder('External Tables', 'cloud', objects.external_tables, (table) => openDatabaseObjectPanel(profile, table, 'external_table')),
      makeFolder('Views', 'visibility', objects.views, (view) => openDatabaseObjectPanel(profile, view, 'view')),
      makeFolder('Indexes', 'bolt', objects.indexes, (index) => openIndexPanel(profile, index)),
      makeFolder('Procedures', 'functions', objects.procedures, (procedure) => openSpPanel(profile, procedure)),
      makeFolder('Functions', 'function', objects.functions, (fn) => openDatabaseObjectPanel(profile, fn, 'function')),
      makeFolder('Sequences', 'format_list_numbered', objects.sequences, (sequence) => openDatabaseObjectPanel(profile, sequence, 'sequence')),
      makeFolder('Synonyms', 'link', objects.synonyms, (synonym) => openDatabaseObjectPanel(profile, synonym, 'synonym')),
      makeFolder('Triggers', 'bolt', objects.triggers, (trigger) => openDatabaseObjectPanel(profile, trigger, 'trigger')),
      makeFolder('Data Types', 'data_object', objects.data_types, (type) => openDatabaseObjectPanel(profile, type, 'data_type')),
    );
    schemaWrap.append(schemaButton, objectFolders);
    schemasList.append(schemaWrap);
  }

  if (!schemas.size) {
    const empty = document.createElement('p');
    empty.className = 'px-2 py-1 font-mono text-mono-sm text-light-on-surface-variant';
    empty.textContent = 'Tidak ada schema yang dapat diakses.';
    schemasList.append(empty);
  }
  schemasWrap.append(schemasButton, schemasList);
  container.append(
    schemasWrap,
    makeFolder('Database Triggers', 'bolt', overview.database_triggers, (trigger) => openDatabaseObjectPanel(profile, trigger, 'database_trigger')),
  );
}

function setTableFetchStatus(body, text, isError = false, onRetry = null) {
  let status = body.querySelector('#active-table-fetch-status');
  if (!status) {
    status = document.createElement('div');
    status.id = 'active-table-fetch-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.className = 'px-3 py-2 font-mono text-mono-sm';
    body.append(status);
  }
  status.replaceChildren();
  status.classList.toggle('text-light-error', isError);
  status.classList.toggle('text-light-on-surface-variant', !isError);
  status.append(document.createTextNode(text));
  if (onRetry) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'ml-2 underline';
    retry.textContent = 'Coba lagi';
    retry.addEventListener('click', onRetry, { once: true });
    status.append(retry);
  }
}

function setupTableInfiniteScroll(body) {
  body.style.maxHeight = '65vh';
  body.style.overflowY = 'auto';
  if (body.dataset.paginationListener) return;
  body.dataset.paginationListener = 'true';
  body.addEventListener('scroll', () => {
    const context = activeTableContext;
    if (!context || context.body !== body || context.loading || !context.hasMore) return;
    if (body.scrollHeight - body.scrollTop - body.clientHeight < 120) {
      loadMoreTableRows(context);
    }
  });
}

async function loadMoreTableRows(context, replace = false) {
  if (context.loading || (!replace && !context.hasMore) || activeTableContext !== context) return;
  context.loading = true;
  const body = context.body;
  if (replace) {
    const loading = document.createElement('p');
    loading.className = 'p-gutter-md font-mono text-mono-sm text-light-on-surface-variant';
    loading.textContent = 'Memuat data tabel...';
    body.replaceChildren(loading);
  } else {
    setTableFetchStatus(body, 'Memuat 200 baris berikutnya...');
  }

  try {
    const { profile, table, offset } = context;
    const res = await fetch(
      `/api/database/profiles/${encodeURIComponent(profile.profile_id)}/table?schema=${encodeURIComponent(table.schema)}&name=${encodeURIComponent(table.name)}&database=${encodeURIComponent(profile.database)}&offset=${offset}`,
      { headers: { Accept: 'application/json' }, cache: 'no-store' },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Gagal memuat tabel.');
    if (activeTableContext !== context) return;

    if (replace) {
      body.replaceChildren(renderResultTableElement(data, true));
    } else {
      const tbody = body.querySelector('table tbody');
      if (tbody) appendResultTableRows(tbody, data.columns || [], data.rows || [], true, context.offset);
      else body.replaceChildren(renderResultTableElement(data, true, context.offset));
    }
    context.offset += (data.rows || []).length;
    context.hasMore = data.has_more === true;
    setTableFetchStatus(
      body,
      context.hasMore ? 'Scroll ke bawah untuk memuat 200 baris berikutnya.' : 'Semua baris telah dimuat.',
    );
  } catch (err) {
    if (activeTableContext !== context) return;
    setTableFetchStatus(
      body,
      err instanceof Error ? err.message : 'Gagal memuat data tabel.',
      true,
      () => loadMoreTableRows(context),
    );
  } finally {
    context.loading = false;
  }
}

async function openTablePanel(profile, tbl) {
  showWorkspaceView('panel-table', 'Database Explorer (DBeaver View)');
  byId('active-table-title').textContent = tbl.full_name;
  byId('active-table-meta').textContent = `${profile.host} • ${profile.database}`;
  const body = byId('active-table-body');
  setupTableInfiniteScroll(body);
  const context = {
    profile,
    table: tbl,
    body,
    offset: 0,
    hasMore: true,
    loading: false,
  };
  activeTableContext = context;
  await loadMoreTableRows(context, true);
}

async function openSpPanel(profile, sp) {
  showWorkspaceView('panel-sp', 'Database Explorer (DBeaver View)');
  byId('active-sp-title').textContent = sp.full_name;
  const code = byId('active-sp-code');
  code.textContent = '-- Memuat definisi Store Procedure...';
  try {
    const res = await fetch(
      `/api/database/profiles/${encodeURIComponent(profile.profile_id)}/procedure?schema=${encodeURIComponent(sp.schema)}&name=${encodeURIComponent(sp.name)}&database=${encodeURIComponent(profile.database)}`,
      { headers: { Accept: 'application/json' }, cache: 'no-store' },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Gagal memuat definisi SP.');
    code.textContent = data.definition || '-- Definisi kosong';
  } catch (err) {
    code.textContent = `-- ${err instanceof Error ? err.message : 'Gagal memuat SP'}`;
  }
}

async function openDatabaseObjectPanel(profile, object, kind) {
  showWorkspaceView('panel-sp', 'Database Explorer (DBeaver View)');
  byId('active-sp-title').textContent = object.full_name || object.name;
  const code = byId('active-sp-code');
  code.textContent = `-- Memuat ${kind}...`;
  try {
    const params = new URLSearchParams({
      database: profile.database,
      schema: object.schema || '',
      name: object.name,
      kind,
    });
    const res = await fetch(
      `/api/database/profiles/${encodeURIComponent(profile.profile_id)}/object?${params.toString()}`,
      { headers: { Accept: 'application/json' }, cache: 'no-store' },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : `Gagal memuat ${kind}.`);
    const details = { ...(data.details || {}) };
    delete details.definition;
    const metadata = Object.keys(details).length ? JSON.stringify(details, null, 2) : '';
    code.textContent = [data.definition, metadata].filter(Boolean).join('\n\n');
  } catch (err) {
    code.textContent = `-- ${err instanceof Error ? err.message : `Gagal memuat ${kind}.`}`;
  }
}

async function openIndexPanel(profile, idx) {
  showWorkspaceView('panel-index', 'Database Explorer (DBeaver View)');
  byId('active-index-title').textContent = idx.name;
  byId('active-index-meta').textContent = `${profile.host} • ${profile.database} • ${idx.table_name}`;
  const tblWrap = byId('active-index-table');
  const ddlEl = byId('active-index-ddl');
  const loading = document.createElement('p');
  loading.className = 'p-3 font-mono text-mono-sm text-light-on-surface-variant';
  loading.textContent = 'Memuat detail Index...';
  tblWrap.replaceChildren(loading);
  ddlEl.textContent = '';
  try {
    const res = await fetch(
      `/api/database/profiles/${encodeURIComponent(profile.profile_id)}/index?name=${encodeURIComponent(idx.name)}&table=${encodeURIComponent(idx.table_name)}&database=${encodeURIComponent(profile.database)}`,
      { headers: { Accept: 'application/json' }, cache: 'no-store' },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Gagal memuat Index.');
    tblWrap.replaceChildren(
      renderResultTableElement({
        columns: ['Index Name', 'Type', 'Uniqueness', 'Key Columns'],
        rows: [
          {
            'Index Name': data.index_name,
            Type: data.type,
            Uniqueness: data.uniqueness,
            'Key Columns': data.key_columns,
          },
        ],
      }),
    );
    ddlEl.textContent = data.ddl || '';
  } catch (err) {
    const errEl = document.createElement('p');
    errEl.className = 'p-3 font-mono text-mono-sm text-light-error';
    errEl.textContent = err instanceof Error ? err.message : 'Gagal memuat Index.';
    tblWrap.replaceChildren(errEl);
  }
}

async function loadProfiles() {
  try {
    const res = await fetch('/api/database/profiles/manage', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Gagal memuat profil database.');
    state.profiles = data.profiles || [];
    renderConnectionsTable(state.profiles);
    renderSidebarDatabaseTree(state.profiles);
  } catch (err) {
    showPageFeedback(err instanceof Error ? err.message : 'Gagal memuat profil database.', 'error');
  }
}

function setupSidebarResizer() {
  const sideMenu = byId('side-menu');
  const handle = byId('sidebar-resize-handle');
  if (!sideMenu || !handle) return;

  const minimumWidth = 180;
  const defaultWidth = 224;
  let startX = null;
  let startWidth = defaultWidth;
  let activePointerId = null;

  const maxWidth = () => Math.min(640, Math.max(minimumWidth, window.innerWidth * 0.6));
  const setWidth = (width) => {
    const boundedWidth = Math.round(Math.max(minimumWidth, Math.min(maxWidth(), width)));
    sideMenu.style.width = `${boundedWidth}px`;
    handle.setAttribute('aria-valuemax', String(Math.round(maxWidth())));
    handle.setAttribute('aria-valuenow', String(boundedWidth));
  };
  const saveWidth = () => localStorage.setItem('database-sidebar-width', sideMenu.style.width.replace('px', ''));

  const storedWidth = Number.parseInt(localStorage.getItem('database-sidebar-width') || '', 10);
  setWidth(Number.isFinite(storedWidth) ? storedWidth : defaultWidth);

  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    startX = event.clientX;
    startWidth = sideMenu.getBoundingClientRect().width;
    activePointerId = event.pointerId;
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', (event) => {
    if (activePointerId !== event.pointerId || startX === null) return;
    setWidth(startWidth + event.clientX - startX);
  });
  const finishResize = (event) => {
    if (activePointerId !== event.pointerId) return;
    startX = null;
    activePointerId = null;
    saveWidth();
  };
  handle.addEventListener('pointerup', finishResize);
  handle.addEventListener('pointercancel', finishResize);
  handle.addEventListener('dblclick', () => {
    setWidth(defaultWidth);
    saveWidth();
  });
  handle.addEventListener('keydown', (event) => {
    const currentWidth = sideMenu.getBoundingClientRect().width;
    if (event.key === 'ArrowLeft') setWidth(currentWidth - 16);
    else if (event.key === 'ArrowRight') setWidth(currentWidth + 16);
    else if (event.key === 'Home') setWidth(minimumWidth);
    else if (event.key === 'End') setWidth(maxWidth());
    else return;
    event.preventDefault();
    saveWidth();
  });
  window.addEventListener('resize', () => setWidth(sideMenu.getBoundingClientRect().width));
}

// Return to the application module menu
byId('toggle-sidebar-btn')?.addEventListener('click', () => {
  window.location.assign('/static/home.html');
});

byId('btn-copy-sp')?.addEventListener('click', () => {
  const code = byId('active-sp-code')?.textContent || '';
  navigator.clipboard?.writeText(code);
});

byId('btn-add-connection')?.addEventListener('click', () => {
  showWorkspaceView('konfigurasi-db-main', 'Konfigurasi DB');
  resetFormToNew();
  byId('cfg-label')?.focus();
});

byId('nav-konfigurasi-db')?.addEventListener('click', () => {
  showWorkspaceView('konfigurasi-db-main', 'Konfigurasi DB');
});

byId('cfg-engine')?.addEventListener('change', syncEngineFields);
byId('cfg-port')?.addEventListener('input', () => {
  state.portTouched = true;
});

byId('toggle-cfg-password')?.addEventListener('click', () => {
  const pw = byId('cfg-password');
  const btn = byId('toggle-cfg-password');
  const icon = btn?.querySelector('.material-symbols-outlined');
  if (!pw || !btn || !icon) return;
  const show = pw.type === 'password';
  pw.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', show ? 'true' : 'false');
  icon.textContent = show ? 'visibility_off' : 'visibility';
});

byId('btn-test-form')?.addEventListener('click', async () => {
  const payload = collectFormPayload();
  const btn = byId('btn-test-form');
  btn.disabled = true;
  setFormFeedback(`Menguji koneksi ke ${payload.host || '—'}:${payload.port}...`);
  try {
    const res = await fetch('/api/database/profiles/test-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Koneksi gagal.');
    setFormFeedback(
      `Berhasil terhubung ke ${data.database} (${payload.host}:${payload.port}) • Latency ${data.latency_ms ?? '—'} ms. Simpan konfigurasi untuk menampilkan metadata di Database Explorer.`,
      false,
      true,
    );
  } catch (err) {
    setFormFeedback(err instanceof Error ? err.message : 'Koneksi gagal.', true, false);
  } finally {
    btn.disabled = false;
  }
});

byId('db-config-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const payload = collectFormPayload();
  const btn = byId('btn-save-form');
  btn.disabled = true;
  setFormFeedback('Menyimpan konfigurasi ke OS keyring...');
  try {
    const res = await fetch('/api/database/profiles/manage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Gagal menyimpan konfigurasi database.');
    state.profiles = data.profiles || [];
    invalidateDatabaseOverviews(data.profile_id);
    byId('cfg-password').value = '';
    if (!state.editingProfileId) {
      resetFormToNew();
    } else {
      byId('cfg-password').required = false;
    }
    renderConnectionsTable(state.profiles);
    renderSidebarDatabaseTree(state.profiles);
    setFormFeedback('Konfigurasi database berhasil disimpan ke OS keyring.', false, true);
    showPageFeedback(`Konfigurasi "${payload.label}" berhasil disimpan.`, 'success');
    await openDatabaseProfile(data.profile_id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Gagal menyimpan konfigurasi database.';
    setFormFeedback(msg, true, false);
    showPageFeedback(msg, 'error');
  } finally {
    btn.disabled = false;
  }
});

byId('logout-button')?.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST', headers: { Accept: 'application/json' } });
  window.location.replace('/login');
});

async function init() {
  try {
    const res = await fetch('/api/auth/session', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    const session = await res.json().catch(() => ({}));
    if (!res.ok || session.authenticated !== true) {
      window.location.replace('/login?next=/database');
      return;
    }
    const pnEl = byId('operator-pn-label');
    if (pnEl) pnEl.textContent = `PN ${session.username || 'lokal'}`;
    setupSidebarResizer();
    resetFormToNew();
    await loadProfiles();
    if (state.profiles.length === 1) {
      await openDatabaseProfile(state.profiles[0].profile_id);
    }
  } catch {
    window.location.replace('/login?next=/database');
  }
}

init();
