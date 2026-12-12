const modules = {
  'request-builder': {
    title: 'API Test / Request Builder',
    icon: 'send',
    description: 'Ruang kerja untuk menyusun request, variabel, assertion, dan skrip pengujian.',
    status: 'Halaman ini merupakan entry point modul. Pengiriman HTTP request, scripting, dan eksekusi terhadap host jaringan belum diaktifkan.',
  },
  'collection-runner': {
    title: 'Collection Runner',
    icon: 'playlist_play',
    description: 'Konfigurasi dan ringkasan untuk menjalankan rangkaian request.',
    status: 'Halaman ini merupakan entry point modul. Eksekusi batch/paralel, retry, dan pemanggilan endpoint belum diaktifkan.',
  },
  'endpoint-runner': {
    title: 'Endpoint Runner',
    icon: 'route',
    description: 'Ruang kerja untuk meninjau satu endpoint dan dataset baris demi baris.',
    status: 'Halaman ini merupakan entry point modul. Pengiriman request otomatis ke endpoint belum diaktifkan.',
  },
};

const moduleInfo = modules[new URLSearchParams(window.location.search).get('module') || ''];
if (!moduleInfo) {
  window.location.replace('/static/home.html');
} else {
  document.title = `${moduleInfo.title} — QA SOP Runner`;
  document.getElementById('module-title').textContent = moduleInfo.title;
  document.getElementById('module-heading').textContent = moduleInfo.title;
  document.getElementById('module-icon').textContent = moduleInfo.icon;
  document.getElementById('module-description').textContent = moduleInfo.description;
  document.getElementById('module-status').textContent = moduleInfo.status;
}
