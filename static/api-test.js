const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1']);
const maxRequestBytes = 256 * 1024;
const maxResponseBytes = 1024 * 1024;
const form = document.getElementById('api-request-form');
const methodSelect = document.getElementById('request-method');
const bodyInput = document.getElementById('request-body');
const submitButton = document.getElementById('send-request');
const feedback = document.getElementById('request-feedback');
const responseMeta = document.getElementById('response-meta');
const responseEmpty = document.getElementById('response-empty');
const responseBodyWrap = document.getElementById('response-body-wrap');
const responseBody = document.getElementById('response-body');
const responseHeadersEmpty = document.getElementById('response-headers-empty');
const responseHeadersWrap = document.getElementById('response-headers-wrap');
const responseHeaders = document.getElementById('response-headers');
const paramRows = document.getElementById('param-rows');
const requestHeaderRows = document.getElementById('request-headers-list');
const headerCount = document.getElementById('header-count');
const bodyTab = document.getElementById('req-tab-body');

function isLoopbackUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Masukkan URL yang valid.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Hanya protokol HTTP dan HTTPS yang didukung.');
  }
  if (!loopbackHosts.has(url.hostname.toLowerCase())) {
    throw new Error('Target harus localhost, 127.0.0.1, atau ::1.');
  }
  if (url.username || url.password) {
    throw new Error('Username/password tidak boleh dimasukkan di URL.');
  }
  url.hash = '';
  return url;
}

function createTextInput(placeholder, label, value = '') {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'apit-table-input';
  input.placeholder = placeholder;
  input.value = value;
  input.setAttribute('aria-label', label);
  input.autocomplete = 'off';
  return input;
}

function createEditableRow(type, values = {}) {
  const row = document.createElement('tr');
  const activeCell = document.createElement('td');
  const active = document.createElement('input');
  active.type = 'checkbox';
  active.checked = values.active !== false;
  active.setAttribute('aria-label', `Aktifkan ${type === 'param' ? 'parameter' : 'header'}`);
  activeCell.append(active);

  const keyCell = document.createElement('td');
  const key = createTextInput(type === 'param' ? 'key' : 'Header-Name', type === 'param' ? 'Parameter key' : 'Header name', values.key || '');
  keyCell.append(key);

  const valueCell = document.createElement('td');
  const value = createTextInput(type === 'param' ? 'value' : 'Value', type === 'param' ? 'Parameter value' : 'Header value', values.value || '');
  valueCell.append(value);

  row.append(activeCell, keyCell, valueCell);
  if (type === 'param') {
    const descriptionCell = document.createElement('td');
    const description = createTextInput('Description', 'Parameter description', values.description || '');
    descriptionCell.append(description);
    row.append(descriptionCell);
  }

  const actionCell = document.createElement('td');
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'apit-remove-row';
  remove.title = 'Hapus baris';
  remove.setAttribute('aria-label', 'Hapus baris');
  const icon = document.createElement('span');
  icon.className = 'material-symbols-outlined';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = 'close';
  remove.append(icon);
  remove.addEventListener('click', () => {
    row.remove();
    updateHeaderCount();
    if (type === 'param' && !paramRows.children.length) paramRows.append(createEditableRow('param'));
    if (type === 'header' && !requestHeaderRows.children.length) requestHeaderRows.append(createEditableRow('header'));
  });
  actionCell.append(remove);
  row.append(actionCell);
  row.addEventListener('input', updateHeaderCount);
  row.addEventListener('change', updateHeaderCount);
  return row;
}

function updateHeaderCount() {
  const enabledCount = [...requestHeaderRows.querySelectorAll('tr')].filter((row) => {
    const enabled = row.querySelector('input[type="checkbox"]');
    const name = row.querySelectorAll('input[type="text"]')[0];
    return enabled.checked && name.value.trim();
  }).length;
  headerCount.textContent = String(enabledCount);
}

function setActiveTab(tablist, activeId) {
  for (const tab of tablist.querySelectorAll('[role="tab"]')) {
    const active = tab.id === activeId;
    tab.setAttribute('aria-selected', String(active));
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    panel.hidden = !active;
  }
}

function bindTabs(tablist) {
  tablist.addEventListener('click', (event) => {
    const tab = event.target.closest('[role="tab"]');
    if (!tab || tab.disabled || !tablist.contains(tab)) return;
    setActiveTab(tablist, tab.id);
  });
  return {
    activate(id) {
      setActiveTab(tablist, id);
    },
  };
}

function showFeedback(message, type) {
  feedback.textContent = message;
  feedback.className = `apit-feedback apit-feedback-${type}`;
  feedback.hidden = false;
}

function clearFeedback() {
  feedback.textContent = '';
  feedback.hidden = true;
  feedback.className = 'apit-feedback';
}

function resetResponse() {
  responseMeta.hidden = true;
  responseEmpty.hidden = false;
  responseBodyWrap.hidden = true;
  responseHeadersEmpty.hidden = false;
  responseHeadersWrap.hidden = true;
  responseHeaders.replaceChildren();
  responseBody.textContent = '';
}

function updateMethodDisplay() {
  const method = methodSelect.value.toUpperCase();
  document.querySelector('.apit-method-indicator').textContent = method;
  bodyTab.disabled = ['GET', 'HEAD'].includes(method);
  if (bodyTab.disabled && bodyTab.getAttribute('aria-selected') === 'true') {
    requestTabs.activate('req-tab-params');
  }
}

function getRequestUrl(rawUrl) {
  const url = isLoopbackUrl(rawUrl);
  for (const row of paramRows.querySelectorAll('tr')) {
    const [keyInput, valueInput] = row.querySelectorAll('input[type="text"]');
    const active = row.querySelector('input[type="checkbox"]').checked;
    const key = keyInput.value.trim();
    if (!active || (!key && !valueInput.value)) continue;
    if (!key) throw new Error('Parameter yang aktif harus memiliki key.');
    url.searchParams.append(key, valueInput.value);
  }
  return url;
}

function getRequestHeaders() {
  const headers = new Headers();
  for (const row of requestHeaderRows.querySelectorAll('tr')) {
    const [keyInput, valueInput] = row.querySelectorAll('input[type="text"]');
    const active = row.querySelector('input[type="checkbox"]').checked;
    const name = keyInput.value.trim();
    const value = valueInput.value;
    if (!active || (!name && !value)) continue;
    if (!name) throw new Error('Header yang aktif harus memiliki nama.');
    headers.append(name, value);
  }
  return headers;
}

async function readLimitedResponse(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxResponseBytes) {
      await reader.cancel();
      throw new Error('Response melebihi batas 1 MiB dan dihentikan.');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function renderResponse({ response, bodyText, durationMs }) {
  responseMeta.hidden = false;
  responseEmpty.hidden = true;
  responseBodyWrap.hidden = false;
  responseHeadersEmpty.hidden = true;
  responseHeadersWrap.hidden = false;

  const status = document.getElementById('response-status');
  status.textContent = `${response.status} ${response.statusText || ''}`.trim();
  status.className = `apit-status-badge${response.ok ? '' : ' apit-status-badge-error'}`;
  document.getElementById('response-duration').textContent = `${durationMs} ms`;
  document.getElementById('response-size').textContent = `${new TextEncoder().encode(bodyText).byteLength} bytes`;

  let displayBody = bodyText;
  try {
    displayBody = JSON.stringify(JSON.parse(bodyText), null, 2);
  } catch {
    // Keep non-JSON responses as plain text.
  }
  responseBody.textContent = displayBody || '(empty body)';

  responseHeaders.replaceChildren();
  for (const [name, value] of response.headers.entries()) {
    const row = document.createElement('tr');
    const nameCell = document.createElement('td');
    const valueCell = document.createElement('td');
    nameCell.textContent = name;
    valueCell.textContent = value;
    row.append(nameCell, valueCell);
    responseHeaders.append(row);
  }
}

const requestTabs = bindTabs(document.getElementById('request-config-tablist'));
bindTabs(document.getElementById('response-viewer-tablist'));

document.getElementById('add-param').addEventListener('click', () => {
  paramRows.append(createEditableRow('param'));
});

document.getElementById('add-header').addEventListener('click', () => {
  const row = createEditableRow('header');
  requestHeaderRows.append(row);
  row.querySelector('input[type="text"]').focus();
  updateHeaderCount();
});

document.getElementById('reset-request').addEventListener('click', () => {
  form.reset();
  paramRows.replaceChildren(createEditableRow('param'));
  requestHeaderRows.replaceChildren(createEditableRow('header', { key: 'Accept', value: 'application/json' }));
  requestTabs.activate('req-tab-params');
  document.getElementById('response-viewer-tablist').querySelector('#resp-tab-body').click();
  clearFeedback();
  resetResponse();
  updateMethodDisplay();
  updateHeaderCount();
});

methodSelect.addEventListener('change', updateMethodDisplay);

document.getElementById('copy-response').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(responseBody.textContent);
    showFeedback('Response berhasil disalin.', 'success');
  } catch {
    showFeedback('Clipboard tidak tersedia di browser ini.', 'error');
  }
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearFeedback();
  resetResponse();
  submitButton.disabled = true;
  submitButton.querySelector('span:last-child').textContent = 'Mengirim...';

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 15000);
  const method = methodSelect.value.toUpperCase();

  try {
    const url = getRequestUrl(document.getElementById('request-url').value.trim());
    const headers = getRequestHeaders();
    const body = ['GET', 'HEAD'].includes(method) ? undefined : bodyInput.value || undefined;
    if (body && new TextEncoder().encode(body).byteLength > maxRequestBytes) {
      throw new Error('Request body melebihi batas 256 KiB.');
    }

    const started = performance.now();
    const response = await fetch(url, {
      method,
      headers,
      body,
      mode: 'cors',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: controller.signal,
    });
    const bodyText = await readLimitedResponse(response);
    renderResponse({ response, bodyText, durationMs: Math.round(performance.now() - started) });
    showFeedback('Request selesai. Response ditampilkan sebagai teks biasa; script atau HTML tidak dijalankan.', 'success');
  } catch (error) {
    const message = controller.signal.aborted
      ? 'Request dihentikan setelah timeout 15 detik.'
      : error instanceof Error
        ? error.message
        : 'Request gagal.';
    showFeedback(message, 'error');
  } finally {
    window.clearTimeout(timeoutId);
    submitButton.disabled = false;
    submitButton.querySelector('span:last-child').textContent = 'Kirim';
  }
});

paramRows.append(createEditableRow('param'));
requestHeaderRows.append(createEditableRow('header', { key: 'Accept', value: 'application/json' }));
updateMethodDisplay();
updateHeaderCount();
