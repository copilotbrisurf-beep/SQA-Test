const storageKey = 'qa-sop-runner-environments-v1';
const select = document.getElementById('active-environment');
const rows = document.getElementById('variable-rows');
const feedback = document.getElementById('environment-feedback');
const empty = document.getElementById('environment-empty');
const label = document.getElementById('variable-environment-label');

function loadEnvironments() {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) || '[]');
    return Array.isArray(stored)
      ? stored
          .filter((entry) => entry && typeof entry.name === 'string' && Array.isArray(entry.variables))
          .map((entry) => ({
            name: entry.name,
            variables: entry.variables.filter(
              (variable) =>
                variable &&
                typeof variable.key === 'string' &&
                typeof variable.value === 'string',
            ),
          }))
      : [];
  } catch {
    feedback.textContent = 'Data environment lokal tidak valid dan tidak dapat dibaca.';
    return [];
  }
}

let environments = loadEnvironments();
if (!environments.length) environments = [{ name: 'development', variables: [] }];
let activeName = environments[0].name;
try {
  activeName = localStorage.getItem(`${storageKey}:active`) || activeName;
} catch {
  feedback.textContent = 'Penyimpanan browser tidak dapat dibaca; perubahan hanya sementara.';
}
if (!environments.some((entry) => entry.name === activeName)) activeName = environments[0].name;

function save() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(environments));
    localStorage.setItem(`${storageKey}:active`, activeName);
    feedback.textContent = 'Perubahan disimpan lokal.';
  } catch {
    feedback.textContent = 'Gagal menyimpan: penyimpanan browser tidak tersedia atau penuh.';
  }
}

function activeEnvironment() {
  return environments.find((entry) => entry.name === activeName);
}

function render() {
  select.replaceChildren();
  for (const environment of environments) {
    const option = document.createElement('option');
    option.value = environment.name;
    option.textContent = environment.name;
    select.append(option);
  }
  select.value = activeName;
  const environment = activeEnvironment();
  label.textContent = environment ? `Environment: ${environment.name}` : '';
  rows.replaceChildren();
  const variables = environment?.variables || [];
  empty.classList.toggle('hidden', variables.length > 0);

  variables.forEach((variable, index) => {
    const row = document.createElement('tr');
    const keyCell = document.createElement('td');
    const valueCell = document.createElement('td');
    const typeCell = document.createElement('td');
    const actionCell = document.createElement('td');
    keyCell.className = 'px-gutter-lg py-gutter-sm';
    valueCell.className = 'px-gutter-lg py-gutter-sm';
    typeCell.className = 'px-gutter-lg py-gutter-sm text-body-sm text-light-on-surface-variant';
    actionCell.className = 'px-gutter-lg py-gutter-sm';
    const keyInput = document.createElement('input');
    keyInput.value = variable.key;
    keyInput.maxLength = 128;
    keyInput.className = 'w-full min-w-32 px-2 py-1 rounded border border-light-outline-variant font-mono text-mono-sm';
    keyInput.setAttribute('aria-label', `Key variable ${index + 1}`);
    const valueInput = document.createElement('input');
    valueInput.value = variable.value;
    valueInput.className = 'w-full min-w-48 px-2 py-1 rounded border border-light-outline-variant font-mono text-mono-sm';
    valueInput.setAttribute('aria-label', `Value variable ${variable.key}`);
    keyInput.addEventListener('change', () => {
      const newKey = keyInput.value.trim();
      if (!newKey || variables.some((item, itemIndex) => itemIndex !== index && item.key === newKey)) {
        feedback.textContent = 'Key harus diisi dan tidak boleh duplikat.';
        keyInput.value = variable.key;
        return;
      }
      variable.key = newKey;
      save();
      render();
    });
    valueInput.addEventListener('change', () => {
      variable.value = valueInput.value;
      save();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'inline-flex items-center gap-gutter-xs px-2 py-1 rounded border border-light-error text-light-error font-label text-label-sm';
    remove.textContent = 'Hapus';
    remove.addEventListener('click', () => {
      variables.splice(index, 1);
      save();
      render();
    });
    keyCell.append(keyInput);
    valueCell.append(valueInput);
    typeCell.textContent = 'text';
    actionCell.append(remove);
    row.append(keyCell, valueCell, typeCell, actionCell);
    rows.append(row);
  });
}

select.addEventListener('change', () => {
  activeName = select.value;
  save();
  render();
});

document.getElementById('environment-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = document.getElementById('environment-name');
  const name = input.value.trim();
  if (!name || environments.some((entry) => entry.name.toLowerCase() === name.toLowerCase())) {
    feedback.textContent = 'Nama environment wajib diisi dan tidak boleh duplikat.';
    return;
  }
  environments.push({ name, variables: [] });
  activeName = name;
  input.value = '';
  save();
  render();
});

document.getElementById('delete-environment').addEventListener('click', () => {
  if (environments.length < 2) {
    feedback.textContent = 'Minimal satu environment harus tersedia.';
    return;
  }
  environments = environments.filter((entry) => entry.name !== activeName);
  activeName = environments[0].name;
  save();
  render();
});

document.getElementById('variable-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const keyInput = document.getElementById('variable-key');
  const valueInput = document.getElementById('variable-value');
  const key = keyInput.value.trim();
  const environment = activeEnvironment();
  if (!environment || !key || environment.variables.some((variable) => variable.key === key)) {
    feedback.textContent = 'Key variable wajib diisi dan tidak boleh duplikat.';
    return;
  }
  environment.variables.push({ key, value: valueInput.value });
  keyInput.value = '';
  valueInput.value = '';
  save();
  render();
});

render();
