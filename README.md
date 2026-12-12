# SOP QA Runner

Aplikasi lokal-first FastAPI untuk mengimpor SOP Confluence secara read-only, meninjau SQL, dan menjalankan SOP PostgreSQL melalui plan serta persetujuan eksplisit. Implementasi Stage C tersedia untuk setup lokal; sesi ini tidak menghubungi database BRI atau target corporate.

## Jalankan lokal

Gunakan Python 3.12 atau lebih baru:

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
python -m pip install -e ".[test]"
uvicorn app.main:app --host 127.0.0.1 --port 3000 --no-access-log
```

Buka `http://127.0.0.1:3000`. Jalankan tes deterministik dengan `python -m pytest -q`. Jangan aktifkan access log pada OAuth callback karena authorization code dan state dikirim oleh provider sebagai parameter callback.

Di Windows PowerShell, gunakan `.venv\Scripts\Activate.ps1` setelah membuat virtual environment dengan `py -3.12 -m venv .venv`; perintah install dan `uvicorn` di atas tetap sama setelah aktivasi.

## Konfigurasi OAuth corporate

Tidak ada PAT, password, atau cookie sesi Confluence yang digunakan. IT perlu mengonfirmasi deployment (`cloud` atau `data_center`), versi Data Center bila sesuai, membuat OAuth app, menentukan Client ID, callback URL, dan scope read-only yang diizinkan. OAuth sengaja nonaktif secara default dan hanya dapat aktif ketika runtime lokal loopback, secure OS keyring, allowlist host, konfigurasi deployment dan callback valid tersedia. Jangan aktifkan atau mencoba koneksi dari Sandbox/Preview. Tidak ada permintaan jaringan atau login corporate dalam tes.

Contoh environment lokal yang dikelola operator: `SOPRUNNER_CONFLUENCE_DEPLOYMENT`, `SOPRUNNER_CONFLUENCE_CLIENT_ID`, `SOPRUNNER_CONFLUENCE_REDIRECT_URI`, dan `SOPRUNNER_ALLOW_CORPORATE_OAUTH=1`. Cloud hanya menerima scope `read:page:confluence`, `read:attachment:confluence`, dan `offline_access`; Data Center hanya menerima scope `READ`. Untuk Data Center, tambahkan `SOPRUNNER_CONFLUENCE_DATA_CENTER_VERSION` hanya setelah IT mengonfirmasi versi; versi di bawah 7.17 tidak diaktifkan. Host default adalah `https://confluence.bri.co.id`; nilai lain harus ditambahkan secara eksplisit ke allowlist.

Setelah OAuth app/incoming link, callback URI, scope, dan Client ID disiapkan IT, masukkan client secret secara interaktif ke keyring OS dengan `python -m app.integrations.confluence.secrets set-client-secret`. Hapus token lokal lewat tombol **Hapus sesi lokal**; tindakan ini menghapus token dari keyring perangkat, bukan mencabut consent/token pada Atlassian. Jangan taruh rahasia atau token di file proyek, Git, log, atau Preview. Token disimpan melalui OS keyring; snapshot SOP dan review disimpan lokal dan dikecualikan dari Git.

## Status Tahap B — implementasi selesai

Tahap B menyediakan OAuth lokal untuk Cloud/Data Center yang dipilih eksplisit, import halaman/attachment read-only, snapshot immutable, parser/klasifikasi deterministik, dan penyimpanan keputusan review lokal. Aktivasi live tetap menunggu app registration dan konfirmasi konfigurasi dari IT; sesi pengembangan ini tidak menghubungi Confluence corporate.

- Impor halaman/attachment adalah read-only; parsing tidak pernah menjalankan SQL. Review pengguna wajib dan klasifikasi ambigu ditandai.
- Hasil review tahap backup/development/rollback disimpan sebagai rekaman lokal immutable yang ditautkan ke hash snapshot dan statement; review bukan persetujuan eksekusi.
- Semua endpoint yang mengembalikan SOP/review memakai cache-control `no-store` dan dibatasi ke loopback; perubahan via browser menolak request cross-origin.
- Tidak ada data bisnis dummy, fixture bisnis, seed, atau nilai bisnis hardcoded. Pengujian hanya memakai teks parser dan mock lokal tanpa request ke BRI.
- Eksekusi SQL berada di Stage C dan membutuhkan review, profil PostgreSQL allowlisted, plan immutable, serta konfirmasi `Run SOP` yang terpisah. Capture before/after dan report lokal ada di Stage D; publikasi Confluence belum diaktifkan.
- Jangan membagikan snapshot atau data corporate tanpa izin; direktori `.local-data/` tidak masuk Git.

## Status Tahap C — worker PostgreSQL lokal

Worker PostgreSQL dan UI run tersedia secara lokal. Tidak ada koneksi database nyata yang dilakukan saat pengembangan atau pengujian; seluruh test worker memakai adapter palsu. Run hanya dapat dimulai di runtime loopback setelah review tersimpan, semua stage memiliki assertion, profil diizinkan operator, dan pengguna mengonfirmasi plan lalu eksekusi secara terpisah.

Sebelum setup:

1. Gunakan role PostgreSQL khusus dengan hak akses minimum yang secara nyata membatasi schema dan objek yang boleh dibaca/diubah. Field schema scope mengatur `search_path`, tetapi bukan pengganti `GRANT`/privilege PostgreSQL.
2. Tentukan allowlist profile ID pada runtime lokal, kemudian simpan URI secara interaktif ke OS keyring. Jangan menaruh URI di command line, file konfigurasi, issue, atau chat:

   ```powershell
   $env:SOPRUNNER_DB_ALLOWED_PROFILE_IDS = "qa-local"
   python -m app.database.profiles add qa-local --label "QA PostgreSQL"
   ```

   URI remote wajib memakai `sslmode=verify-full`; multi-host URI ditolak. Profile ID harus tetap masuk `SOPRUNNER_DB_ALLOWED_PROFILE_IDS` saat aplikasi berjalan. Hapus profil lewat `python -m app.database.profiles remove qa-local`.
3. Simpan review dengan satu SELECT assertion di akhir setiap stage backup, development, dan rollback. Assertion lulus hanya jika hasilnya tepat satu baris, satu kolom, dan nilai boolean `true`.
4. Setujui plan dan jalankan hanya setelah memastikan target, statement, schema scope, dan dampak transaksi. Plan hanya dapat dipakai sekali. Tiap stage adalah transaksi tersendiri; kegagalan/assertion gagal me-rollback stage tersebut dan menghentikan run. Stage sebelumnya yang sudah commit tidak otomatis di-rollback.

Timeout statement 30 detik dan lock wait 10 detik diberlakukan. Advisory lock PostgreSQL menserialisasi run Stage C pada server yang sama. Run tersimpan sebagai journal lokal tanpa SQL atau DSN. Bila hasil commit tidak dapat dipastikan, status menjadi `OUTCOME_UNKNOWN` dan worker tidak mencoba ulang. Cancellation menghentikan query aktif bila driver dapat menyampaikannya, atau menghentikan run di batas aman; stage yang sudah commit tetap tidak otomatis dibatalkan.

## Status Tahap D — capture dan report lokal

Setiap stage dijalankan dalam transaksi `REPEATABLE READ`. Evidence lokal mencatat waktu/checkpoint before dan after, metadata schema scope (relasi, kolom, index, constraint, routine, dan unique key), hash sumber/statement, assertion, status commit/rollback, serta diff tersanitasi. Row capture hanya dijalankan untuk SELECT yang disetujui operator, schema/table dalam scope, dan kolom key yang diverifikasi sebagai primary/unique key. Query diperiksa dengan `EXPLAIN`; sequential scan pada schema scope dan beberapa fungsi PostgreSQL yang dikenal memiliki efek samping ditolak. Penolakan fungsi bukan pengganti review query: jangan gunakan fungsi/operator kustom ber-side-effect dan selalu batasi privilege role DB. Nilai row dan bind parameters tidak disimpan; evidence hanya berisi HMAC fingerprint serta nama kolom yang berubah. Parameter disimpan sementara di memori runtime, maksimal 60 menit, dan dihapus setelah run atau saat runtime dimatikan.

Capture dibatasi hingga 250 row, 64 kolom, 2 MiB data terpilih per query, dan 20 MiB per berkas evidence. Batas atau masalah capture menghentikan stage sebelum commit dan status menjadi tidak lengkap; tidak ada klaim “tidak berubah” bila capture tidak lengkap. Tanpa query row yang disetujui, perbandingan metadata tetap tersedia dan row diff ditandai `INCOMPLETE`. Evidence tersimpan lokal di folder data aplikasi, dapat dilihat pada UI dan diunduh sebagai JSON; endpoint evidence hanya untuk loopback dan respons API tidak di-cache.

Publikasi report/evidence ke Confluence nonaktif secara default. Kegagalan capture sebelum commit me-rollback stage tersebut; kegagalan persistensi evidence setelah commit akan menghentikan run tanpa mengulang stage yang sudah commit. Status hasil commit yang tidak pasti tetap `OUTCOME_UNKNOWN` dan tidak diulang otomatis. Jangan mengaktifkan profil corporate sebelum operator/IT menyetujui target, role, akses jaringan, dan prosedur recovery.

## Status Tahap E — report dan publikasi Confluence

Report tersanitasi tersedia melalui UI serta endpoint loopback `GET /api/execution/runs/{run_id}/report` (JSON) dan `GET /api/execution/runs/{run_id}/report.md` (Markdown). Report memuat provenance sumber SOP, target database yang aman ditampilkan, status run dan status publikasi terpisah, kebijakan recovery, hasil assertion, ringkasan perubahan, batasan diff/attribution, serta nama dan SHA-256 artifact.

Publikasi ke Confluence (`POST /api/execution/runs/{run_id}/publication`) tetap dinonaktifkan sampai operator secara eksplisit mengaktifkan `SOPRUNNER_ALLOW_CONFLUENCE_PUBLICATION=1`, mengonfigurasi kredensial OS keyring (`python -m app.integrations.confluence.secrets set-credentials`), memasukkan URL halaman tujuan pada host allowlist, dan menyetujui konfirmasi publikasi per run. Publisher memperbarui blok bertanda `run_id` secara idempoten, melampirkan capture `before`/`after` serta ChangeSet JSON per tahap dan `report.md`, memblokir konten yang melanggar sanitizer/DLP, menolak menimpa perubahan versi halaman manusia, dan tetap mempertahankan evidence serta report lokal bila publikasi gagal.
