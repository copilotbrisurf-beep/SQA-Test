# TODO — SOP QA Runner

## A. Shell aplikasi lokal dan UI review (Tahap A) — COMPLETE

**Status:** COMPLETE.

**Kriteria hasil:** Aplikasi dijalankan sebagai FastAPI lokal, dengan satu proses yang menyajikan UI dan API. UI menyediakan alur URL sumber → review → target/scope → persetujuan `Run SOP` → timeline backup/development/rollback → evidence/report. Sebelum koneksi corporate dikonfigurasi, UI menampilkan status belum terhubung dan tidak membuat data simulasi. Tidak ada seed database, dummy business rows, contoh SOP eksekutabel, statistik palsu, atau credential corporate. Pengembangan/Preview tidak mempublikasikan aplikasi. Source akhir harus dapat dijalankan pada mesin/jaringan corporate yang mempunyai akses berwenang.

## B. Import SOP dan approval deterministik (Tahap B) — COMPLETE

**Status:** Implementasi Tahap B COMPLETE. Live OAuth/import belum diaktifkan atau diuji karena perlu registrasi OAuth dan konfirmasi environment corporate dari IT.

**Kriteria hasil:** Host Confluence default yang diizinkan adalah `https://confluence.bri.co.id/`, dengan pemeriksaan HTTPS dan kecocokan hostname exact allowlist sebelum request jaringan. Pengguna memasukkan URL halaman corporate dan memilih halaman/attachment yang diizinkan. Aplikasi menyediakan jalur OAuth resmi Confluence Cloud 3LO dan Data Center authorization-code/PKCE, tetapi pengguna harus memilih deployment/versi yang dikonfirmasi IT; tidak boleh menebaknya dari hostname atau melakukan autodetection/probe. OAuth hanya dapat dimulai saat secara eksplisit diaktifkan pada runtime lokal loopback; Sandbox Preview tidak melakukan login atau import corporate.

Akses memakai akun corporate melalui alur consent resmi; aplikasi tidak meminta atau menyimpan PAT, password corporate, atau memakai ulang cookie sesi browser. Implementasi memakai `state` terikat pada browser, PKCE S256 untuk Data Center, callback URI yang didaftarkan, scopes minimum read-only, dan client secret serta access/refresh tokens pada OS keyring/secret store aman. Token tidak dikembalikan ke browser, URL, response error, atau log; refresh token berotasi disimpan sebagai satu pasangan baru.

Konten yang dipilih dibaca tanpa mengeksekusi macro/script. Import read-only menyimpan source page/attachment ID, version, hash, lokasi statement, waktu import, dan snapshot immutable di penyimpanan lokal yang tidak masuk Git. SQL/XHTML diparse secara deterministik dengan parser/rule set berversi, lalu query dikelompokkan ke `backup`, `development`, dan `rollback`; klasifikasi yang tidak tegas/bertentangan diberi `NEEDS_REVIEW`. Preview menampilkan provenance dan query dari sumber asli yang diimpor. Tahap B sendiri tidak membuat koneksi PostgreSQL atau menjalankan SQL; gate Stage C berada pada review, approval, target/scope, dan tindakan `Run SOP` yang terpisah.

Rekaman review menetapkan satu stage untuk setiap statement, ditautkan ke hash snapshot dan hash SQL, disimpan immutable lokal, dan secara eksplisit bukan persetujuan eksekusi. API browser dibatasi loopback/same-origin dan response SOP/review tidak disimpan dalam cache.

## C. Database adapter dan execution worker pada data nyata (Tahap C)

**Status:** Implementasi inti Stage C selesai secara lokal. Belum ada koneksi corporate atau database nyata yang diuji. Capture/report lokal dilanjutkan pada Tahap D.

**Kriteria hasil:** Worker PostgreSQL menerima hanya execution plan yang divalidasi dan disetujui, menghubungkan target melalui profile database nyata yang telah diotorisasi, dan mengeksekusi query SOP secara berurutan pada tahap backup, development, lalu rollback. Tahap selanjutnya hanya berjalan bila assertion wajib tahap sebelumnya lulus. Setiap mutasi mempunyai batas timeout/resource, transaksi/capability yang eksplisit, strategi recovery yang disetujui, event/provenance, cancellation, serta status hasil commit yang tidak pasti; statement mutasi dengan outcome tak pasti tidak diulang otomatis.

Implementasi: profil URI tersimpan di OS keyring dan harus di-allowlist oleh operator; plan lokal immutable mengikat snapshot/review/hash SQL, schema scope, approval, recovery acknowledgment, dan masa berlaku; UI memisahkan persetujuan plan dan konfirmasi eksekusi. Worker memakai transaksi terpisah per stage, timeout statement/lock, advisory lock server-wide, assertion satu boolean `true`, cancellation, journal lokal tanpa SQL/DSN, serta status `OUTCOME_UNKNOWN` untuk hasil commit yang tidak pasti. Scope mengatur `search_path`; privilege database tetap harus membatasi schema secara nyata. Test hanya memakai fake adapter dan tidak menghubungi target database.

Seluruh nilai bisnis, bind parameter, expected state, record, dan sampel berasal dari database nyata yang dipilih atau snapshot konsisten yang bersumber dari database nyata. Tidak boleh ada data bisnis dummy, fixture sintetis, nilai bisnis hardcoded, expected value bisnis yang dikarang, ataupun fallback yang membuat nilai pengganti. Parser/rule/assertion/worker/report tidak memakai AI/LLM. Engine database pertama adalah PostgreSQL. Jalur Confluence Cloud atau Data Center dipilih eksplisit dari lingkungan corporate yang dikonfirmasi IT.

## D. Capture before/after, ChangeSet, dan evidence (Tahap D) — COMPLETE (local)

**Status:** COMPLETE untuk evidence lokal. Tidak ada koneksi database nyata yang dilakukan saat pengembangan/pengujian; seluruh adapter dan collector diuji dengan fake connection/collector.

**Implementasi:** Tiap stage memakai transaksi `REPEATABLE READ`, checkpoint metadata before/after, provenance run/plan/snapshot/hash SQL, hasil assertion, dan status commit/rollback. Metadata katalog meliputi relasi, kolom, index, constraint, routine, dan unique key. Operator dapat menambahkan hingga 20 SELECT capture yang disetujui untuk setiap stage. Query dibatasi ke schema scope, satu SELECT tanpa `INTO`/row lock, parameter positional, primary/unique key yang ditemukan pada catalog, EXPLAIN yang merujuk tabel target, dan tanpa sequential scan pada schema scope. Hasil dibatasi 250 row, 64 kolom, 2 MiB data per query, serta 20 MiB per berkas evidence.

Nilai row/bind parameter tidak disimpan; row dan kolom hanya diwakili HMAC fingerprint per run. Capture row yang tidak dikonfigurasi ditandai `INCOMPLETE`; diff tanpa bukti tidak mengklaim `UNCHANGED`. Perubahan yang diamati pada stage rollback/hasil commit tak pasti diberi `OBSERVED_DURING_RUN` atau `ATTRIBUTION_UNCERTAIN`. Evidence dan ChangeSet JSON tersanitasi disimpan lokal, tersedia melalui endpoint loopback dan UI, serta dapat diunduh. Test tidak menghubungi PostgreSQL nyata.

Catatan batasan: karena query capture wajib operator-approved dan ber-key unik, row diff tidak otomatis menyapu semua tabel atau row. Capture/query gagal sebelum commit akan menghentikan dan me-rollback stage; publikasi Confluence tidak termasuk bagian lokal ini.

**Kriteria hasil:** Untuk setiap tahap backup, development, dan rollback, sistem merekam kondisi before dan after yang ditautkan ke run ID, step ID, assertion, timestamp, provenance, hash sumber/query, dan status. Sebelum/ sesudah tahap, metadata catalog dibandingkan untuk mendeteksi tabel/routine/stored procedure, kolom, index, serta constraint yang ditambah, diubah, atau dihapus. Data row dibandingkan sebagai `ROW_ADDED`, `ROW_REMOVED`, dan `ROW_MODIFIED` hanya menggunakan primary key/unique key stabil yang benar-benar ditemukan di metadata database dan scope objek/record yang disetujui.

Tiap pasangan before/after menghasilkan ringkasan perubahan dan ChangeSet JSON tersanitasi. Status teks mencakup `ADDED`, `MODIFIED`, `REMOVED`, `UNCHANGED`, `INCOMPLETE`, dan `ATTRIBUTION_UNCERTAIN`; warna bukan satu-satunya indikator. Tanpa key stabil, scope yang tidak terbaca, batas diff yang terlampaui, atau metadata/state yang tidak konsisten, report menyatakan diff tidak tersedia/tidak lengkap dan tidak mengklaim “tidak ada perubahan”. Tidak ada full database/table scan atau dump row sebagai default.

Run mutasi pada target yang sama diserialisasi. Perubahan antar-checkpoint yang bisa berasal dari proses lain diberi `OBSERVED_DURING_RUN`/`ATTRIBUTION_UNCERTAIN`; perubahan hanya diatribusikan ke SOP jika transaction/snapshot isolation atau audit/CDC memberi bukti memadai. Key dan nilai sensitif disamarkan; default report menampilkan jumlah perubahan, referensi/fingerprint aman, serta nama kolom yang berubah, bukan nilai row mentah. Screenshot adalah evidence pendukung; assertion terstruktur dan provenance merupakan bukti utama.

## E. Report dan publikasi Confluence (Tahap E) — COMPLETE (local)

**Status:** COMPLETE untuk implementasi lokal (report JSON/Markdown tersanitasi, sanitizer DLP/struktural, publisher Confluence idempoten dengan marker `run_id`, kontrol UI, serta unit/API test menggunakan mock client). Publikasi live ke Confluence corporate tetap nonaktif secara default (`SOPRUNNER_ALLOW_CONFLUENCE_PUBLICATION=1` dan persetujuan lokasi tujuan/kredensial corporate diperlukan saat dijalankan pada jaringan corporate).

**Implementasi:** Report lokal tersanitasi memuat sumber SOP (page/attachment ID, versi, hash, rule set), target database aman (`profile_id`, `schema_scope`), status run dan status publikasi terpisah, kebijakan recovery (`transaction_policy`, `recovery_strategy`, `recovery_acknowledged`), hasil step/assertion, ringkasan perubahan metadata/baris, batasan diff/attribution, serta nama dan SHA-256 artifact; tersedia melalui endpoint loopback `/api/execution/runs/{run_id}/report`, `/report.md`, dan UI.

Publisher hanya menulis ke halaman tujuan yang dipilih operator pada `https://confluence.bri.co.id/` (atau host allowlist eksplisit), menyisipkan/memperbarui blok marker `<!-- soprunner-run-report:BEGIN/END {run_id} -->` secara idempoten, melampirkan capture `before`/`after` dan ChangeSet JSON setiap tahap serta `report.md`, memeriksa konflik versi sebelum menulis agar suntingan manusia tidak tertimpa diam-diam, menjalankan sanitizer pada report, lampiran tahap, Markdown, dan XHTML, serta menjaga evidence dan report lokal tetap utuh bila publikasi Confluence gagal.
