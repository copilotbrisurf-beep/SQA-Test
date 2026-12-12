# Catatan sumber resmi: autentikasi Confluence

Temuan ini hanya berasal dari dokumentasi resmi Atlassian yang dibaca pada 2026-12-07. Base URL corporate `https://confluence.bri.co.id/` diberikan pengguna; halaman tersebut belum diakses, belum dilakukan login, dan versi/deployment Cloud versus Data Center belum diverifikasi.

## Confluence Data Center

Dokumentasi Atlassian menyatakan OAuth 2.0 provider tersedia pada Confluence Data Center 7.17 atau lebih baru. Flow yang didukung mencakup authorization code dengan PKCE dan authorization code. Aplikasi harus didaftarkan sebagai incoming link oleh admin, dengan scope dan redirect URI; produksi menggunakan HTTPS. Parameter `state` satu kali direkomendasikan untuk CSRF. Endpoint authorization didokumentasikan sebagai `/rest/oauth2/latest/authorize` dan token exchange sebagai `/rest/oauth2/latest/token`. Refresh memakai refresh token; rotasi ini menginvalidasi access token dan refresh token lama sehingga pasangan token baru harus disimpan atomik. Bearer access token digunakan pada REST API Confluence. Scope `READ` meliputi konten yang memang dapat dilihat oleh akun, sedangkan scope `WRITE` menambahkan perubahan konten; pengguna tetap dibatasi oleh permission miliknya.[1]

## Confluence Cloud

Cloud memakai OAuth 2.0 3LO yang didaftarkan pada Developer Console; callback URI harus sama persis dengan app registration. Authorization berjalan ke `https://auth.atlassian.com/authorize`, memakai `state`, `response_type=code`, `prompt=consent`, client ID, dan scope yang sudah diaktifkan untuk API. Code ditukar server-side di `https://auth.atlassian.com/oauth/token`. Untuk mengetahui site yang tersedia, panggil `https://api.atlassian.com/oauth/token/accessible-resources`; API Confluence OAuth 3LO dipanggil lewat `https://api.atlassian.com/ex/confluence/{cloudId}/{api}`. Scope OAuth tidak melampaui permission akun pengguna. OAuth secret/token tidak boleh terekspos di browser.[2] [3]

## Dampak implementasi

- Jangan memilih adapter Cloud atau Data Center hanya dari hostname; kedua jenis provider berbeda dan deployment corporate belum diketahui.
- Sebelum OAuth aktif, pemilik Confluence/IT perlu mengonfirmasi jenis deployment, versi, app registration/incoming link, client ID/secret melalui secret storage lokal, redirect URI, scope minimum, serta kebijakan callback HTTPS/loopback.
- Implementasi tidak menggunakan PAT, password corporate, Basic Auth, atau cookie browser.
- Tidak ada request ke host corporate atau login pada sesi pengembangan ini. Integrasi baru aktif setelah konfigurasi disetujui dan dijalankan pada lingkungan lokal corporate.

## REST API dan scope minimum yang terverifikasi

- Cloud 3LO hanya memberikan refresh token jika scope authorization memuat `offline_access`. Token exchange dan refresh memakai JSON POST ke `https://auth.atlassian.com/oauth/token`; setiap refresh menghasilkan pasangan token baru dan menonaktifkan refresh token lama. Callback URI harus sama persis dengan app registration.[2]
- Data Center PKCE memakai S256 dan code verifier 43–127 karakter; parameter `state` direkomendasikan untuk CSRF. Scope `READ` mencakup halaman dan attachment yang dapat dilihat akun, sedangkan `WRITE` mencakup create/update/delete dan tidak diperlukan untuk Tahap B. Refresh token merotasi access dan refresh token lama, sehingga pasangan baru perlu disimpan atomik. Contoh resmi melakukan token exchange dengan POST berparameter query.[1]
- Cloud v2 `GET /wiki/api/v2/pages/{id}` mendukung `body-format`, menyertakan versi halaman, dan meminta scope granular `read:page:confluence`; akses juga memerlukan permission halaman dan space.[5]
- Cloud v2 `GET /wiki/api/v2/pages/{id}/attachments` mencantumkan lampiran pada halaman dan memerlukan scope `read:attachment:confluence`. Pagination lanjutan diberikan melalui URL pada header `Link`.[8]
- Panduan scope Cloud mencantumkan classic `readonly:content.attachment:confluence` serta granular `read:attachment:confluence` untuk unduhan lampiran. Cloud API v1 menyediakan `GET /wiki/rest/api/content/{id}/child/attachment/{attachmentId}/download`, yang dapat mengembalikan redirect; tujuan redirect harus divalidasi sebelum bearer token dipakai atau isi file diunduh.[6] [7]
- Indeks resmi REST API Data Center memuat grup operasi content, attachments, dan child content. Detail endpoint perlu dicocokkan dengan versi Confluence yang akan dikonfirmasi IT.[4]

## Referensi

[1]: https://developer.atlassian.com/server/confluence/confluence-oauth2-provider-api/ "Confluence OAuth 2.0 provider API"
[5]: https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page/ "Confluence Cloud REST API v2 pages"
[6]: https://developer.atlassian.com/cloud/confluence/scopes-for-oauth-2-3LO-and-forge-apps/ "Confluence Cloud OAuth scopes"
[7]: https://developer.atlassian.com/cloud/confluence/rest/v1/api-group-content---attachments/ "Confluence Cloud REST API attachments"
[8]: https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-attachment/ "Confluence Cloud REST API v2 attachments"
[2]: https://developer.atlassian.com/cloud/confluence/oauth-2-3lo-apps/ "OAuth 2.0 3LO apps for Confluence Cloud"
[3]: https://developer.atlassian.com/cloud/oauth/getting-started/implementing-oauth-3lo/ "Implementing OAuth 2.0 3LO"
[4]: https://developer.atlassian.com/server/confluence/rest/ "Confluence Data Center REST API reference"
