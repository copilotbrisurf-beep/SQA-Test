const leftInput = document.getElementById('json-left');
const rightInput = document.getElementById('json-right');
const results = document.getElementById('diff-results');
const errorOutput = document.getElementById('compare-error');
const countOutputs = {
  total: document.getElementById('summary-total'),
  added: document.getElementById('summary-added'),
  removed: document.getElementById('summary-removed'),
  changed: document.getElementById('summary-changed'),
};

function flatten(value, prefix = '$', output = new Map()) {
  if (value !== null && typeof value === 'object') {
    const keys = Array.isArray(value) ? value.map((_entry, index) => String(index)) : Object.keys(value);
    if (!keys.length) output.set(prefix, Array.isArray(value) ? '[]' : '{}');
    for (const key of keys) {
      const path = Array.isArray(value) ? `${prefix}[${key}]` : `${prefix}[${JSON.stringify(key)}]`;
      flatten(value[key], path, output);
    }
  } else {
    output.set(prefix, JSON.stringify(value));
  }
  return output;
}

function setSummary(diffs) {
  const added = diffs.filter((diff) => diff.kind === 'added').length;
  const removed = diffs.filter((diff) => diff.kind === 'removed').length;
  const changed = diffs.filter((diff) => diff.kind === 'changed').length;
  countOutputs.total.textContent = `${diffs.length} Perbedaan`;
  countOutputs.added.textContent = `+${added} Ditambahkan`;
  countOutputs.removed.textContent = `-${removed} Dihapus`;
  countOutputs.changed.textContent = `~${changed} Diubah`;
}

function compareJson() {
  errorOutput.classList.add('hidden');
  let left;
  let right;
  try {
    left = JSON.parse(leftInput.value || '{}');
    right = JSON.parse(rightInput.value || '{}');
  } catch (error) {
    errorOutput.textContent = `JSON tidak valid: ${error instanceof Error ? error.message : 'Format tidak dapat dibaca.'}`;
    errorOutput.classList.remove('hidden');
    results.replaceChildren();
    setSummary([]);
    return;
  }

  const leftValues = flatten(left);
  const rightValues = flatten(right);
  const paths = new Set([...leftValues.keys(), ...rightValues.keys()]);
  const diffs = [];
  for (const path of paths) {
    if (!leftValues.has(path)) diffs.push({ path, kind: 'added', left: '—', right: rightValues.get(path) });
    else if (!rightValues.has(path)) diffs.push({ path, kind: 'removed', left: leftValues.get(path), right: '—' });
    else if (leftValues.get(path) !== rightValues.get(path)) {
      diffs.push({ path, kind: 'changed', left: leftValues.get(path), right: rightValues.get(path) });
    }
  }
  setSummary(diffs);
  results.replaceChildren();
  if (!diffs.length) {
    const identical = document.createElement('p');
    identical.className = 'col-span-full p-gutter-md rounded border border-light-outline-variant bg-light-surface-container-low text-body-sm';
    identical.textContent = 'Kedua JSON identik, tidak ada perbedaan ditemukan.';
    results.append(identical);
    return;
  }

  for (const diff of diffs) {
    const card = document.createElement('article');
    card.className = 'p-gutter-md rounded border border-light-outline-variant bg-light-surface flex flex-col gap-gutter-xs min-w-0';
    const path = document.createElement('code');
    path.className = 'font-mono text-mono-sm text-light-primary break-all';
    path.textContent = diff.path;
    const kind = document.createElement('span');
    kind.className = 'font-label text-label-sm';
    kind.textContent = diff.kind === 'added' ? 'Ditambahkan' : diff.kind === 'removed' ? 'Dihapus' : 'Diubah';
    const leftValue = document.createElement('pre');
    leftValue.className = 'p-gutter-sm rounded bg-light-error-container text-light-on-error-container font-mono text-mono-sm whitespace-pre-wrap break-all';
    leftValue.textContent = `Kiri: ${diff.left}`;
    const rightValue = document.createElement('pre');
    rightValue.className = 'p-gutter-sm rounded bg-light-secondary-container text-light-on-secondary-container font-mono text-mono-sm whitespace-pre-wrap break-all';
    rightValue.textContent = `Kanan: ${diff.right}`;
    card.append(path, kind, leftValue, rightValue);
    results.append(card);
  }
}

document.getElementById('btn-compare').addEventListener('click', compareJson);
document.getElementById('btn-format').addEventListener('click', () => {
  try {
    leftInput.value = JSON.stringify(JSON.parse(leftInput.value || '{}'), null, 2);
    rightInput.value = JSON.stringify(JSON.parse(rightInput.value || '{}'), null, 2);
    errorOutput.classList.add('hidden');
  } catch (error) {
    errorOutput.textContent = `JSON tidak valid: ${error instanceof Error ? error.message : 'Format tidak dapat dibaca.'}`;
    errorOutput.classList.remove('hidden');
  }
});
