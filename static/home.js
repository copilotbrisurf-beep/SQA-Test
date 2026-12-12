const operatorLabel = document.getElementById('operator-pn-label');

async function loadHomeSession() {
  try {
    const response = await fetch('/api/auth/session', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    const session = await response.json().catch(() => ({}));
    if (!response.ok || session.authenticated !== true) {
      window.location.replace('/login');
      return;
    }
    if (operatorLabel) operatorLabel.textContent = `PN ${session.username || 'lokal'}`;
  } catch {
    window.location.replace('/login');
  }
}

document.getElementById('logout-button')?.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST', headers: { Accept: 'application/json' } });
  window.location.replace('/login');
});

loadHomeSession();
