const byId = (id) => document.getElementById(id);

function showAuthMessage(text, isError = false) {
  const box = byId('login-feedback');
  if (!box) return;
  box.textContent = text;
  box.classList.remove(
    'hidden',
    'bg-light-error-container',
    'border-light-error',
    'text-light-on-error-container',
    'bg-light-secondary-container',
    'border-light-secondary',
    'text-light-on-secondary-container',
  );
  if (isError) {
    box.classList.add('bg-light-error-container', 'border-light-error', 'text-light-on-error-container');
  } else {
    box.classList.add('bg-light-secondary-container', 'border-light-secondary', 'text-light-on-secondary-container');
  }
}

function nextTarget() {
  const params = new URLSearchParams(location.search);
  const next = params.get('next') || '/static/home.html';
  if (next === '/database') return next;
  if (next === '/sop' || next === '/static/index.html') return '/static/index.html';
  return '/static/home.html';
}

async function loadSession() {
  try {
    const response = await fetch('/api/auth/session', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    const session = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof session.detail === 'string' ? session.detail : 'Sesi tidak dapat dibaca.');

    const params = new URLSearchParams(location.search);
    const manageRequested = params.get('manage') === '1';

    if (session.authenticated) {
      if (!manageRequested) {
        window.location.replace(nextTarget());
        return;
      }
      byId('auth-title').textContent = 'Pengaturan Akun & Confluence';
      byId('auth-subtitle').textContent = 'Kelola host allowlist dan kredensial keyring Confluence.';
      byId('login-form').hidden = true;
      byId('manage-container').hidden = false;
      const cfg = session.confluence || {};
      byId('session-user-label').textContent = `Masuk sebagai: PN ${session.username || 'operator'}`;
      byId('session-confluence-label').textContent = session.confluence_configured
        ? `Confluence (${cfg.base_url || 'https://confluence.bri.co.id'}): ${session.confluence_account || 'tersimpan'}`
        : 'Confluence keyring: belum dikonfigurasi';
      byId('cfg-base-url').value = cfg.base_url || 'https://confluence.bri.co.id';
      byId('cfg-hosts').value = (cfg.allowed_hosts || ['confluence.bri.co.id']).join(', ');
      byId('cfg-allow-publication').checked = cfg.allow_publication === true;
      return;
    }

    byId('auth-title').textContent = 'Login';
    byId('auth-subtitle').textContent = 'Gunakan Personal Number dan Password Anda untuk akses tools dan keyring Confluence.';
    byId('login-form').hidden = false;
    byId('manage-container').hidden = true;
  } catch (error) {
    byId('login-form').hidden = false;
    showAuthMessage(error instanceof Error ? error.message : 'Gagal memeriksa status sesi.', true);
  }
}

byId('login-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submitButton = byId('btn-login');
  const pn = byId('personal-number').value.trim();
  const pw = byId('password').value;
  if (!pn || !pw) {
    showAuthMessage('Personal Number dan Password wajib diisi.', true);
    return;
  }
  if (submitButton) {
    submitButton.disabled = true;
    submitButton.textContent = 'Memproses...';
  }
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ mode: 'operator', username: pn, password: pw, allow_publication: true }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : 'Login gagal.');
    if (result.session_token && window.sopAuth) {
      window.sopAuth.setToken(result.session_token);
    }
    window.location.replace(nextTarget());
  } catch (error) {
    if (submitButton) {
      submitButton.disabled = false;
      submitButton.textContent = 'Login';
    }
    showAuthMessage(error instanceof Error ? error.message : 'Login gagal.', true);
  }
});

byId('confluence-settings-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const response = await fetch('/api/auth/confluence', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        base_url: byId('cfg-base-url').value.trim(),
        allowed_hosts: byId('cfg-hosts').value.trim(),
        allow_publication: byId('cfg-allow-publication').checked,
        email: byId('cfg-email').value.trim() || null,
        password: byId('cfg-password').value || null,
      }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : 'Pengaturan gagal disimpan.');
    byId('cfg-password').value = '';
    showAuthMessage('Pengaturan Confluence dan kredensial keyring berhasil disimpan.');
    await loadSession();
  } catch (error) {
    showAuthMessage(error instanceof Error ? error.message : 'Pengaturan gagal disimpan.', true);
  }
});

byId('clear-confluence-button')?.addEventListener('click', async () => {
  try {
    const response = await fetch('/api/auth/confluence', { method: 'DELETE', headers: { Accept: 'application/json' } });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : 'Gagal menghapus kredensial.');
    showAuthMessage('Kredensial Confluence dihapus dari OS keyring.');
    await loadSession();
  } catch (error) {
    showAuthMessage(error instanceof Error ? error.message : 'Gagal menghapus kredensial.', true);
  }
});

byId('manage-logout-button')?.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST', headers: { Accept: 'application/json' } });
  window.location.replace('/login');
});

document.querySelectorAll('[data-toggle-password]').forEach((button) => {
  button.addEventListener('click', () => {
    const targetId = button.getAttribute('data-toggle-password');
    const input = targetId ? byId(targetId) : null;
    if (!input) return;
    const isPassword = input.type === 'password';
    input.type = isPassword ? 'text' : 'password';
    button.setAttribute('aria-pressed', isPassword ? 'true' : 'false');
    button.setAttribute('aria-label', isPassword ? 'Sembunyikan password' : 'Tampilkan password');
    const icon = button.querySelector('.material-symbols-outlined');
    if (icon) icon.textContent = isPassword ? 'visibility_off' : 'visibility';
  });
});

loadSession();
