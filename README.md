# simakademik-docs

Cloudflare Worker untuk **Portal Panduan SIM Akademik IAIN Parepare** (`https://akademik.sisfo.iainpare.ac.id`).

Worker ini mengambil dokumentasi resmi dari [Pusat Bantuan SEVIMA Platform](https://knowledge.sevima.com/a-modul-akademik/) secara dinamis, lalu menyajikannya sebagai JSON untuk embed code di website Odoo.

## Kenapa perlu Worker?

- Browser tidak bisa mengambil data langsung dari `knowledge.sevima.com` karena diblokir **CORS**.
- Situs sumber dibangun dengan Next.js; data tiap halaman tersimpan di `<script id="__NEXT_DATA__">`. Worker membaca JSON itu, merapikannya, dan membersihkan HTML artikel.
- Hasil disimpan di **cache edge** (6–24 jam) dengan cadangan *stale* hingga 30 hari bila sumber sedang down.

## Endpoint

| Endpoint | Isi |
|---|---|
| `GET /api/health` | Status Worker dan daftar topik |
| `GET /api/index` | Semua topik yang diizinkan + daftar judul artikel |
| `GET /api/topic/:slug` | Satu topik beserta artikelnya |
| `GET /api/article/:slug` | Isi artikel (HTML sudah dibersihkan), prev/next, tautan sumber |
| `GET /api/search?q=kata` | Pencarian judul artikel |

Hanya artikel dari topik di variabel `TOPICS` yang dilayani, sehingga Worker tidak bisa dipakai sebagai proxy umum.

## Deploy

### Lewat dashboard (tanpa instalasi)
1. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Import a repository** → pilih repo ini.
2. Build command kosongkan; Cloudflare membaca `wrangler.toml`.
3. Setelah deploy, catat URL-nya, mis. `https://simakademik-docs.<akun>.workers.dev`.

### Lewat Wrangler CLI
```bash
npm install -g wrangler
wrangler login
wrangler deploy
```

## Konfigurasi

Variabel di `wrangler.toml` (atau Settings → Variables di dashboard):

| Variabel | Fungsi |
|---|---|
| `TOPICS` | Slug topik knowledge.sevima.com yang ditampilkan, dipisah koma |
| `ALLOWED_ORIGINS` | Domain yang boleh memanggil Worker (CORS), dipisah koma |

## Hubungkan ke website Odoo

Pada embed code **navbar**, isi `window.SAK_CONFIG.api` dengan URL Worker:

```js
window.SAK_CONFIG = { api: 'https://simakademik-docs.<akun>.workers.dev', ... };
```

## Uji cepat

```
https://simakademik-docs.<akun>.workers.dev/api/health
https://simakademik-docs.<akun>.workers.dev/api/index
https://simakademik-docs.<akun>.workers.dev/api/article/setting-kalender-akademik
```

## Catatan hak cipta

Isi panduan adalah milik SEVIMA dan ditampilkan dengan atribusi serta tautan ke artikel aslinya. Struktur halaman sumber dapat berubah sewaktu-waktu; bila `__NEXT_DATA__` tidak ditemukan, endpoint akan mengembalikan error 502 dan memakai cache cadangan bila tersedia.
