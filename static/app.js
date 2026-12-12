import { toPng } from '/vendor/html-to-image/index.js';

const byId = (id) => document.getElementById(id);

const GROUP_ORDER = [
  { key: 'group-backup', chipLabel: 'SOP Backup', icon: 'backup', iconColor: 'text-light-secondary', badgeSuffix: ' • Pra-Deployment' },
  { key: 'group-query', chipLabel: 'Deployment Query Database', icon: 'database', iconColor: 'text-light-primary', badgeSuffix: '' },
  { key: 'group-sp', chipLabel: 'Deployment Store Procedure', icon: 'functions', iconColor: 'text-light-primary', badgeSuffix: '' },
  { key: 'group-index', chipLabel: 'Deployment Index', icon: 'bolt', iconColor: 'text-light-primary', badgeSuffix: '' },
  { key: 'group-rb-sp', chipLabel: 'Rollback Query & SP', icon: 'undo', iconColor: 'text-light-tertiary', badgeSuffix: '' },
  { key: 'group-rb-index', chipLabel: 'Rollback Index', icon: 'history', iconColor: 'text-light-tertiary', badgeSuffix: '' },
];

const state = {
  username: '',
  snapshotId: '',
  sopTitle: '',
  targetIp: '—',
  scheduleLabel: '—',
  items: [],
  activeFilter: 'all',
  itemStatus: new Map(),      // id -> 'Menunggu' | 'RUNNING...' | 'PASS' | 'FAILED'
  itemRuns: new Map(),        // id -> SopItemRunResult
  editorQueryRuns: new Map(), // item id + script field -> standalone query result
  itemPngs: new Map(),        // id -> { dataUrl, bytes, filename, uploadedAttachmentId?, uploadError? }
  expandedSql: new Set(),     // id
  expandedCheck: new Set(),   // id
  expandedDetail: new Set(),  // id
  collapsedGroups: new Set(), // group_key
  isBatchRunning: false,
  isBulkUploading: false,
  bulkUploadProgress: '',
  dbProfiles: [],
  selectedDbProfileId: '',
  dbOverviews: new Map(),
};

function getSelectableDbProfiles() {
  return state.dbProfiles.filter((profile) => profile.allowlisted === true && profile.has_secret === true);
}

function getDefaultDbProfile(profiles = getSelectableDbProfiles()) {
  if (!profiles.length) return null;
  const cleanIp = String(state.targetIp || '').trim().toLowerCase();
  const cleanDb = String(
    state.items.find((item) => item.database && item.database !== 'DEFAULT')?.database || '',
  ).trim().toLowerCase();
  return profiles.find(
    (profile) =>
      cleanIp &&
      cleanDb &&
      String(profile.host || '').toLowerCase() === cleanIp &&
      String(profile.database || '').toLowerCase() === cleanDb,
  ) || profiles.find((profile) => cleanDb && String(profile.database || '').toLowerCase() === cleanDb)
    || profiles.find((profile) => cleanIp && String(profile.host || '').toLowerCase() === cleanIp)
    || profiles[0];
}

function getSelectedDbProfile() {
  return getSelectableDbProfiles().find((profile) => profile.profile_id === state.selectedDbProfileId) || null;
}

function getSelectedTargetIp(fallback = state.targetIp) {
  return getSelectedDbProfile()?.host || fallback || '—';
}

function editorQueryRunKey(item, field) {
  return `${item.id}:${field}`;
}

function hasRunningEditorQuery() {
  return Array.from(state.editorQueryRuns.values()).some((result) => result.status === 'RUNNING');
}
let activeTableContext = null;

function showFeedback(text, type = 'info') {
  const el = byId('sop-feedback');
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

function getLocal(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function setLocal(key, val) {
  try {
    localStorage.setItem(key, val);
  } catch {
    // ignore
  }
}

function showWorkspaceView(viewPanelId, label) {
  const allPanels = ['workspace-run-sop', 'panel-db-detail', 'panel-table', 'panel-sp', 'panel-index'];
  for (const id of allPanels) {
    const el = byId(id);
    if (el) el.classList.toggle('hidden', id !== viewPanelId);
  }
  const topLabel = byId('top-view-label');
  if (topLabel) topLabel.textContent = label;

  const navRun = byId('nav-run-sop');
  const navBadge = byId('nav-run-sop-badge');
  const isRunSop = viewPanelId === 'workspace-run-sop';
  if (navRun && navBadge) {
    if (isRunSop) {
      navRun.className = 'flex items-center justify-between px-3 py-2 rounded bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer transition-colors duration-state-change text-left';
      navBadge.classList.remove('hidden');
    } else {
      navRun.className = 'flex items-center justify-between px-3 py-2 rounded text-light-on-surface hover:bg-light-surface-container font-label text-label-md cursor-pointer transition-colors duration-state-change text-left';
      navBadge.classList.add('hidden');
    }
  }
}

function categoryBadgeClass(category) {
  const lower = String(category || '').toLowerCase();
  if (lower.includes('drop') || lower.includes('delete') || lower.includes('rollback')) {
    return 'bg-light-error-container text-light-on-error-container';
  }
  if (lower.includes('alter') || lower.includes('update') || lower.includes('merge')) {
    return 'bg-light-tertiary-container text-light-on-tertiary-container';
  }
  if (lower.includes('insert') || lower.includes('backup') || lower.includes('execute')) {
    return 'bg-light-secondary-container text-light-on-secondary-container';
  }
  if (lower.includes('create') || lower.includes('table')) {
    return 'bg-light-primary-container text-light-on-primary-container';
  }
  if (lower.includes('sp') || lower.includes('procedure')) {
    return 'bg-light-tertiary-container text-light-on-tertiary-container';
  }
  if (lower.includes('index')) {
    return 'bg-light-primary-container text-light-on-primary-container';
  }
  return 'bg-light-surface-variant text-light-on-surface-variant';
}

function contextBadgeClass(contextType) {
  switch (String(contextType || '').toLowerCase()) {
    case 'table':
      return 'bg-light-primary-container text-light-on-primary-container';
    case 'data':
      return 'bg-light-secondary-container text-light-on-secondary-container';
    case 'stored procedure':
      return 'bg-light-tertiary-container text-light-on-tertiary-container';
    case 'index':
      return 'bg-light-error-container text-light-on-error-container';
    case 'backup':
      return 'bg-light-surface-variant text-light-on-surface-variant';
    default:
      return categoryBadgeClass(contextType);
  }
}

function getSopContextType(item) {
  if (item.context_type) return item.context_type;
  const match = /\((table|data|stored\s*procedure|sp|index)\)/i.exec(String(item.heading || ''));
  if (!match) return null;
  const hint = match[1].toLowerCase().replace(/\s+/g, ' ');
  if (hint === 'table') return 'Table';
  if (hint === 'data') return 'Data';
  if (hint === 'stored procedure' || hint === 'sp') return 'Stored Procedure';
  return 'Index';
}

function getSopSourcePhase(item) {
  if (item.source_phase === 'pra_deployment' || item.source_phase === 'rollback') return item.source_phase;
  const heading = String(item.heading || '').toLowerCase();
  if (/\brollback\b/.test(heading)) return 'rollback';
  if (/\bpra[_\s-]+deployment\b/.test(heading)) return 'pra_deployment';
  return item.group_stage === 'rollback' || item.group_key.startsWith('group-rb-')
    ? 'rollback'
    : 'pra_deployment';
}

function renderStatusPill(status) {
  const span = document.createElement('span');
  span.className = 'inline-flex items-center gap-gutter-xs px-2.5 py-0.5 rounded font-label text-label-md whitespace-nowrap';
  const icon = document.createElement('span');
  icon.className = 'material-symbols-outlined text-sm';
  icon.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span');
  label.textContent = status;

  if (status === 'PASS') {
    span.classList.add('bg-light-secondary-container', 'text-light-on-secondary-container');
    icon.textContent = 'check_circle';
  } else if (status === 'FAILED') {
    span.classList.add('bg-light-error-container', 'text-light-on-error-container');
    icon.textContent = 'error';
  } else if (status === 'RUNNING...') {
    span.classList.add('bg-light-primary-container', 'text-light-on-primary-container');
    icon.textContent = 'autorenew';
  } else {
    span.classList.add('bg-light-surface-variant', 'text-light-on-surface-variant');
    icon.textContent = 'schedule';
  }
  span.append(icon, label);
  return span;
}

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
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = Math.max(cols.length + (includeRowNumbers ? 1 : 0), 1);
    td.className = 'px-3 py-2 bg-light-surface-container-lowest text-light-on-surface-variant';
    td.textContent = '(0 rows)';
    tr.append(td);
    tbody.append(tr);
  } else {
    appendResultTableRows(tbody, cols, rows, includeRowNumbers, startIndex);
  }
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

function formatVerificationError(error) {
  const message = String(error || '');
  if (/\bInvalid object name\b/i.test(message) || /\brelation\s+.+\s+does not exist\b/i.test(message)) {
    return 'Objek / Table / SP Belum Ada';
  }
  return message;
}

function formatExecutionLogs(logs) {
  return logs
    .map((rawLine) => String(rawLine || ''))
    .filter((line) => !/\bBatch\s+\d+\/\d+:\s*(?:mulai dieksekusi\.|selesai\b)/i.test(line))
    .join('\n');
}

function buildCaptureCardElement(item, runResult) {
  const card = document.createElement('div');
  card.id = `active-capture-card-${item.id}`;
  card.className = 'rounded-md border-2 border-dashed border-light-primary bg-light-surface-container-lowest overflow-hidden';

  // Header metadata
  const headerGrid = document.createElement('div');
  headerGrid.className = 'px-gutter-lg py-gutter-md bg-light-surface-container-low border-b border-light-outline-variant grid grid-cols-1 md:grid-cols-2 gap-gutter-sm';

  const makeMetaCol = (pairs) => {
    const col = document.createElement('div');
    col.className = 'flex flex-col gap-gutter-xs';
    for (const [k, v, tabular] of pairs) {
      const row = document.createElement('div');
      row.className = 'flex items-center gap-gutter-sm';
      const label = document.createElement('span');
      label.className = 'font-label text-label-md text-light-on-surface-variant w-28 shrink-0';
      label.textContent = k;
      const val = document.createElement('span');
      val.className = `font-mono text-mono-sm text-light-on-surface ${tabular ? 'tabular-nums' : ''}`;
      val.textContent = `: ${v}`;
      row.append(label, val);
      col.append(row);
    }
    return col;
  };

  headerGrid.append(
    makeMetaCol([
      ['Target Server', runResult.target_server || item.ip_address, true],
      ['Executed By', runResult.executed_by || `PN ${state.username || '—'}`, false],
    ]),
    makeMetaCol([
      ['Database', runResult.database || item.database, false],
      ['Timestamp', runResult.timestamp_wib || 'Menunggu...', true],
    ]),
  );

  // Section 1: Verification Before
  const sec1 = document.createElement('div');
  sec1.className = 'px-gutter-lg py-gutter-md border-b border-light-outline-variant flex flex-col gap-gutter-sm';
  const h1 = document.createElement('h3');
  h1.className = 'font-label text-label-md text-light-on-surface uppercase tracking-wider';
  h1.textContent = '1. Verification Before (Script Check)';
  const pre1 = document.createElement('pre');
  pre1.className = 'p-gutter-md rounded border border-light-outline-variant bg-light-surface-container-low font-mono text-mono-sm text-light-on-surface overflow-x-auto';
  pre1.textContent = runResult.before?.sql || item.script_check;
  const tblWrap1 = document.createElement('div');
  tblWrap1.className = 'overflow-x-auto rounded border border-light-outline-variant';
  if (runResult.before?.error) {
    const errDiv = document.createElement('div');
    errDiv.className = 'px-3 py-2 bg-light-error-container text-light-on-error-container font-mono text-mono-sm';
    errDiv.textContent = formatVerificationError(runResult.before.error);
    tblWrap1.append(errDiv);
  } else {
    tblWrap1.append(renderResultTableElement(runResult.before?.table));
  }
  sec1.append(h1, pre1, tblWrap1);

  // Section 2: Execution Log
  const sec2 = document.createElement('div');
  sec2.className = 'px-gutter-lg py-gutter-md border-b border-light-outline-variant flex flex-col gap-gutter-sm';
  const h2 = document.createElement('h3');
  h2.className = 'font-label text-label-md text-light-on-surface uppercase tracking-wider';
  h2.textContent = '2. Execution Log (Script Execute)';
  const pre2Sql = document.createElement('pre');
  pre2Sql.className = 'p-gutter-md rounded border border-light-outline-variant bg-light-surface-container-low font-mono text-mono-sm text-light-on-surface overflow-x-auto';
  pre2Sql.textContent = runResult.execute?.sql || item.script_execute;
  const executeLogPanel = document.createElement('div');
  executeLogPanel.id = `execute-log-panel-${item.id}`;
  executeLogPanel.className = 'p-gutter-md rounded border border-light-outline-variant bg-light-surface-container-low flex flex-col gap-gutter-sm';
  const executeLogText = document.createElement('pre');
  executeLogText.id = `execute-log-${item.id}`;
  executeLogText.className = 'p-gutter-md rounded border border-light-outline-variant bg-light-surface-container-lowest font-mono text-mono-sm text-light-on-surface overflow-x-auto';
  executeLogText.textContent = formatExecutionLogs(runResult.execute?.logs || []);
  executeLogPanel.append(executeLogText);
  sec2.append(h2, pre2Sql, executeLogPanel);

  // Section 3: Verification After
  const sec3 = document.createElement('div');
  sec3.className = 'px-gutter-lg py-gutter-md border-b border-light-outline-variant flex flex-col gap-gutter-sm';
  const h3 = document.createElement('h3');
  h3.className = 'font-label text-label-md text-light-on-surface uppercase tracking-wider';
  h3.textContent = '3. Verification After (Script Check)';
  const pre3 = document.createElement('pre');
  pre3.className = 'p-gutter-md rounded border border-light-outline-variant bg-light-surface-container-low font-mono text-mono-sm text-light-on-surface overflow-x-auto';
  pre3.textContent = runResult.after?.sql || item.script_check;
  const tblWrap3 = document.createElement('div');
  tblWrap3.className = 'overflow-x-auto rounded border border-light-outline-variant';
  if (runResult.after?.error) {
    const errDiv = document.createElement('div');
    errDiv.className = 'px-3 py-2 bg-light-error-container text-light-on-error-container font-mono text-mono-sm';
    errDiv.textContent = formatVerificationError(runResult.after.error);
    tblWrap3.append(errDiv);
  } else {
    tblWrap3.append(renderResultTableElement(runResult.after?.table));
  }
  sec3.append(h3, pre3, tblWrap3);

  // Footer Stamp
  const isPass = runResult.status === 'PASS';
  const footer = document.createElement('div');
  footer.className = `px-gutter-lg py-3 flex flex-wrap items-center justify-between gap-gutter-sm ${isPass ? 'bg-light-secondary-container/40' : 'bg-light-error-container/40'}`;
  const left = document.createElement('div');
  left.className = 'inline-flex items-center gap-gutter-sm';
  const badge = document.createElement('span');
  badge.className = `inline-flex items-center px-2 py-0.5 rounded font-mono text-mono-sm font-label ${isPass ? 'bg-light-secondary text-light-on-secondary' : 'bg-light-error text-light-on-error'}`;
  badge.textContent = runResult.status || 'RUNNING';
  const stampText = document.createElement('span');
  stampText.className = 'font-mono text-mono-sm text-light-on-surface';
  stampText.textContent = `SOP EVIDENCE • ${item.object_name} (${item.category})`;
  left.append(badge, stampText);

  const right = document.createElement('span');
  right.className = 'font-mono text-mono-sm text-light-on-surface-variant tabular-nums';
  right.textContent = runResult.timestamp_wib || '';

  footer.append(left, right);
  card.append(headerGrid, sec1, sec2, sec3, footer);
  return card;
}

function updateSummaryAndFilters() {
  const strip = byId('sop-meta-strip');
  const emptyState = byId('sop-empty-state');
  const filterBar = byId('sop-filter-bar');
  const runSummaryCards = byId('sop-run-summary-cards');

  const hasItems = state.items.length > 0 || Boolean(state.snapshotId);
  const selectableProfiles = getSelectableDbProfiles();
  if (!selectableProfiles.some((profile) => profile.profile_id === state.selectedDbProfileId)) {
    state.selectedDbProfileId = getDefaultDbProfile(selectableProfiles)?.profile_id || '';
  }
  const connectionSelect = byId('db-connection-select');
  if (connectionSelect) {
    connectionSelect.replaceChildren();
    if (!selectableProfiles.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = 'Tidak ada koneksi yang diizinkan';
      connectionSelect.append(option);
    } else {
      for (const profile of selectableProfiles) {
        const option = document.createElement('option');
        option.value = profile.profile_id;
        option.textContent = `${profile.label || profile.profile_id} (${profile.host || '—'}:${profile.port || '—'} • ${profile.database || '—'})`;
        connectionSelect.append(option);
      }
      connectionSelect.value = state.selectedDbProfileId;
    }
    const itemRunning = Array.from(state.itemStatus.values()).some((status) => status === 'RUNNING...');
    connectionSelect.disabled =
      !selectableProfiles.length || state.isBatchRunning || state.isBulkUploading || itemRunning || hasRunningEditorQuery();
  }
  strip.classList.toggle('hidden', !hasItems);
  emptyState.classList.toggle('hidden', hasItems);
  filterBar.classList.toggle('hidden', state.items.length === 0);
  if (state.items.length > 0) filterBar.classList.add('flex');

  byId('meta-sop-title').textContent = state.sopTitle || 'SOP Confluence';
  byId('meta-target-ip').textContent = `Target IP: ${getSelectedTargetIp()}`;
  byId('meta-schedule').textContent = `Jadwal: ${state.scheduleLabel || '—'}`;
  byId('meta-total-items').textContent = `Total: ${state.items.length} Item`;
  byId('btn-run-batch-all-label').textContent = `Run Batch Semua SOP (${state.items.length})`;
  if (runSummaryCards) {
    const summaryGroups = [
      { phase: 'pra_deployment', type: 'Stored Procedure', label: 'PRA DEPLOYMENT • SP' },
      { phase: 'pra_deployment', type: 'Table', label: 'PRA DEPLOYMENT • Table' },
      { phase: 'pra_deployment', type: 'Index', label: 'PRA DEPLOYMENT • Index' },
      { phase: 'rollback', type: 'Stored Procedure', label: 'Rollback • SP' },
      { phase: 'rollback', type: 'Table', label: 'Rollback • Table' },
      { phase: 'rollback', type: 'Index', label: 'Rollback • Index' },
    ];
    runSummaryCards.replaceChildren();
    for (const group of summaryGroups) {
      const items = state.items.filter(
        (item) =>
          getSopSourcePhase(item) === group.phase &&
          String(getSopContextType(item) || '').toLowerCase() === group.type.toLowerCase(),
      );
      const passed = items.filter((item) => state.itemStatus.get(item.id) === 'PASS').length;
      const failed = items.filter((item) => state.itemStatus.get(item.id) === 'FAILED').length;
      const running = items.filter((item) => state.itemStatus.get(item.id) === 'RUNNING...').length;
      const pending = items.length - passed - failed - running;

      const card = document.createElement('article');
      card.className = 'p-gutter-md rounded border border-light-outline-variant bg-light-surface-container-lowest flex flex-col gap-gutter-xs';
      const title = document.createElement('h3');
      title.className = 'font-label text-label-md text-light-on-surface';
      title.textContent = group.label;
      const counts = document.createElement('p');
      counts.className = 'font-mono text-mono-sm text-light-on-surface-variant tabular-nums';
      counts.textContent = `Total ${items.length} • Lulus ${passed} • Gagal ${failed}`;
      const progress = document.createElement('p');
      progress.className = 'font-mono text-mono-sm text-light-on-surface-variant tabular-nums';
      progress.textContent = `Berjalan ${running} • Belum run ${pending}`;
      card.append(title, counts, progress);
      runSummaryCards.append(card);
    }
  }
  const itemRunning = Array.from(state.itemStatus.values()).some((status) => status === 'RUNNING...');
  const checkRunning = hasRunningEditorQuery();
  byId('btn-run-batch-all').disabled =
    state.isBatchRunning || state.isBulkUploading || itemRunning || checkRunning || state.items.length === 0;
  byId('btn-clear-sop').disabled = state.isBatchRunning || state.isBulkUploading || itemRunning || checkRunning;

  const pendingCaptures = state.items.filter((item) => {
    const pngInfo = state.itemPngs.get(item.id);
    return pngInfo && !pngInfo.uploadedAttachmentId;
  }).length;
  const uploadLabel = byId('btn-upload-captures-label');
  const uploadButton = byId('btn-upload-captures');
  const evidenceUrlInput = byId('confluence-evidence-url');
  if (evidenceUrlInput) evidenceUrlInput.disabled = state.isBulkUploading;
  if (uploadLabel && uploadButton) {
    uploadLabel.textContent = state.isBulkUploading
      ? `Mengirim Capture (${state.bulkUploadProgress})`
      : `Kirim Semua Capture ke Confluence (${pendingCaptures})`;
    uploadButton.disabled =
      state.isBulkUploading ||
      state.isBatchRunning ||
      itemRunning ||
      pendingCaptures === 0 ||
      !byId('confluence-evidence-url')?.value.trim();
  }

  filterBar.replaceChildren();
  const nonEmptyGroupCount = GROUP_ORDER.filter((g) => state.items.some((i) => i.group_key === g.key)).length;

  const makeFilterChip = (filterKey, text) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.filter = filterKey;
    const isActive = state.activeFilter === filterKey;
    btn.className = isActive
      ? 'px-3 py-1.5 rounded bg-light-primary text-light-on-primary font-label text-label-md cursor-pointer transition-colors duration-state-change whitespace-nowrap'
      : 'px-3 py-1.5 rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface hover:bg-light-surface-container font-label text-label-md cursor-pointer transition-colors duration-state-change whitespace-nowrap';
    btn.textContent = text;
    btn.addEventListener('click', () => {
      state.activeFilter = filterKey;
      renderSopGroups();
    });
    return btn;
  };

  filterBar.append(makeFilterChip('all', `Semua Kelompok (${nonEmptyGroupCount})`));
  for (const g of GROUP_ORDER) {
    const count = state.items.filter((i) => i.group_key === g.key).length;
    if (count > 0) {
      filterBar.append(makeFilterChip(g.key, `${g.chipLabel} (${count})`));
    }
  }
}

function scriptOverridesStorageKey(snapshotId = state.snapshotId) {
  return snapshotId ? `soprunner.script-overrides.${snapshotId}` : '';
}

function saveScriptOverrides() {
  const key = scriptOverridesStorageKey();
  if (!key) return;
  const overrides = {};
  for (const item of state.items) {
    const execChanged = item._original_script_execute !== undefined && item.script_execute !== item._original_script_execute;
    const checkChanged = item._original_script_check !== undefined && item.script_check !== item._original_script_check;
    if (execChanged || checkChanged) {
      overrides[item.id] = {
        ...(execChanged ? { script_execute: item.script_execute } : {}),
        ...(checkChanged ? { script_check: item.script_check } : {}),
      };
    }
  }
  setLocal(key, Object.keys(overrides).length ? JSON.stringify(overrides) : '');
}

function applySavedScriptOverrides(items, snapshotId) {
  const key = scriptOverridesStorageKey(snapshotId);
  const raw = key ? getLocal(key) : '';
  let overrides = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') overrides = parsed;
    } catch {
      overrides = {};
    }
  }
  for (const item of items) {
    item._original_script_execute = item.script_execute || '';
    item._original_script_check = item.script_check || '';
    const saved = overrides[item.id];
    if (saved && typeof saved === 'object') {
      if (typeof saved.script_execute === 'string') item.script_execute = saved.script_execute;
      if (typeof saved.script_check === 'string') item.script_check = saved.script_check;
    }
  }
}

function isItemScriptEdited(item, field, originalField) {
  return item[originalField] !== undefined && item[field] !== item[originalField];
}

function buildScriptEditorRow({
  item,
  field,
  originalField,
  title,
  titleClass,
  buttonClass,
  copyLabel,
  dotId,
  disabled,
}) {
  const tr = document.createElement('tr');
  tr.className = 'bg-light-surface-container-low';
  const td = document.createElement('td');
  td.colSpan = 9;
  td.className = 'px-gutter-lg py-gutter-md';

  const wrap = document.createElement('div');
  wrap.className = 'flex flex-col gap-2';

  const bar = document.createElement('div');
  bar.className = 'flex flex-wrap items-center justify-between gap-2';

  const left = document.createElement('div');
  left.className = 'flex items-center gap-2';
  const titleSpan = document.createElement('span');
  titleSpan.className = `font-label text-label-md ${titleClass}`;
  titleSpan.textContent = title;
  const editedBadge = document.createElement('span');
  editedBadge.className = 'inline-flex items-center px-2 py-0.5 rounded bg-light-tertiary-container text-light-on-tertiary-container font-label text-label-sm';
  editedBadge.textContent = 'Diedit';
  editedBadge.classList.toggle('hidden', !isItemScriptEdited(item, field, originalField));
  left.append(titleSpan, editedBadge);

  const actions = document.createElement('div');
  actions.className = 'flex items-center gap-2';

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.disabled = disabled;
  resetBtn.className = 'inline-flex items-center gap-1 px-2 py-1 rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface-variant hover:bg-light-surface-container disabled:opacity-50 font-label text-label-sm cursor-pointer';
  resetBtn.textContent = 'Reset';
  resetBtn.classList.toggle('hidden', !isItemScriptEdited(item, field, originalField));

  const checkOutput = document.createElement('div');
  checkOutput.className = 'flex flex-col gap-2';

  const renderQueryOutput = () => {
    checkOutput.replaceChildren();
    if (!isScriptCheck && !isScriptExecute) return;
    const queryRun = state.editorQueryRuns.get(editorQueryRunKey(item, field));
    if (!queryRun || queryRun.query !== textarea.value.trim()) return;

    if (queryRun.status === 'RUNNING') {
      const progress = document.createElement('span');
      progress.className = 'font-mono text-mono-sm text-light-primary';
      progress.textContent = 'Menjalankan query...';
      checkOutput.append(progress);
      return;
    }
    if (queryRun.error) {
      const error = document.createElement('div');
      error.className = 'px-3 py-2 rounded border border-light-error bg-light-error-container text-light-on-error-container font-mono text-mono-sm';
      error.textContent = queryRun.error;
      checkOutput.append(error);
      return;
    }
    if (!queryRun.result) return;

    const summary = document.createElement('span');
    summary.className = 'font-mono text-mono-sm text-light-on-surface-variant';
    summary.textContent =
      `${queryRun.result.target_server} • ${queryRun.result.database} • ${queryRun.result.duration_ms} ms • ${queryRun.result.table.row_count} rows`;
    const logTitle = document.createElement('span');
    logTitle.className = 'font-label text-label-sm text-light-on-surface-variant';
    logTitle.textContent = 'Log eksekusi';
    const logText = document.createElement('pre');
    logText.className = 'p-gutter-md rounded border border-light-outline-variant bg-light-surface-container-lowest font-mono text-mono-sm text-light-on-surface overflow-x-auto';
    const executionLogs = Array.isArray(queryRun.result.logs) ? queryRun.result.logs : [];
    logText.textContent = executionLogs.join('\n');
    checkOutput.append(summary);
    if (executionLogs.length) checkOutput.append(logTitle, logText);
    checkOutput.append(renderResultTableElement(queryRun.result.table, true));
  };

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = `inline-flex items-center gap-1 px-2 py-1 rounded border border-light-outline-variant bg-light-surface-container-lowest ${buttonClass} font-label text-label-sm cursor-pointer`;
  copyBtn.textContent = copyLabel;
  copyBtn.addEventListener('click', () => navigator.clipboard?.writeText(item[field] || ''));

  actions.append(resetBtn, copyBtn);
  bar.append(left, actions);

  const textarea = document.createElement('textarea');
  const currentValue = item[field] || '';
  textarea.value = currentValue;
  textarea.rows = Math.min(20, Math.max(4, (currentValue.match(/\n/g)?.length || 0) + 2));
  textarea.spellcheck = false;
  textarea.disabled = disabled;
  textarea.setAttribute('aria-label', `${title} untuk ${item.object_name || item.id}`);
  textarea.className = 'w-full p-gutter-md rounded border border-light-outline-variant bg-light-surface-container-lowest font-mono text-mono-sm text-light-on-surface focus:border-light-primary focus:ring-1 focus:ring-light-primary focus:outline-none resize-y leading-relaxed disabled:opacity-60';

  const editorRow = document.createElement('div');
  editorRow.className = 'flex items-start gap-1';
  const isScriptCheck = field === 'script_check';
  const isScriptExecute = field === 'script_execute';
  let editorRunBtn = null;
  if (isScriptCheck || isScriptExecute) {
    editorRunBtn = document.createElement('button');
    editorRunBtn.type = 'button';
    const queryRun = state.editorQueryRuns.get(editorQueryRunKey(item, field));
    const itemRunning = state.itemStatus.get(item.id) === 'RUNNING...';
    const isRunning = queryRun?.status === 'RUNNING' || itemRunning;
    editorRunBtn.disabled =
      disabled || hasRunningEditorQuery() || itemRunning || !textarea.value.trim();
    editorRunBtn.title = isScriptCheck ? 'Jalankan Script Check' : 'Jalankan query Script Execute saja';
    editorRunBtn.setAttribute('aria-label', editorRunBtn.title);
    editorRunBtn.className = 'inline-flex items-center justify-center w-7 h-7 mt-1 shrink-0 rounded text-light-primary hover:bg-light-primary-container disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer';
    editorRunBtn.innerHTML = `<span class="material-symbols-outlined text-base" aria-hidden="true">${isRunning ? 'autorenew' : 'play_arrow'}</span>`;
    editorRunBtn.addEventListener('click', () => runEditorQuery(item, field, textarea.value));
    editorRow.append(editorRunBtn);
  }
  editorRow.append(textarea);

  const syncEditedIndicators = () => {
    const edited = isItemScriptEdited(item, field, originalField);
    editedBadge.classList.toggle('hidden', !edited);
    resetBtn.classList.toggle('hidden', !edited);
    const dot = byId(dotId);
    if (dot) dot.classList.toggle('hidden', !edited);
  };

  textarea.addEventListener('input', () => {
    item[field] = textarea.value;
    const queryRunKey = editorQueryRunKey(item, field);
    const queryRun = state.editorQueryRuns.get(queryRunKey);
    if (queryRun && queryRun.query !== textarea.value.trim()) state.editorQueryRuns.delete(queryRunKey);
    renderQueryOutput();
    if (editorRunBtn) {
      editorRunBtn.disabled =
        disabled ||
        hasRunningEditorQuery() ||
        state.itemStatus.get(item.id) === 'RUNNING...' ||
        !textarea.value.trim();
    }
    syncEditedIndicators();
    saveScriptOverrides();
  });

  resetBtn.addEventListener('click', () => {
    if (disabled || item[originalField] === undefined) return;
    item[field] = item[originalField];
    textarea.value = item[field];
    state.editorQueryRuns.delete(editorQueryRunKey(item, field));
    renderQueryOutput();
    if (editorRunBtn) {
      editorRunBtn.disabled =
        disabled ||
        hasRunningEditorQuery() ||
        state.itemStatus.get(item.id) === 'RUNNING...' ||
        !textarea.value.trim();
    }
    syncEditedIndicators();
    saveScriptOverrides();
  });

  renderQueryOutput();
  wrap.append(bar, editorRow, checkOutput);
  td.append(wrap);
  tr.append(td);
  return tr;
}

function renderSopGroups() {
  updateSummaryAndFilters();
  const container = byId('sop-groups-container');
  container.replaceChildren();

  const contextGroups = new Map();
  const ipGroupOrder = new Map();
  for (const item of state.items) {
    const phase = getSopSourcePhase(item);
    const ip = item.ip_address || state.targetIp || '—';
    const type = getSopContextType(item) || item.category || 'Lainnya';
    const ipKey = `${phase}:${ip}`;
    if (!ipGroupOrder.has(ipKey)) ipGroupOrder.set(ipKey, ipGroupOrder.size);
    const key = `${ipKey}:${type}`;
    if (!contextGroups.has(key)) {
      contextGroups.set(key, {
        phase,
        ip,
        type,
        ipOrder: ipGroupOrder.get(ipKey),
        typeOrder: contextGroups.size,
        items: [],
      });
    }
    contextGroups.get(key).items.push(item);
  }

  const orderedContextGroups = Array.from(contextGroups.values()).sort((left, right) => {
    const leftPhase = left.phase === 'pra_deployment' ? 0 : 1;
    const rightPhase = right.phase === 'pra_deployment' ? 0 : 1;
    return leftPhase - rightPhase || left.ipOrder - right.ipOrder || left.typeOrder - right.typeOrder;
  });
  let renderedPhase = '';
  let renderedIpKey = '';
  let ipBody = null;
  for (const contextGroup of orderedContextGroups) {
    const { phase, ip: contextIp, type: contextType, items: contextItems } = contextGroup;
    const groupItems = contextItems.filter(
      (item) => state.activeFilter === 'all' || item.group_key === state.activeFilter,
    );
    if (groupItems.length === 0) continue;

    if (phase !== renderedPhase) {
      const phaseHeader = document.createElement('header');
      phaseHeader.className = 'px-gutter-lg py-gutter-md bg-light-surface-container-low border-b border-light-outline-variant flex items-center justify-between gap-gutter-md';
      const phaseTitle = document.createElement('h2');
      phaseTitle.className = 'font-headline text-headline-md text-light-on-surface';
      phaseTitle.textContent = phase === 'rollback' ? 'ROLLBACK' : 'PRA DEPLOYMENT';
      phaseHeader.append(phaseTitle);
      container.append(phaseHeader);
      renderedPhase = phase;
      renderedIpKey = '';
      ipBody = null;
    }

    const ipKey = `${phase}:${contextIp}`;
    if (ipKey !== renderedIpKey) {
      const ipItems = state.items.filter((item) =>
        getSopSourcePhase(item) === phase &&
        (item.ip_address || state.targetIp || '—') === contextIp &&
        (state.activeFilter === 'all' || item.group_key === state.activeFilter),
      );
      const ipSection = document.createElement('section');
      ipSection.className = 'rounded-md border border-light-outline-variant bg-light-surface-container-lowest overflow-hidden';
      const ipHeader = document.createElement('header');
      ipHeader.className = 'px-gutter-lg py-gutter-md bg-light-surface-container-low border-b border-light-outline-variant flex items-center justify-between gap-gutter-md';
      const ipTitleWrap = document.createElement('div');
      ipTitleWrap.className = 'flex items-center gap-gutter-md';
      const ipIcon = document.createElement('span');
      ipIcon.className = 'material-symbols-outlined text-light-primary text-xl';
      ipIcon.setAttribute('aria-hidden', 'true');
      ipIcon.textContent = 'dns';
      const ipTitle = document.createElement('h2');
      ipTitle.className = 'font-headline text-headline-md text-light-on-surface';
      ipTitle.textContent = `Aplikasi BRISURF di IP ${contextIp}`;
      const ipCount = document.createElement('span');
      ipCount.className = 'inline-flex items-center px-2.5 py-0.5 rounded-full bg-light-surface-variant text-light-on-surface-variant tabular-nums font-label text-label-md';
      ipCount.textContent = `${ipItems.length} Item`;
      ipTitleWrap.append(ipIcon, ipTitle, ipCount);
      ipHeader.append(ipTitleWrap);
      ipBody = document.createElement('div');
      ipBody.className = 'flex flex-col gap-gutter-md p-gutter-md';
      ipSection.append(ipHeader, ipBody);
      container.append(ipSection);
      renderedIpKey = ipKey;
    }

    const contextTitle = contextType;
    const contextKey = `${phase}:${contextIp}:${contextType}`;
    const contextKeyId = contextKey.replace(/[^A-Za-z0-9_-]/g, '-');
    const section = document.createElement('section');
    section.id = `sop-context-${contextKeyId}`;
    section.className = 'sop-group rounded-md border border-light-outline-variant bg-light-surface-container-lowest overflow-hidden';

    // Header
    const header = document.createElement('header');
    header.className = 'px-gutter-lg py-gutter-md bg-light-surface-container-low border-b border-light-outline-variant flex flex-wrap items-center justify-between gap-gutter-md';

    const left = document.createElement('div');
    left.className = 'flex items-center gap-gutter-md';
    const gIcon = document.createElement('span');
    const contextIcon = contextType === 'Table'
      ? 'table_chart'
      : contextType === 'Stored Procedure'
        ? 'functions'
        : contextType === 'Index'
          ? 'bolt'
          : 'database';
    gIcon.className = 'material-symbols-outlined text-light-primary text-xl';
    gIcon.setAttribute('aria-hidden', 'true');
    gIcon.textContent = contextIcon;

    const titles = document.createElement('div');
    const titleRow = document.createElement('div');
    titleRow.className = 'flex flex-wrap items-center gap-gutter-sm';
    const h2 = document.createElement('h2');
    h2.className = 'font-headline text-headline-md text-light-on-surface';
    h2.textContent = contextTitle;
    const countPill = document.createElement('span');
    countPill.className = 'inline-flex items-center px-2.5 py-0.5 rounded-full bg-light-surface-variant text-light-on-surface-variant tabular-nums font-label text-label-md';
    countPill.textContent = `${groupItems.length} Item`;
    titleRow.append(h2, countPill);
    titles.append(titleRow);
    left.append(gIcon, titles);

    const right = document.createElement('div');
    right.className = 'flex items-center gap-gutter-sm';
    const typeBadge = document.createElement('span');
    typeBadge.className = `inline-flex items-center px-2.5 py-0.5 rounded font-label text-label-md ${contextBadgeClass(contextType)}`;
    typeBadge.textContent = contextType;

    const runBatchBtn = document.createElement('button');
    runBatchBtn.type = 'button';
    runBatchBtn.disabled = state.isBatchRunning || state.isBulkUploading || hasRunningEditorQuery();
    runBatchBtn.className = 'inline-flex items-center gap-gutter-xs px-3 py-1 whitespace-nowrap rounded bg-light-primary text-light-on-primary hover:bg-light-primary-container disabled:opacity-50 font-label text-label-md cursor-pointer transition-colors duration-state-change';
    runBatchBtn.innerHTML = '<span class="material-symbols-outlined text-base" aria-hidden="true">play_arrow</span><span>Run Batch</span>';
    runBatchBtn.addEventListener('click', () => runBatchItems(groupItems));

    const collapsedKey = `context:${contextKey}`;
    const isCollapsed = state.collapsedGroups.has(collapsedKey);
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'inline-flex items-center justify-center w-8 h-8 rounded hover:bg-light-surface-container text-light-on-surface-variant cursor-pointer';
    toggleBtn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
    toggleBtn.setAttribute('aria-label', `Toggle ${contextTitle}`);
    const toggleIcon = document.createElement('span');
    toggleIcon.className = 'material-symbols-outlined text-lg';
    toggleIcon.textContent = isCollapsed ? 'expand_more' : 'expand_less';
    toggleBtn.append(toggleIcon);
    toggleBtn.addEventListener('click', () => {
      if (state.collapsedGroups.has(collapsedKey)) state.collapsedGroups.delete(collapsedKey);
      else state.collapsedGroups.add(collapsedKey);
      renderSopGroups();
    });

    right.append(typeBadge, runBatchBtn, toggleBtn);
    header.append(left, right);
    section.append(header);

    // Table Body
    const bodyWrap = document.createElement('div');
    bodyWrap.className = `section-body overflow-x-auto ${isCollapsed ? 'hidden' : ''}`;
    const table = document.createElement('table');
    table.className = 'w-full text-left border-collapse';
    const thead = document.createElement('thead');
    thead.className = 'bg-light-surface-container-low border-b border-light-outline-variant';
    thead.innerHTML = `
      <tr>
        <th scope="col" class="px-2.5 py-3 font-label text-label-md text-light-on-surface-variant uppercase">No</th>
        <th scope="col" class="px-2.5 py-3 font-label text-label-md text-light-on-surface-variant uppercase">IP Address</th>
        <th scope="col" class="px-2.5 py-3 font-label text-label-md text-light-on-surface-variant uppercase">Database</th>
        <th scope="col" class="px-2.5 py-3 font-label text-label-md text-light-on-surface-variant uppercase">Objek / Tabel</th>
        <th scope="col" class="px-2.5 py-3 font-label text-label-md text-light-on-surface-variant uppercase">Kategori</th>
        <th scope="col" class="px-2.5 py-3 font-label text-label-md text-light-on-surface-variant uppercase text-right whitespace-nowrap">Script Execute</th>
        <th scope="col" class="px-2.5 py-3 font-label text-label-md text-light-on-surface-variant uppercase text-right whitespace-nowrap">Script Check</th>
        <th scope="col" class="px-2.5 py-3 font-label text-label-md text-light-on-surface-variant uppercase">Status</th>
        <th scope="col" class="px-2.5 py-3 font-label text-label-md text-light-on-surface-variant uppercase text-right whitespace-nowrap">Aksi</th>
      </tr>
    `;

    const tbody = document.createElement('tbody');
    tbody.className = 'divide-y divide-light-outline-variant';

    groupItems.forEach((item, idx) => {
      const status = state.itemStatus.get(item.id) || 'Menunggu';
      const detailOpen = state.expandedDetail.has(item.id);
      const sqlOpen = state.expandedSql.has(item.id);
      const chkOpen = state.expandedCheck.has(item.id);

      const tr = document.createElement('tr');
      tr.id = `row-${item.id}`;
      tr.className = detailOpen
        ? 'bg-light-surface-variant/30 transition-colors duration-state-change'
        : 'hover:bg-light-surface-container-low transition-colors duration-state-change';

      const tdNo = document.createElement('td');
      tdNo.className = 'px-2.5 py-3 tabular-nums text-body-md text-light-on-surface-variant';
      tdNo.textContent = String(idx + 1);

      const tdIp = document.createElement('td');
      tdIp.className = 'px-2.5 py-3 font-mono text-mono-sm text-light-on-surface tabular-nums whitespace-nowrap';
      tdIp.textContent = item.ip_address || '—';

      const tdDb = document.createElement('td');
      tdDb.className = 'px-2.5 py-3 font-mono text-mono-sm text-light-on-surface break-all';
      tdDb.textContent = item.database || 'DEFAULT';

      const tdObj = document.createElement('td');
      tdObj.className = 'px-2.5 py-3 font-mono text-mono-sm text-light-on-surface break-all max-w-[200px]';
      if (Array.isArray(item.object_names) && item.object_names.length > 1) {
        const objectList = document.createElement(item.object_list_type === 'ordered' ? 'ol' : 'ul');
        objectList.className = `${item.object_list_type === 'ordered' ? 'list-decimal' : 'list-disc'} pl-4 space-y-0.5`;
        for (const objectName of item.object_names) {
          const listItem = document.createElement('li');
          listItem.textContent = objectName;
          objectList.append(listItem);
        }
        tdObj.append(objectList);
      } else {
        tdObj.textContent = item.object_name || '—';
      }

      const tdCat = document.createElement('td');
      tdCat.className = 'px-2.5 py-3';
      const contextBadge = document.createElement('span');
      const contextType = getSopContextType(item);
      const contextLabel = item.category || contextType;
      contextBadge.className = `inline-flex items-center px-2.5 py-0.5 rounded font-label text-label-md whitespace-nowrap ${categoryBadgeClass(contextLabel)}`;
      contextBadge.textContent = contextLabel;
      tdCat.append(contextBadge);

      const tdExec = document.createElement('td');
      tdExec.className = 'px-2.5 py-3 text-right whitespace-nowrap';
      const btnSql = document.createElement('button');
      btnSql.type = 'button';
      btnSql.className = 'inline-flex items-center gap-gutter-xs px-2.5 py-1 whitespace-nowrap rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-variant font-label text-label-md cursor-pointer';
      btnSql.innerHTML = `<span class="material-symbols-outlined text-base" aria-hidden="true">code</span><span>${sqlOpen ? 'Collapse Source' : 'Expand Source'}</span>`;
      btnSql.addEventListener('click', () => {
        if (state.expandedSql.has(item.id)) state.expandedSql.delete(item.id);
        else state.expandedSql.add(item.id);
        renderSopGroups();
      });
      tdExec.append(btnSql);

      const tdChk = document.createElement('td');
      tdChk.className = 'px-2.5 py-3 text-right whitespace-nowrap';
      const btnChk = document.createElement('button');
      btnChk.type = 'button';
      btnChk.className = 'inline-flex items-center gap-gutter-xs px-2.5 py-1 whitespace-nowrap rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-secondary hover:bg-light-surface-container font-label text-label-md cursor-pointer';
      btnChk.innerHTML = `<span class="material-symbols-outlined text-base" aria-hidden="true">fact_check</span><span>${chkOpen ? 'Collapse Check' : 'Expand Check'}</span>`;
      btnChk.addEventListener('click', () => {
        if (state.expandedCheck.has(item.id)) state.expandedCheck.delete(item.id);
        else state.expandedCheck.add(item.id);
        renderSopGroups();
      });
      tdChk.append(btnChk);

      const tdStatus = document.createElement('td');
      tdStatus.className = 'px-2.5 py-3';
      tdStatus.append(renderStatusPill(status));

      const tdAction = document.createElement('td');
      tdAction.className = 'px-2.5 py-3 text-right whitespace-nowrap';
      const actionWrap = document.createElement('div');
      actionWrap.className = 'inline-flex items-center justify-end gap-gutter-xs';

      if (state.itemRuns.has(item.id) && status !== 'RUNNING...') {
        const toggleCaptureBtn = document.createElement('button');
        toggleCaptureBtn.type = 'button';
        toggleCaptureBtn.className = 'inline-flex items-center gap-gutter-xs px-2.5 py-1 whitespace-nowrap rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-variant font-label text-label-md cursor-pointer';
        toggleCaptureBtn.innerHTML = `<span class="material-symbols-outlined text-base" aria-hidden="true">image</span><span>${detailOpen ? 'Tutup Capture' : 'Lihat Capture'}</span>`;
        toggleCaptureBtn.addEventListener('click', () => {
          if (state.expandedDetail.has(item.id)) state.expandedDetail.delete(item.id);
          else state.expandedDetail.add(item.id);
          renderSopGroups();
        });
        actionWrap.append(toggleCaptureBtn);
      }

      if (status === 'FAILED') {
        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.disabled = state.isBatchRunning || state.isBulkUploading || hasRunningEditorQuery();
        runBtn.title = 'Jalankan query Script Execute untuk item yang gagal';
        runBtn.setAttribute('aria-label', 'Jalankan query Script Execute untuk item yang gagal');
        runBtn.className = 'inline-flex items-center gap-gutter-xs px-2.5 py-1 whitespace-nowrap rounded bg-light-primary text-light-on-primary hover:bg-light-primary-container disabled:opacity-50 font-label text-label-md cursor-pointer transition-colors duration-state-change';
        runBtn.innerHTML = '<span class="material-symbols-outlined text-base" aria-hidden="true">play_arrow</span><span>Run Query</span>';
        runBtn.addEventListener('click', () => runEditorQuery(item, 'script_execute', item.script_execute));
        actionWrap.append(runBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.disabled = state.isBulkUploading || hasRunningEditorQuery();
      delBtn.title = 'Hapus';
      delBtn.setAttribute('aria-label', 'Hapus item');
      delBtn.className = 'inline-flex items-center justify-center p-1.5 rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-error hover:bg-light-error-container hover:text-light-on-error-container cursor-pointer transition-colors duration-state-change';
      delBtn.innerHTML = '<span class="material-symbols-outlined text-base" aria-hidden="true">delete</span>';
      delBtn.addEventListener('click', () => {
        state.items = state.items.filter((x) => x.id !== item.id);
        state.expandedDetail.delete(item.id);
        state.editorQueryRuns.delete(editorQueryRunKey(item, 'script_execute'));
        state.editorQueryRuns.delete(editorQueryRunKey(item, 'script_check'));
        renderSopGroups();
      });

      actionWrap.append(delBtn);
      tdAction.append(actionWrap);
      tr.append(tdNo, tdIp, tdDb, tdObj, tdCat, tdExec, tdChk, tdStatus, tdAction);
      tbody.append(tr);

      const isEditorDisabled =
        state.isBatchRunning || state.isBulkUploading || hasRunningEditorQuery() || status === 'RUNNING...';

      // Expand Source row (editable)
      if (sqlOpen) {
        tbody.append(
          buildScriptEditorRow({
            item,
            field: 'script_execute',
            originalField: '_original_script_execute',
            title: 'Script Execute',
            titleClass: 'text-light-on-surface',
            buttonClass: 'text-light-primary hover:bg-light-surface-variant',
            copyLabel: 'Salin SQL',
            dotId: `edited-dot-exec-${item.id}`,
            disabled: isEditorDisabled,
          }),
        );
      }

      // Expand Check row (editable)
      if (chkOpen) {
        tbody.append(
          buildScriptEditorRow({
            item,
            field: 'script_check',
            originalField: '_original_script_check',
            title: item.category ? `Script Check • ${item.category}` : 'Script Check',
            titleClass: 'text-light-secondary',
            buttonClass: 'text-light-secondary hover:bg-light-surface-container',
            copyLabel: 'Salin Check',
            dotId: `edited-dot-check-${item.id}`,
            disabled: isEditorDisabled,
          }),
        );
      }

      // Inline Detail Execution & Isolated Capture Card
      if (detailOpen) {
        const detailTr = document.createElement('tr');
        detailTr.id = `detail-${item.id}`;
        detailTr.className = 'bg-light-surface-container-low';
        const td = document.createElement('td');
        td.colSpan = 9;
        td.className = 'p-gutter-lg';

        const outer = document.createElement('div');
        outer.className = 'flex flex-col gap-gutter-sm';

        const runResult = state.itemRuns.get(item.id) || {
          status: 'RUNNING',
          target_server: getSelectedTargetIp(item.ip_address),
          database: item.database,
          executed_by: `PN ${state.username || '—'}`,
          timestamp_wib: 'Menjalankan...',
          stages: { before: false, execute: false, after: false },
          before: { sql: item.script_check, table: { columns: [], rows: [], row_count: 0 } },
          execute: { sql: item.script_execute, logs: ['> Menghubungi database target dan menjalankan Verification Before...'] },
          after: { sql: item.script_check, table: { columns: [], rows: [], row_count: 0 } },
          png_filename: `${item.object_name}_evidence.png`,
        };

        const pngInfo = state.itemPngs.get(item.id);
        const toolbar = document.createElement('div');
        toolbar.className = 'flex flex-wrap items-center justify-between gap-gutter-sm';

        const leftInfo = document.createElement('div');
        leftInfo.className = 'inline-flex items-center gap-gutter-xs text-light-primary font-label text-label-md';
        leftInfo.innerHTML = '<span class="material-symbols-outlined text-base" aria-hidden="true">crop_free</span><span>Area Isolasi Capture (<span class="font-mono text-mono-sm">toPng</span>)</span>';

        const rightInfo = document.createElement('div');
        rightInfo.className = 'flex flex-wrap items-center gap-gutter-sm';

        const stageBadge = document.createElement('span');
        stageBadge.className = 'inline-flex items-center gap-gutter-xs px-2.5 py-0.5 rounded bg-light-secondary-container text-light-on-secondary-container font-label text-label-md';
        const s = runResult.stages || {};
        stageBadge.textContent = `Before ${s.before ? '✓' : '…'} → Execute ${s.execute ? '✓' : '…'} → After ${s.after ? '✓' : '…'}`;
        rightInfo.append(stageBadge);

        if (pngInfo) {
          const kb = Math.max(1, Math.round(pngInfo.bytes / 1024));
          const fileMeta = document.createElement('span');
          fileMeta.className = 'font-mono text-mono-sm text-light-on-surface-variant tabular-nums';
          fileMeta.textContent = `${pngInfo.filename} (${kb} KB)`;
          rightInfo.append(fileMeta);

          const dlBtn = document.createElement('a');
          dlBtn.href = pngInfo.dataUrl;
          dlBtn.download = pngInfo.filename;
          dlBtn.className = 'inline-flex items-center gap-1 px-2.5 py-1 rounded border border-light-outline-variant bg-light-surface-container-lowest text-light-primary hover:bg-light-surface-variant font-label text-label-md';
          dlBtn.innerHTML = '<span class="material-symbols-outlined text-sm" aria-hidden="true">download</span><span>Unduh PNG</span>';
          rightInfo.append(dlBtn);

          if (pngInfo.uploadError) {
            const errSpan = document.createElement('span');
            errSpan.className = 'font-mono text-mono-sm text-light-error';
            errSpan.textContent = pngInfo.uploadError;
            rightInfo.append(errSpan);
          }
        }

        toolbar.append(leftInfo, rightInfo);
        const cardEl = buildCaptureCardElement(item, runResult);
        outer.append(toolbar, cardEl);
        td.append(outer);
        detailTr.append(td);
        tbody.append(detailTr);
      }
    });

    table.append(thead, tbody);
    bodyWrap.append(table);
    section.append(bodyWrap);
    ipBody.append(section);
  }
}

async function captureIsolatedCardPng(item, filename) {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const cardEl = byId(`active-capture-card-${item.id}`);
  if (!cardEl) return null;
  try {
    const dataUrl = await toPng(cardEl, { pixelRatio: 2, backgroundColor: '#FFFFFF' });
    const base64 = dataUrl.split(',')[1] || '';
    const bytes = Math.floor((base64.length * 3) / 4);
    const info = { dataUrl, bytes, filename, uploadedAttachmentId: null, uploadError: null };
    state.itemPngs.set(item.id, info);
    return info;
  } catch {
    return null;
  }
}

async function runEditorQuery(item, field, script) {
  const query = String(script || '').trim();
  const queryRunKey = editorQueryRunKey(item, field);
  if (hasRunningEditorQuery() || state.isBatchRunning || state.isBulkUploading) return;
  if (!query) {
    state.editorQueryRuns.set(queryRunKey, {
      status: 'FAILED',
      query,
      error: 'Query wajib diisi.',
    });
    renderSopGroups();
    return;
  }

  state.editorQueryRuns.set(queryRunKey, { status: 'RUNNING', query });
  if (field === 'script_execute') state.expandedSql.add(item.id);
  else if (field === 'script_check') state.expandedCheck.add(item.id);
  state.expandedDetail.delete(item.id);
  renderSopGroups();
  try {
    const res = await fetch('/api/sop/execute-query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        profile_id: state.selectedDbProfileId || null,
        ip_address: item.ip_address,
        database: item.database,
        query,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(typeof data.detail === 'string' ? data.detail : 'Eksekusi query gagal.');
    }
    state.editorQueryRuns.set(queryRunKey, { status: 'DONE', query, result: data });
  } catch (err) {
    state.editorQueryRuns.set(queryRunKey, {
      status: 'FAILED',
      query,
      error: err instanceof Error ? err.message : 'Eksekusi query gagal.',
    });
  }
  renderSopGroups();
}

async function uploadPngForItem(item, pngInfo, destinationUrl) {
  if (!destinationUrl) {
    pngInfo.uploadError = 'Isi Link Confluence Target (Evidence) untuk unggah.';
    return false;
  }
  pngInfo.uploadError = null;
  try {
    const res = await fetch('/api/sop/evidence-png', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        destination_url: destinationUrl,
        filename: pngInfo.filename,
        data_url: pngInfo.dataUrl,
        comment: `QA SOP Runner Evidence: ${item.object_name} (${item.category})`,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(typeof data.detail === 'string' ? data.detail : 'Unggah PNG gagal.');
    }
    pngInfo.uploadedAttachmentId = data.attachment_id;
    pngInfo.uploadError = null;
    return true;
  } catch (err) {
    pngInfo.uploadError = err instanceof Error ? err.message : 'Unggah PNG gagal.';
    return false;
  }
}

async function uploadAllCaptures() {
  const destinationUrl = byId('confluence-evidence-url')?.value.trim() || '';
  if (!destinationUrl) {
    showFeedback('Isi Link Confluence Target (Evidence) terlebih dahulu.', 'error');
    return;
  }

  const queue = state.items
    .map((item) => ({ item, pngInfo: state.itemPngs.get(item.id) }))
    .filter((entry) => entry.pngInfo && !entry.pngInfo.uploadedAttachmentId);
  if (!queue.length) {
    showFeedback('Belum ada capture PNG yang menunggu untuk dikirim.', 'info');
    return;
  }

  state.isBulkUploading = true;
  state.bulkUploadProgress = `0/${queue.length}`;
  renderSopGroups();

  let uploaded = 0;
  let failed = 0;
  try {
    for (const { item, pngInfo } of queue) {
      state.bulkUploadProgress = `${uploaded + failed + 1}/${queue.length}`;
      const succeeded = await uploadPngForItem(item, pngInfo, destinationUrl);
      if (succeeded) uploaded += 1;
      else failed += 1;
      renderSopGroups();
    }
  } finally {
    state.isBulkUploading = false;
    state.bulkUploadProgress = '';
    renderSopGroups();
  }
  if (failed) {
    showFeedback(
      `${uploaded} capture terkirim; ${failed} gagal. Periksa detail item yang gagal lalu coba kirim ulang.`,
      'error',
    );
  } else {
    showFeedback(`${uploaded} capture berhasil dikirim ke Confluence.`, 'success');
  }
}

async function runSingleItem(item) {
  if (
    state.isBulkUploading ||
    hasRunningEditorQuery() ||
    state.itemStatus.get(item.id) === 'RUNNING...'
  ) {
    return;
  }
  state.editorQueryRuns.delete(editorQueryRunKey(item, 'script_execute'));
  state.editorQueryRuns.delete(editorQueryRunKey(item, 'script_check'));
  const selectedProfileId = state.selectedDbProfileId || null;
  state.itemStatus.set(item.id, 'RUNNING...');
  state.expandedDetail.add(item.id);
  renderSopGroups();

  try {
    const res = await fetch('/api/sop/execute-item', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        snapshot_id: state.snapshotId || null,
        item_id: item.id,
        profile_id: selectedProfileId,
        ip_address: item.ip_address,
        database: item.database,
        object_name: item.object_name,
        category: item.category,
        script_execute: item.script_execute,
        script_check: item.script_check,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(typeof data.detail === 'string' ? data.detail : 'Eksekusi item gagal.');
    }
    state.itemRuns.set(item.id, data);
    state.itemStatus.set(item.id, data.status === 'PASS' ? 'PASS' : 'FAILED');
    renderSopGroups();

    const pngInfo = await captureIsolatedCardPng(item, data.png_filename || `${item.object_name}.png`);
    renderSopGroups();

  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Eksekusi gagal.';
    state.itemRuns.set(item.id, {
      status: 'FAILED',
      target_server: getSelectedTargetIp(item.ip_address),
      database: item.database,
      executed_by: `PN ${state.username || '—'}`,
      timestamp_wib: new Date().toLocaleString('id-ID'),
      stages: { before: false, execute: false, after: false },
      before: { sql: item.script_check, table: { columns: [], rows: [], row_count: 0 }, error: null },
      execute: { sql: item.script_execute, logs: [`> [ERROR] ${msg}`] },
      after: { sql: item.script_check, table: { columns: [], rows: [], row_count: 0 }, error: null },
      png_filename: `${item.object_name}_ERR.png`,
    });
    state.itemStatus.set(item.id, 'FAILED');
    renderSopGroups();
    showFeedback(msg, 'error');
  }
}

async function runBatchItems(items) {
  if (state.isBatchRunning || state.isBulkUploading || hasRunningEditorQuery() || !items.length) return;
  state.isBatchRunning = true;
  renderSopGroups();
  try {
    for (const item of items) {
      await runSingleItem(item);
      if (state.itemStatus.get(item.id) === 'FAILED') {
        showFeedback(`Batch dihentikan pada item "${item.object_name}" karena status FAILED.`, 'error');
        break;
      }
    }
  } finally {
    state.isBatchRunning = false;
    renderSopGroups();
  }
}

function applyImportedSnapshot(result) {
  state.snapshotId = result.snapshot_id || '';
  state.sopTitle = result.page?.title || result.page_title || 'SOP Confluence';
  state.targetIp = result.target_ip || '172.18.141.66';
  state.selectedDbProfileId = '';
  state.scheduleLabel = result.schedule_label || '—';
  state.items = Array.isArray(result.sop_items) ? result.sop_items : [];
  applySavedScriptOverrides(state.items, state.snapshotId);
  state.itemStatus.clear();
  state.itemRuns.clear();
  state.editorQueryRuns.clear();
  state.itemPngs.clear();
  state.expandedSql.clear();
  state.expandedCheck.clear();
  state.expandedDetail.clear();
  state.activeFilter = 'all';

  if (state.items.length === 0) {
    showFeedback('Halaman Confluence terbaca, tetapi tidak ditemukan blok SQL SOP yang dapat dikelompokkan.', 'info');
  } else {
    showFeedback(`Analisa selesai: ${state.items.length} item SOP berhasil dikelompokkan.`, 'success');
  }
  renderSopGroups();
}

function clearSopData() {
  if (
    state.isBatchRunning ||
    state.isBulkUploading ||
    hasRunningEditorQuery() ||
    Array.from(state.itemStatus.values()).some((status) => status === 'RUNNING...')
  ) {
    return;
  }
  const overridesKey = scriptOverridesStorageKey();
  if (overridesKey) setLocal(overridesKey, '');
  state.snapshotId = '';
  state.sopTitle = '';
  state.targetIp = '—';
  state.scheduleLabel = '—';
  state.items = [];
  state.activeFilter = 'all';
  state.itemStatus.clear();
  state.itemRuns.clear();
  state.editorQueryRuns.clear();
  state.itemPngs.clear();
  state.expandedSql.clear();
  state.expandedCheck.clear();
  state.expandedDetail.clear();
  state.selectedDbProfileId = '';
  const sourceInput = byId('confluence-url');
  const evidenceInput = byId('confluence-evidence-url');
  if (sourceInput) sourceInput.value = '';
  if (evidenceInput) evidenceInput.value = '';
  setLocal('soprunner.last-snapshot', '');
  setLocal('soprunner.last-source-url', '');
  setLocal('soprunner.evidence-url', '');
  showFeedback('Data SOP, hasil eksekusi, dan tautan Confluence telah dihapus.', 'success');
  renderSopGroups();
}

async function importSopFromConfluence(sourceUrl) {
  const btn = byId('btn-analisa');
  btn.disabled = true;
  showFeedback('Mengambil dan menganalisa halaman SOP Confluence...', 'info');
  try {
    const res = await fetch('/api/imports/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        source_url: sourceUrl,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(typeof data.detail === 'string' ? data.detail : 'Analisa SOP Confluence gagal.');
    }
    setLocal('soprunner.last-source-url', sourceUrl);
    setLocal('soprunner.last-snapshot', data.snapshot_id || '');
    applyImportedSnapshot(data);
    return true;
  } catch (err) {
    showFeedback(err instanceof Error ? err.message : 'Analisa SOP gagal.', 'error');
    return false;
  } finally {
    btn.disabled = false;
  }
}

// DBeaver-style Side Menu Explorer
async function loadSidebarDatabases() {
  const tree = byId('sidebar-db-tree');
  const countBadge = byId('sidebar-db-count');
  const statusEl = byId('sidebar-db-status');
  try {
    const res = await fetch('/api/database/profiles/manage', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Gagal memuat profil DB.');
    const profiles = data.profiles || [];
    state.dbProfiles = profiles;
    state.dbOverviews.clear();
    if (state.items.length || state.snapshotId) renderSopGroups();
    else updateSummaryAndFilters();
    if (countBadge) countBadge.textContent = `${profiles.length} DB`;
    if (statusEl) {
      statusEl.textContent = profiles.length ? 'Siap' : 'Kosong';
      statusEl.className = profiles.length ? 'font-mono text-mono-sm text-light-secondary' : 'font-mono text-mono-sm text-light-on-surface-variant';
    }

    if (!tree) return;
    tree.replaceChildren();
    if (!profiles.length) {
      const link = document.createElement('a');
      link.href = '/database';
      link.className = 'px-2 py-1.5 rounded border border-dashed border-light-outline-variant text-xs text-light-primary hover:bg-light-surface-container block';
      link.textContent = '+ Tambah koneksi DB';
      tree.append(link);
      return;
    }

    for (const profile of profiles) {
      const connectionWrap = document.createElement('div');
      connectionWrap.className = 'flex flex-col gap-1';

      const connectionBtn = document.createElement('button');
      connectionBtn.type = 'button';
      connectionBtn.className = 'flex items-center justify-between w-full px-2 py-1.5 rounded hover:bg-light-surface-container text-left cursor-pointer transition-colors duration-state-change';
      connectionBtn.setAttribute('aria-expanded', 'false');
      const innerSpan = document.createElement('span');
      innerSpan.className = 'flex items-center gap-1.5 min-w-0';
      const chevSpan = document.createElement('span');
      chevSpan.className = 'material-symbols-outlined text-base text-light-on-surface-variant db-chevron';
      chevSpan.setAttribute('aria-hidden', 'true');
      chevSpan.textContent = 'chevron_right';
      const iconSpan = document.createElement('span');
      iconSpan.className = 'material-symbols-outlined text-base text-light-primary';
      iconSpan.setAttribute('aria-hidden', 'true');
      iconSpan.textContent = 'dns';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'font-mono text-mono-sm font-semibold text-light-on-surface truncate';
      nameSpan.textContent = profile.label || profile.host || profile.database;
      nameSpan.title = profile.label || profile.host || profile.database;
      innerSpan.append(chevSpan, iconSpan, nameSpan);
      connectionBtn.append(innerSpan);

      const childrenWrap = document.createElement('div');
      childrenWrap.className = 'hidden pl-4 flex flex-col gap-1';

      connectionBtn.addEventListener('click', async () => {
        const isHidden = childrenWrap.classList.contains('hidden');
        childrenWrap.classList.toggle('hidden');
        connectionBtn.setAttribute('aria-expanded', isHidden ? 'true' : 'false');
        const chevron = connectionBtn.querySelector('.db-chevron');
        if (chevron) chevron.textContent = isHidden ? 'expand_more' : 'chevron_right';
        if (isHidden) await openDatabaseCatalogPanel(profile, childrenWrap);
      });

      connectionWrap.append(connectionBtn, childrenWrap);
      tree.append(connectionWrap);
    }
  } catch {
    state.dbProfiles = [];
    state.selectedDbProfileId = '';
    if (state.items.length || state.snapshotId) renderSopGroups();
    else updateSummaryAndFilters();
    if (tree) tree.innerHTML = '<p class="px-2 text-xs text-light-error">Profil DB tidak tersedia.</p>';
    else showFeedback('Profil DB tidak tersedia.', 'error');
  }
}

async function loadDatabaseOverview(profile, databaseName) {
  if (byId('panel-db-detail')) {
    showWorkspaceView('panel-db-detail', 'Database Explorer (DBeaver View)');
    const title = byId('exp-db-title');
    const subtitle = byId('exp-db-subtitle');
    const status = byId('exp-db-status');
    const databases = byId('exp-db-databases');
    if (title) title.textContent = databaseName || profile.label;
    if (subtitle) subtitle.textContent = `${profile.host || '—'}:${profile.port || '—'} • ${profile.engine_label || 'Database'} • Memuat metadata...`;
    if (status) status.textContent = 'Menghubungkan...';
    databases?.replaceChildren();
  }

  const cacheKey = `${profile.profile_id}::${databaseName}`;
  let overview = state.dbOverviews.get(cacheKey);
  if (!overview) {
    const res = await fetch(
      `/api/database/profiles/${encodeURIComponent(profile.profile_id)}/explore?database=${encodeURIComponent(databaseName)}`,
      {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Gagal membaca metadata DB.');
    overview = data;
    state.dbOverviews.set(cacheKey, overview);
  }

  const title = byId('exp-db-title');
  const status = byId('exp-db-status');
  const subtitle = byId('exp-db-subtitle');
  const collation = byId('exp-db-collation');
  const size = byId('exp-db-size');
  const tableCount = byId('exp-db-tables-count');
  const procedureCount = byId('exp-db-sp-count');
  const indexCount = byId('exp-db-idx-count');
  if (title) title.textContent = overview.database;
  if (status) status.textContent = overview.status;
  if (subtitle) subtitle.textContent = `${overview.host}:${overview.port} • ${overview.engine_label} • Recovery Model: ${overview.recovery_model}`;
  if (collation) collation.textContent = `Collation: ${overview.collation}`;
  if (size) size.textContent = `Size: ${overview.size_label}`;
  if (tableCount) tableCount.textContent = String(overview.tables.length);
  if (procedureCount) procedureCount.textContent = String(overview.procedures.length);
  if (indexCount) indexCount.textContent = String(overview.indexes.length);
  return overview;
}

async function openDatabaseCatalogPanel(profile, connectionWrap) {
  connectionWrap.replaceChildren();
  const loading = document.createElement('span');
  loading.className = 'px-2 py-1 font-mono text-mono-sm text-light-on-surface-variant';
  loading.textContent = 'Memuat daftar database...';
  connectionWrap.append(loading);
  try {
    const overview = await loadDatabaseOverview(profile, profile.database);
    renderDatabaseCatalogTree(overview, connectionWrap);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Database tidak dapat dijangkau.';
    const status = byId('exp-db-status');
    const subtitle = byId('exp-db-subtitle');
    if (status) status.textContent = 'Offline';
    if (subtitle) subtitle.textContent = message;
    loading.textContent = message;
    loading.classList.add('text-light-error');
  }
}

function renderDatabaseCatalogTree(overview, connectionWrap) {
  connectionWrap.replaceChildren();
  for (const database of overview.databases) {
    const databaseWrap = document.createElement('div');
    databaseWrap.className = 'flex flex-col gap-1';
    const databaseBtn = document.createElement('button');
    databaseBtn.type = 'button';
    databaseBtn.className = 'flex items-center gap-1.5 w-full px-1.5 py-1 rounded hover:bg-light-surface-container text-left cursor-pointer';
    databaseBtn.setAttribute('aria-expanded', 'false');
    const chevron = document.createElement('span');
    chevron.className = 'material-symbols-outlined text-sm text-light-on-surface-variant';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = 'chevron_right';
    const icon = document.createElement('span');
    icon.className = 'material-symbols-outlined text-sm text-light-primary';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = 'database';
    const label = document.createElement('span');
    label.className = 'font-mono text-mono-sm text-light-on-surface truncate';
    label.textContent = database.name;
    databaseBtn.append(chevron, icon, label);

    const databaseChildren = document.createElement('div');
    databaseChildren.className = 'hidden pl-4 flex flex-col gap-1';
    databaseBtn.addEventListener('click', async () => {
      const isHidden = databaseChildren.classList.contains('hidden');
      databaseChildren.classList.toggle('hidden');
      databaseBtn.setAttribute('aria-expanded', isHidden ? 'true' : 'false');
      chevron.textContent = isHidden ? 'expand_more' : 'chevron_right';
      if (isHidden) await openDatabaseDetailPanel(profile, database.name, databaseChildren);
    });
    databaseWrap.append(databaseBtn, databaseChildren);
    connectionWrap.append(databaseWrap);
  }
  if (!overview.databases.length) {
    const empty = document.createElement('span');
    empty.className = 'px-2 py-1 font-mono text-mono-sm text-light-on-surface-variant';
    empty.textContent = 'Tidak ada database yang dapat diakses.';
    connectionWrap.append(empty);
  }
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
    const message = err instanceof Error ? err.message : 'Database tidak dapat dijangkau.';
    const status = byId('exp-db-status');
    const subtitle = byId('exp-db-subtitle');
    if (status) status.textContent = 'Offline';
    if (subtitle) subtitle.textContent = message;
    loading.textContent = message;
    loading.classList.add('text-light-error');
  }
}

function renderDatabaseTreeFolders(profile, overview, container) {
  container.replaceChildren();
  const emptySchema = () => ({ tables: [], procedures: [], indexes: [] });
  const schemas = new Map(overview.schemas.map((schema) => [schema.name, emptySchema()]));
  for (const item of [...overview.tables, ...overview.procedures, ...overview.indexes]) {
    if (!schemas.has(item.schema)) schemas.set(item.schema, emptySchema());
  }
  for (const item of overview.tables) schemas.get(item.schema).tables.push(item);
  for (const item of overview.procedures) schemas.get(item.schema).procedures.push(item);
  for (const item of overview.indexes) schemas.get(item.schema).indexes.push(item);

  const makeFolder = (label, icon, iconColor, items, onItemClick) => {
    const wrap = document.createElement('div');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'flex items-center gap-1.5 w-full px-1.5 py-1 rounded hover:bg-light-surface-container text-left cursor-pointer';
    const fChev = document.createElement('span');
    fChev.className = 'material-symbols-outlined text-sm text-light-on-surface-variant folder-chev';
    fChev.setAttribute('aria-hidden', 'true');
    fChev.textContent = 'expand_more';
    const fIcon = document.createElement('span');
    fIcon.className = `material-symbols-outlined text-sm ${iconColor}`;
    fIcon.setAttribute('aria-hidden', 'true');
    fIcon.textContent = icon;
    const fLabel = document.createElement('span');
    fLabel.className = 'font-label text-label-sm text-light-on-surface truncate';
    fLabel.textContent = `${label} (${items.length})`;
    btn.append(fChev, fIcon, fLabel);
    const list = document.createElement('ul');
    list.className = 'pl-5 py-0.5 flex flex-col gap-0.5 font-mono text-mono-sm';

    btn.addEventListener('click', () => {
      const hidden = list.classList.toggle('hidden');
      const chev = btn.querySelector('.folder-chev');
      if (chev) chev.textContent = hidden ? 'chevron_right' : 'expand_more';
    });

    for (const item of items) {
      const li = document.createElement('li');
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = 'obj-nav-btn w-full text-left px-2 py-1 rounded text-light-on-surface-variant hover:text-light-primary truncate cursor-pointer';
      itemBtn.title = item.full_name || item.name;
      itemBtn.textContent = item.full_name || item.name;
      itemBtn.addEventListener('click', () => {
        document.querySelectorAll('.obj-nav-btn').forEach((b) => {
          b.className = 'obj-nav-btn w-full text-left px-2 py-1 rounded text-light-on-surface-variant hover:text-light-primary truncate cursor-pointer';
        });
        itemBtn.className = 'obj-nav-btn w-full text-left px-2 py-1 rounded bg-light-surface-variant text-light-primary font-semibold truncate cursor-pointer';
        onItemClick(item);
      });
      li.append(itemBtn);
      list.append(li);
    }

    wrap.append(btn, list);
    return wrap;
  };

  const schemaEntries = Array.from(schemas.entries()).sort(([a], [b]) => {
    if (a === 'dbo') return -1;
    if (b === 'dbo') return 1;
    return a.localeCompare(b);
  });
  const schemasWrap = document.createElement('div');
  schemasWrap.className = 'flex flex-col gap-1';
  const schemasButton = document.createElement('button');
  schemasButton.type = 'button';
  schemasButton.className = 'flex items-center gap-1.5 w-full px-1.5 py-1 rounded hover:bg-light-surface-container text-left cursor-pointer';
  schemasButton.setAttribute('aria-expanded', 'true');
  const schemasChevron = document.createElement('span');
  schemasChevron.className = 'material-symbols-outlined text-sm text-light-on-surface-variant';
  schemasChevron.setAttribute('aria-hidden', 'true');
  schemasChevron.textContent = 'expand_more';
  const schemasIcon = document.createElement('span');
  schemasIcon.className = 'material-symbols-outlined text-sm text-light-tertiary';
  schemasIcon.setAttribute('aria-hidden', 'true');
  schemasIcon.textContent = 'schema';
  const schemasLabel = document.createElement('span');
  schemasLabel.className = 'font-label text-label-sm text-light-on-surface';
  schemasLabel.textContent = `Schemas (${schemas.size})`;
  schemasButton.append(schemasChevron, schemasIcon, schemasLabel);

  const schemasList = document.createElement('div');
  schemasList.className = 'pl-4 flex flex-col gap-1';
  schemasButton.addEventListener('click', () => {
    const hidden = schemasList.classList.toggle('hidden');
    schemasButton.setAttribute('aria-expanded', hidden ? 'false' : 'true');
    schemasChevron.textContent = hidden ? 'chevron_right' : 'expand_more';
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
      makeFolder('Tables', 'table_chart', 'text-light-secondary', objects.tables, (table) => openTablePanel(profile, table)),
      makeFolder('Store Procedure', 'functions', 'text-light-tertiary', objects.procedures, (procedure) => openSpPanel(profile, procedure)),
      makeFolder('Indexes', 'bolt', 'text-light-primary', objects.indexes, (index) => openIndexPanel(profile, index)),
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
  container.append(schemasWrap);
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
    if (!res.ok) throw new Error(data.detail || 'Gagal memuat tabel.');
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
  const context = { profile, table: tbl, body, offset: 0, hasMore: true, loading: false };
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
    if (!res.ok) throw new Error(data.detail || 'Gagal memuat definisi SP.');
    code.textContent = data.definition || '-- Definisi kosong';
  } catch (err) {
    code.textContent = `-- ${err instanceof Error ? err.message : 'Gagal memuat SP'}`;
  }
}

async function openIndexPanel(profile, idx) {
  showWorkspaceView('panel-index', 'Database Explorer (DBeaver View)');
  byId('active-index-title').textContent = idx.name;
  byId('active-index-meta').textContent = `${profile.host} • ${profile.database} • ${idx.table_name}`;
  const tblWrap = byId('active-index-table');
  const ddlEl = byId('active-index-ddl');
  const idxLoading = document.createElement('p');
  idxLoading.className = 'p-3 font-mono text-mono-sm text-light-on-surface-variant';
  idxLoading.textContent = 'Memuat detail Index...';
  tblWrap.replaceChildren(idxLoading);
  ddlEl.textContent = '';
  try {
    const res = await fetch(
      `/api/database/profiles/${encodeURIComponent(profile.profile_id)}/index?name=${encodeURIComponent(idx.name)}&table=${encodeURIComponent(idx.table_name)}&database=${encodeURIComponent(profile.database)}`,
      { headers: { Accept: 'application/json' }, cache: 'no-store' },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || 'Gagal memuat Index.');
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
    const idxErr = document.createElement('p');
    idxErr.className = 'p-3 font-mono text-mono-sm text-light-error';
    idxErr.textContent = err instanceof Error ? err.message : 'Gagal memuat Index.';
    tblWrap.replaceChildren(idxErr);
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
  const saveWidth = () => setLocal('database-sidebar-width', String(parseInt(sideMenu.style.width, 10)));

  const storedWidth = Number.parseInt(getLocal('database-sidebar-width') || '', 10);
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
    const currentWidth = Number.parseInt(sideMenu.style.width, 10) || sideMenu.getBoundingClientRect().width;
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

byId('sop-analyze-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.isBulkUploading || hasRunningEditorQuery()) {
    showFeedback('Tunggu sampai proses yang sedang berjalan selesai.', 'info');
    return;
  }
  const url = byId('confluence-url')?.value.trim() || '';
  const evUrl = byId('confluence-evidence-url')?.value.trim() || '';
  if (evUrl) setLocal('soprunner.evidence-url', evUrl);
  if (url) await importSopFromConfluence(url);
});

byId('confluence-evidence-url')?.addEventListener('input', (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement) {
    setLocal('soprunner.evidence-url', target.value.trim());
    if (state.items.length || state.snapshotId) updateSummaryAndFilters();
  }
});

byId('btn-run-batch-all')?.addEventListener('click', () => runBatchItems(state.items));
byId('btn-upload-captures')?.addEventListener('click', uploadAllCaptures);
byId('btn-clear-sop')?.addEventListener('click', clearSopData);

byId('db-connection-select')?.addEventListener('change', (event) => {
  const select = event.currentTarget;
  if (!(select instanceof HTMLSelectElement) || state.isBatchRunning || hasRunningEditorQuery()) return;
  if (Array.from(state.itemStatus.values()).some((status) => status === 'RUNNING...')) return;
  const profile = getSelectableDbProfiles().find((item) => item.profile_id === select.value);
  if (!profile) return;
  state.selectedDbProfileId = profile.profile_id;
  renderSopGroups();
});

byId('logout-button')?.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST', headers: { Accept: 'application/json' } });
  window.location.replace('/login');
});

async function restoreLastSnapshot() {
  const savedSource = getLocal('soprunner.last-source-url');
  const savedEvidence = getLocal('soprunner.evidence-url');
  if (savedSource && byId('confluence-url')) byId('confluence-url').value = savedSource;
  if (savedEvidence && byId('confluence-evidence-url')) byId('confluence-evidence-url').value = savedEvidence;

  const snapshotId = getLocal('soprunner.last-snapshot');
  if (!snapshotId) return;
  try {
    const res = await fetch(`/api/imports/snapshots/${encodeURIComponent(snapshotId)}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) return;
    const snap = await res.json();
    if (snap.rule_set_version !== snap.current_rule_set_version) {
      if (savedSource) {
        const refreshed = await importSopFromConfluence(savedSource);
        if (refreshed) return;
      }
      applyImportedSnapshot(snap);
      showFeedback(
        'Snapshot SOP menggunakan aturan parser lama. Analisa ulang dari Confluence gagal atau URL sumber tidak tersedia.',
        'error',
      );
      return;
    }
    applyImportedSnapshot(snap);
  } catch {
    // ignore
  }
}

async function init() {
  setupSidebarResizer();
  try {
    const res = await fetch('/api/auth/session', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    const session = await res.json().catch(() => ({}));
    if (!res.ok || session.authenticated !== true) {
      window.location.replace('/login?next=/static/index.html');
      return;
    }
    state.username = session.username || 'lokal';
    const pnEl = byId('operator-pn-label');
    if (pnEl) pnEl.textContent = `PN ${state.username}`;
    await Promise.all([loadSidebarDatabases(), restoreLastSnapshot()]);
  } catch {
    window.location.replace('/login?next=/static/index.html');
  }
}

init();
