# Rencana Implementasi — SOP QA Runner

## Tujuan dan batas produk

Membangun aplikasi web lokal dengan backend Python untuk alur QA database: pengguna memasukkan URL halaman Confluence corporate, sistem mengambil SOP melalui login OAuth resmi (tanpa PAT/password/cookie), mengekstrak dan mengelompokkan query secara deterministik, meminta review dan persetujuan pengguna, lalu menjalankan tahap backup, development, dan rollback pada target database nyata yang dipilih. Setiap tahap memiliki capture before/after, assertion, ChangeSet, dan evidence yang dapat diterbitkan kembali ke Confluence.

Semua nilai bisnis, parameter, record, dan expected state harus berasal dari database nyata yang dipilih. Tidak ada seed bisnis, dummy rows, fixture bisnis sintetis, nilai bisnis hardcoded, atau fallback yang mengarang data. Analisis, klasifikasi, diff, assertion, rendering, dan publikasi menggunakan kode/rules/template deterministik tanpa AI/LLM.

Workspace Webdev ini dipakai untuk mengembangkan dan meninjau source serta Preview UI, bukan sebagai deployment corporate. Tidak ada publish, kredensial corporate, koneksi database nyata, atau token di Sandbox. Host Confluence yang diminta adalah `https://confluence.bri.co.id/`; host tersebut menjadi allowlist default yang persis, tetapi belum diakses atau diuji. Adapter Cloud dan Data Center disediakan sebagai jalur eksplisit; deployment/versi tetap harus dipilih dari konfirmasi IT, bukan ditebak dari hostname. PostgreSQL menjadi engine pertama Tahap C. Produk akhir dijalankan di komputer/jaringan yang memang berwenang mengakses layanan perusahaan.

## Alur dan keputusan implementasi

1. **Source import:** pengguna memasukkan URL Confluence; provider memvalidasi host/space allowlist, mengakses halaman/attachment terpilih setelah corporate OAuth, mem-pin page/attachment version dan hash, lalu mengembalikan blok SQL beserta provenance.
2. **Parse dan review:** parser HTML/XHTML serta SQL AST mengumpulkan statement dan lokasi sumber. Rule set berversi mengelompokkan query ke `backup`, `development`, dan `rollback`. Ambiguitas menjadi `NEEDS_REVIEW`; tidak ada query berjalan sebelum pengguna meninjau target, scope objek/data, assertion, risiko, strategi pemulihan, dan menekan `Run SOP`.
3. **Execution:** backend membentuk plan immutable dan menjalankan step secara urut melalui interface `DatabaseAdapter`. Hanya target profile nyata yang dikonfigurasi dan diotorisasi dapat dipilih. Gagal pre-check/assertion menghentikan tahap berikutnya; statement mutasi dengan outcome commit tak pasti tidak diulang otomatis.
4. **Capture dan change detection:** setiap step mengambil metadata baseline untuk schema scope yang disetujui dan row baseline pada data scope terbatas. Sesudah step, adapter membaca ulang scope yang sama. Change Detector melabeli objek/row `ADDED`, `MODIFIED`, `REMOVED`, atau status `INCOMPLETE`/`ATTRIBUTION_UNCERTAIN`; row diff memerlukan primary/unique key nyata. Tidak ada scan/dump seluruh database sebagai default dan tidak ada klaim kausal tanpa isolation/audit yang mendukungnya.
5. **Evidence/publikasi:** generator merender capture dan `changes.json` tersanitasi, dengan nilai/key sensitif dimasking. Publisher membuat/memperbarui halaman report secara idempoten dan mengunggah artefak yang diizinkan. Hasil lokal tetap ada bila Confluence tidak tersedia.

### Batas MVP dan prasyarat yang belum diberikan

- Konektor menyediakan dua provider Confluence (Cloud dan Data Center) tetapi hanya jalur yang secara eksplisit dikonfigurasi boleh aktif. Sampai deployment/versi dikonfirmasi IT, callback/OAuth dan import tetap nonaktif. Allowlist default hanya host `confluence.bri.co.id`; tidak ada deteksi jenis deployment atau probe jaringan otomatis.
- PostgreSQL adalah engine pertama yang akan dipakai Tahap C. Tahap B hanya membaca Confluence; tidak membuat koneksi ke PostgreSQL dan tidak mengeksekusi SQL.
- OAuth memerlukan app registration, redirect URI, scopes minimum, dan persetujuan administrator corporate. Aplikasi tidak meminta PAT, password corporate, atau memakai ulang cookie sesi Confluence. Client secret serta access/refresh token OAuth harus disimpan server-side di OS keyring/secret store aman dan tersedia di mesin lokal.
- Database profile/secret harus dikonfigurasi di lingkungan lokal oleh pemilik yang berwenang. Jangan meletakkan DSN, password, client secret, token, maupun sampel record dalam source, log, SQLite, fixture, Preview, atau laporan.
- Nama/schema scope, row scope, serta batas diff ditampilkan saat review dan berasal dari SOP, metadata database, atau konfigurasi yang disetujui—bukan nilai bisnis hardcoded.

## Susunan proyek

```text
app/
  main.py                       FastAPI app, route, status/health
  config.py                     local config and allowlist, no committed secrets
  integrations/confluence/
    protocol.py                 provider interface and normalized DTOs
    cloud.py                    Cloud 3LO OAuth and REST provider
    data_center.py              Data Center OAuth 2.0 PKCE and REST provider
    importer.py                 page/attachment retrieval and immutable provenance
    oauth.py                    state/PKCE/callback, server-side token handling
    secrets.py                  OS keyring access and local credential setup
    publisher.py                report page and evidence attachment workflow
  sop/
    html_parser.py              safe XHTML/code-block extraction
    sql_parser.py               dialect-aware AST and statement splitting
    rules.py                    versioned deterministic classifier
    models.py                   imported SOP, review, execution plan models
  database/
    protocol.py                 adapter, metadata and transaction contracts
    registry.py                 allowlisted local target profiles
    adapters/                   engine-specific adapters after engine selection
    change_detector.py          schema and stable-key row ChangeSet
  execution/
    worker.py                   sequential stages, cancellation and recovery
    assertions.py               deterministic assertions over real baseline/results
    models.py                   runs, steps, statement events
  evidence/
    capture.py                  before/after checkpoints
    sanitizer.py                sensitivity redaction and DLP gate
    report.py                   static report template and ChangeSet rendering
  storage/
    repository.py                local run metadata/outbox; no secrets/raw row dumps
  templates/
  static/
  tests/                         parser/rule/diff unit checks without synthetic business rows
```

`plan.md` and `TODO.md` live in project root. Runtime entry point is `uvicorn app.main:app`; FastAPI serves the application UI and local API from one process to minimize deployment complexity. Keep provider/engine code isolated behind protocols. Do not enable a managed Manus database, Redis, Manus account login, or public deployment for this local corporate tool.

## Visual design — review-first audit workbench

Three possible directions (probabilities are tail-sample weights, each below 0.10):

- **Forensic Ledger** — clean evidence-first records, paper-like panels, disciplined provenance markers. Probability: 0.08.
- **Quiet Enterprise** — neutral surfaces, restrained blue-gray palette, conventional dense admin tables. Probability: 0.05.
- **Night Operations Console** — dark full-screen monitoring panels, high contrast and compact telemetry. Probability: 0.03.

**Dipilih: Forensic Ledger.**

- **Design Movement:** editorial audit ledger translated into a modern operations workbench.
- **Core Principles:** show provenance before action; distinguish observed facts from inference; make hazardous transitions explicit; keep every result traceable to a run and step.
- **Color Philosophy:** warm off-white background keeps long review sessions comfortable; ink navy carries primary structure; one cobalt accent marks user action; restrained green/amber/red indicate status without relying on color alone.
- **Layout Paradigm:** vertical run timeline with a source/review pane and a persistent execution scope summary; evidence and diff appear beside the step they describe, not in a detached analytics dashboard.
- **Signature Elements:** source/version/hash ribbon; paired before/after evidence cards with inline text labels; compact monospace provenance and fingerprint chips.
- **Interaction Philosophy:** read-only preview first; explicit target/scope confirmation immediately before mutation; clear stop/recovery state; no hidden auto-run or silent classification.
- **Animation:** short, functional transitions only for step progress and disclosure panels; reduced-motion preference respected; no looping decorative motion.
- **Typography System:** system sans-serif for body/UI, a readable serif only for report-like section headers, and monospace for SQL, IDs, hashes and timestamps. Use clear hierarchy and high contrast.
- **Brand Essence:** “An auditable runner for real database SOPs.” Personality: careful, transparent, dependable.
- **Brand Voice:** concise, factual, non-alarmist. Example lines: “Review source and scope before running.” “Change observed; attribution is not confirmed.”
- **Wordmark & Logo:** custom ledger-page outline with a split before/after spine and a small check notch; not a generic database cylinder.
- **Signature Brand Color:** cobalt blue for the approved action and active source link; statuses always include text labels.

UI has an honest empty state until a user configures an allowed source/target. Do not fabricate run counts, database names, sample SOPs, query results, or business rows to fill the preview. Internal-tool screens need no decorative imagery.

## Implementasi bertahap

**Tahap A — shell dan review UI — COMPLETE.** FastAPI routes, local config surface, empty/disconnected state, URL entry, source/review screens, stage timeline, redaction-safe run/report display. No corporate connection yet.

**Tahap B — konektor Confluence dan import SOP deterministik — IMPLEMENTATION COMPLETE.** Dukungan OAuth terpisah untuk Cloud 3LO dan Data Center authorization code + PKCE; runtime memerlukan deployment eksplisit, allowlist HTTPS, app registration, callback, scope read-only, dan OS keyring. Import read-only untuk halaman serta attachment SQL yang dipilih menghasilkan provenance/version/hash dan snapshot lokal immutable. Parser dan klasifikasi rule-based mengelompokkan query atau menandai `NEEDS_REVIEW`; keputusan review eksplisit disimpan sebagai rekaman immutable yang terkait ke snapshot. Tahap ini tidak menjalankan SQL, mengakses database, atau memublikasikan hasil. Aktivasi/live import corporate tetap memerlukan konfigurasi dan persetujuan IT; Sandbox Preview tetap nonaktif untuk login/import.

**Tahap C — adapter PostgreSQL dan execution worker.** Implement PostgreSQL sebagai engine pertama, dengan target allowlist, sequential backup/development/rollback execution, transaction/recovery behavior, real-data provenance and assertions. No business fixture/seed data.

**Tahap D — before/after ChangeSet and publication.** Catalog and stable-key row diff, incomplete/concurrency attribution states, evidence capture/sanitizer, Confluence report and attachment publisher, idempotency/outbox.

No production connection or publication is enabled without company OAuth registration, approved database profile, security review, and explicit operator setup. No checkpoint is published as a live site unless separately authorized.
