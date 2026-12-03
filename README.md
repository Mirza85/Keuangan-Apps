# Keuangan Apps

Progressive Web App (PWA) untuk pencatatan keuangan keluarga (2 pengguna) serta manajemen hutang, piutang, dan portofolio kripto dengan backend **Google Apps Script + Google Sheets** dan frontend di **Cloudflare Pages**.

## Struktur Proyek

```text
Keuangan-Apps/
├── backend/
│   └── Code.gs              # REST API Google Apps Script (doGet & doPost)
├── frontend/
│   ├── index.html           # SPA shell (Tailwind CSS + Chart.js + Google Sign-In)
│   ├── style.css            # Styling mobile-first & dark/light mode
│   ├── app.js               # State, autentikasi, kalkulasi UI, grafik, cache lokal
│   ├── manifest.json        # Konfigurasi PWA (install ke Home Screen)
│   ├── sw.js                # Service Worker untuk caching & mode cepat
│   └── icons/               # Ikon PWA (SVG & PNG 192/512)
└── README.md
```

---

## 1. Langkah Deploy Backend (`backend/Code.gs`) ke Google Sheets

1. Buka Google Sheets database Anda yang sudah memiliki 8 tab wajib:
   - `Transaksi` (`ID | Tanggal | Jenis | Oleh | Kategori | Dompet | Tujuan Pemilik | Tujuan Dompet | Nominal | Biaya Admin | Keterangan | Dicatat | Akun | Cek | Pihak`)
   - `Dompet` (`Nama | Pemilik | Saldo Awal | Aktif`)
   - `Piutang` (`ID | Tanggal | Jenis | Nama | Nominal | Oleh | Dompet | Induk | Keterangan | Ubah Saldo | Dicatat | Akun | Terbayar | Sisa | Status`)
   - `Kategori` (`Nama | Jenis | Kelompok`)
   - `Kripto` (`Simbol | Nama | CoinGecko ID | Jumlah | Harga IDR | Diperbarui`)
   - `Config` (`Kunci | Nilai | Keterangan` — berisi `NAMA_1`, `NAMA_2`, `EMAIL_1`, `EMAIL_2`, `DANA_DARURAT`, `TAHUN`, `GOOGLE_CLIENT_ID`)
   - `Pihak` (`Nama | Saldo Awal | Catatan`)
   - `Catatan Migrasi` (tidak diubah aplikasi)
2. Di Google Sheets, klik menu **Extensions** → **Apps Script**.
3. Hapus isi default di `Code.gs`, lalu salin-tempel seluruh isi file [`backend/Code.gs`](backend/Code.gs).
4. *(Opsional)* **Atur `GEMINI_API_KEY` untuk fitur Scan SS/Nota:**
   - Buat API Key gratis di [Google AI Studio](https://aistudio.google.com/apikey).
   - Simpan di Apps Script (**Project Settings** → **Script Properties** → Property `GEMINI_API_KEY`) atau tambahkan baris `GEMINI_API_KEY` di sheet `Config`.
5. *(Opsional)* **Atur `API_SECRET_KEY`** jika ingin validasi tambahan di luar Google Sign-In:
   - Di Apps Script, buka **Project Settings** (ikon roda gigi) → **Script Properties** → **Add script property** dengan Property `API_SECRET_KEY`.
   - Jika dikosongkan (`DEFAULT_API_SECRET = ''`), keamanan tetap dijaga lewat verifikasi token Google Sign-In terhadap `EMAIL_1` / `EMAIL_2`.
6. Klik **Deploy** → **New deployment**:
   - Select type: **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone** *(keamanan tetap dijaga lewat `API_SECRET_KEY` + verifikasi token Google Sign-In / sesi terenkripsi terhadap `EMAIL_1` / `EMAIL_2`)*
7. Klik **Deploy**, izinkan akses spreadsheet & `UrlFetchApp` saat diminta, lalu **salin Web App URL** (`https://script.google.com/macros/s/.../exec`).

> **Catatan:** Setiap kali Anda mengubah kode `Code.gs` di masa depan, pilih **Deploy** → **Manage deployments** → ikon pensil (Edit) → **New version** → **Deploy**. Sesi login tersimpan otomatis di browser (auto-logout jika tidak aktif **7 hari**, dan wajib login ulang maksimal setiap **30 hari**).

---

## 2. Langkah Deploy Frontend (`/frontend`) ke Cloudflare Pages

1. Commit dan push seluruh folder proyek ini ke repositori GitHub `Mirza85/Keuangan-Apps`.
2. Buka **Cloudflare Dashboard** → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
3. Pilih repositori `Mirza85/Keuangan-Apps`.
4. Pada bagian **Build settings**:
   - **Production branch:** `main`
   - **Framework preset:** `None`
   - **Build command:** *(kosongkan)*
   - **Build output directory:** `frontend`
5. Klik **Save and Deploy**. Cloudflare Pages akan memberikan domain `https://<nama-proyek>.pages.dev`.

---

## 3. Konfigurasi Google Cloud OAuth (Penting untuk Google Sign-In)

Agar tombol **Sign in with Google** berjalan di domain Cloudflare Pages Anda:

1. Buka **Google Cloud Console** → **APIs & Services** → **Credentials**.
2. Buka OAuth 2.0 Client ID sesuai `GOOGLE_CLIENT_ID` di sheet `Config`.
3. Pada bagian **Authorized JavaScript origins**, tambahkan URL Cloudflare Pages Anda, misalnya:
   - `https://keuangan-apps.pages.dev`
   - *(Opsional untuk testing lokal)* `http://localhost:8080`
4. Klik **Save**.

---

## 4. Penggunaan Pertama Kali

1. Buka URL aplikasi di browser HP / Desktop.
2. Langsung login menggunakan tombol **Sign in with Google** dengan email yang terdaftar di `EMAIL_1` atau `EMAIL_2`.
3. Untuk meng-install sebagai aplikasi di HP (PWA):
   - **Android (Chrome):** Klik tombol **Install App** di header atau menu Chrome → *Add to Home screen*.
   - **iOS (Safari):** Ketuk ikon *Share* → *Add to Home Screen*.
