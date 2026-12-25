<div align="center">
  <img src="build/icon.png" alt="Icarus DM Logo" width="76" height="76" />
  <h1>Icarus DM</h1>
  <p>
    <strong>High-speed multi-connection desktop download manager untuk file besar &amp; direct link</strong><br />
    Dilengkapi <em>dynamic segment splitting</em> ala IDM, integrasi ekstensi Chrome Manifest V3, verifikasi SHA-256, dan System Tray.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-1.6.0-f59e0b?style=flat-square" alt="Version 1.6.0" />
    <img src="https://img.shields.io/badge/platform-Windows%20x64-0ea5e9?style=flat-square" alt="Windows x64" />
    <img src="https://img.shields.io/badge/Electron-35-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 35" />
    <img src="https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js" />
    <img src="https://img.shields.io/badge/Chrome%20Extension-Manifest%20V3-4285F4?style=flat-square&logo=googlechrome&logoColor=white" alt="Chrome MV3" />
  </p>

  <p>
    <a href="#-preview-antarmuka">Preview</a> •
    <a href="#-fitur-utama">Fitur Utama</a> •
    <a href="#%EF%B8%8F-arsitektur-sistem">Arsitektur</a> •
    <a href="#-instalasi--cara-pakai">Instalasi</a> •
    <a href="#-ekstensi-chrome--edge">Ekstensi Chrome</a> •
    <a href="#%EF%B8%8F-pengembangan--build">Pengembangan</a>
  </p>
</div>

---

## 📸 Preview Antarmuka

### Dashboard Utama & Peta Segmen Paralel (Real-Time)
Pantau seluruh antrean unduhan, grafik kecepatan *real-time*, serta progres tiap segmen koneksi secara langsung di panel inspektor bawah—lengkap dengan pengatur batas kecepatan per file dan verifikasi **SHA-256**.

<p align="center">
  <img src="docs/screenshots/main-dashboard.png" alt="Icarus DM Main Dashboard" width="100%" />
</p>

### Tambah Unduhan & Batch Download
<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Tambah URL (Auto-Category &amp; Disk Space Guard)</strong><br />
      <sub>Otomatis memeriksa ukuran file, dukungan multi-koneksi, mengelompokkan subfolder kategori, mengingat path, dan mengecek sisa kapasitas drive.</sub><br /><br />
      <img src="docs/screenshots/add-download-modal.png" alt="Modal Tambah Unduhan Baru" width="100%" />
    </td>
    <td width="50%" valign="top">
      <strong>Batch Download (Multi-URL &amp; Impor .txt)</strong><br />
      <sub>Tempel puluhan link sekaligus atau impor file <code>.txt</code>—URL otomatis diekstrak, duplikat dibuang, dan langsung masuk antrean.</sub><br /><br />
      <img src="docs/screenshots/batch-download-modal.png" alt="Modal Batch Download" width="100%" />
    </td>
  </tr>
</table>

### Integrasi Ekstensi Browser (Chrome / Edge — Manifest V3)
<table>
  <tr>
    <td width="300" align="center" valign="top">
      <img src="docs/screenshots/chrome-extension.png" alt="Icarus DM Chrome Extension Popup" width="280" />
    </td>
    <td valign="middle">
      <ul>
        <li><strong>Tangkap Unduhan Otomatis:</strong> Mengintersep unduhan via <code>onDeterminingFilename</code> sehingga langsung mendapat URL final setelah redirect, nama file asli, ukuran file, serta <strong>Cookie &amp; Referer</strong> sesi login.</li>
        <li><strong>Fallback Aman:</strong> Jika aplikasi desktop Icarus DM sedang tidak aktif, ekstensi otomatis membiarkan browser mengunduh normal tanpa error.</li>
        <li><strong>Menu Klik Kanan:</strong> Klik kanan pada link atau media apa saja lalu pilih <strong>Unduh dengan Icarus DM</strong>.</li>
        <li><strong>Kontrol Fleksibel:</strong> Atur ukuran file minimal (<code>0 / 1 / 5 / 10 / 50 MB</code>), mode konfirmasi vs unduh langsung, dan daftar domain pengecualian.</li>
        <li><strong>Refresh Link Kedaluwarsa Seamless:</strong> Saat dialog <em>Ganti link</em> terbuka di desktop, cukup klik ulang tombol Download di Chrome—link &amp; cookie baru langsung terisi otomatis!</li>
      </ul>
    </td>
  </tr>
</table>

---

## ✨ Fitur Utama

### ⚡ Performa & Keandalan Engine
* **Multi-Connection Segmented Download (1–32 koneksi):** Memecah file menggunakan HTTP `Range` dengan **adaptive double-buffering** (ping-pong buffer maks 96 MB total) dan penulisan paralel `writev()` di **16 thread I/O (`UV_THREADPOOL_SIZE=16`)** langsung ke *offset* file `.icarus`—mendukung HTTP Keep-Alive + `TCP_NODELAY`, bebas *merge* lambat, dan hemat RAM.
* **Dynamic Segment Splitting + Proactive Slow-Segment Rescue:** Memecah sisa segmen koneksi lambat saat worker lain selesai, serta mendeteksi koneksi yang macet di *CDN edge* lambat di tengah jalan untuk disambung ulang secara konservatif (aman dari *rate-limit*).
* **Pause & Resume Lintas Sesi:** Progres per segmen disimpan otomatis ke disk (`downloads.json`) sehingga aman jika aplikasi ditutup atau PC dimatikan.
* **Auto-Retry Exponential Backoff:** Menyambung ulang segmen secara otomatis ketika koneksi terputus atau *stall* di tengah jalan.
* **Pembatas Kecepatan (*Token-Bucket Limiter*):** Batasi kecepatan secara global maupun khusus per file.

### 🛡️ Penyelamat File Besar & Multi-Part
* **Refresh Link Kedaluwarsa (*Update Download Address*):** Ganti link dan cookie yang *expired* tanpa mengulang dari 0%, lengkap dengan validasi kecocokan ukuran file dan dukungan `Range`.
* **Batch Download:** Tempel banyak URL sekaligus atau impor file `.txt`/`.lst` dengan ekstraksi otomatis dan deduplikasi.
* **Disk Space Guard:** Cek kapasitas drive tujuan secara *live* (memperhitungkan antrean aktif di drive yang sama) serta pengaman di level engine sebelum pre-alokasi file.
* **Verifikasi Integritas SHA-256:** Hitung dan cocokkan hash SHA-256 secara streaming (aman untuk file multi-GB).

### 🖥️ Produktivitas Desktop
* **Kategori Folder Otomatis (ala IDM):** Otomatis mengarahkan unduhan ke subfolder `Arsip`, `Program`, `Video`, `Musik`, `Dokumen`, atau `Dataset` (dapat dikustomisasi di Pengaturan).
* **Ingat Path Ini:** Centang sekali saat mengunduh banyak file *multi-part* ke folder khusus—mengesampingkan kategori otomatis sampai dilepas kembali ke folder default.
* **System Tray & Auto-Start Windows (Zero-IPC Mode):** Saat jendela ditutup (`✕`), Icarus DM tetap aktif di System Tray dengan **Zero-IPC Mode** (menghentikan refresh UI 150 ms selama tersembunyi agar CPU nyaris 0%) dan langsung sinkron seketika saat jendela dibuka kembali.

---

## 🏗️ Arsitektur Sistem

```mermaid
flowchart LR
  subgraph Browser["Google Chrome / Microsoft Edge"]
    EXT["Ekstensi Icarus DM (MV3)<br/>onDeterminingFilename + Cookies + ContextMenu"]
  end

  subgraph Desktop["Icarus DM Desktop (Electron)"]
    BRIDGE["Local HTTP Bridge<br/>127.0.0.1:17420<br/>(Origin & Header Guard)"]
    MAIN["Main Process + System Tray<br/>Single-Instance Lock & IPC"]
    UI["Renderer UI<br/>Segment Map · Batch · Refresh Link · SHA-256"]
    DM["DownloadManager<br/>Antrean · Auto-Category · Disk Space Guard"]
    TASK["DownloadTask Workers (1-32)<br/>HTTP Range + 2MB writev + Dynamic Splitting"]
  end

  DISK[("Pre-allocated .icarus File<br/>→ Final File di Folder Tujuan")]

  EXT -- "POST /capture (URL, Cookie, Referer)" --> BRIDGE
  BRIDGE --> MAIN
  MAIN <--> UI
  MAIN --> DM
  DM --> TASK
  TASK -- "Direct offset write" --> DISK
```

---

## 📦 Instalasi & Cara Pakai

### Opsi 1: Menggunakan Installer Windows (Disarankan)
1. Unduh **`Icarus-DM-Setup-1.6.0.exe`** (installer lengkap dengan shortcut Desktop & Start Menu) atau **`Icarus-DM-Portable-1.6.0.exe`** (tanpa instalasi) dari halaman **[Releases](https://github.com/Inf-R/Icarus_DM/releases)**.
2. Jalankan installer dan buka **Icarus DM**.
3. Aplikasi otomatis mendengarkan integrasi browser di `127.0.0.1:17420` dan tetap siaga di **System Tray** saat jendela ditutup.

### Opsi 2: Menjalankan dari Source Code
Pastikan **Node.js v20+** sudah terpasang di sistemmu:

```powershell
git clone https://github.com/Inf-R/Icarus_DM.git
cd Icarus_DM
npm install
npm start
```

---

## 🧩 Ekstensi Chrome / Edge

1. Pastikan aplikasi desktop **Icarus DM** sudah berjalan.
2. Buka **`chrome://extensions`** di Google Chrome (atau **`edge://extensions`** di Microsoft Edge).
3. Aktifkan sakelar **Developer mode** di pojok kanan atas.
4. Klik **Load unpacked**, lalu arahkan ke folder `extension` di dalam instalasi/repositori Icarus DM:
   * Dari source code: `D:\Project\Icarus_DM\extension`
   * Dari hasil instalasi `.exe`: buka menu **Pengaturan → Buka folder** di dalam aplikasi Icarus DM.
5. Sematkan (*pin*) ikon **Icarus DM Integration** di toolbar browser. Pastikan status di popup menunjukkan **Terhubung**.

---

## ⌨️ Pintasan Keyboard

| Pintasan | Fungsi |
| :--- | :--- |
| `Ctrl + N` | Buka dialog **Tambah URL** baru |
| `Ctrl + Shift + N` | Buka dialog **Batch Download** |
| `Ctrl + V` | Langsung buka dialog **Tambah URL** dengan link dari clipboard |
| `Space` | Jeda / Lanjutkan unduhan yang sedang dipilih |
| `Delete` | Hapus unduhan yang sedang dipilih |
| `Esc` | Tutup modal yang sedang terbuka |

---

## 🛠️ Pengembangan & Build

### Struktur Direktori
```text
Icarus_DM/
├── src/
│   ├── engine/
│   │   ├── DownloadManager.js   # Antrean, persistensi, kategori otomatis, disk guard
│   │   ├── DownloadTask.js      # Multi-connection Range worker & dynamic splitting
│   │   └── utils.js             # URL probing, statfs, SHA-256 streaming, kategori
│   ├── main/
│   │   ├── main.js              # Electron window, System Tray, Auto-start, IPC
│   │   ├── bridgeServer.js      # Local HTTP bridge (127.0.0.1:17420)
│   │   └── preload.js           # ContextBridge API aman
│   └── renderer/
│       ├── index.html           # Layout aplikasi & modal
│       ├── styles.css           # Tema gelap & visualisasi segmen
│       └── app.js               # In-place DOM reconciliation & event wiring
├── extension/                   # Ekstensi Chrome/Edge Manifest V3
├── tests/                       # Uji integrasi otomatis (13 skenario)
├── scripts/generate-icons.js    # Generator ikon PNG & multi-res ICO
└── build/                       # Aset build installer Windows
```

### Menjalankan Pengujian Otomatis
```powershell
npm test
```
Menjalankan seluruh 3 suite pengujian integrasi (total **13 skenario** dengan verifikasi bit-for-bit SHA-256):
* `npm run test:engine` — Multi-koneksi 8 segmen, pause/resume lintas restart, auto-retry saat TCP putus, fallback koneksi tunggal, dan *Ingat path ini*.
* `npm run test:bridge` — Health check `/ping`, blokir origin situs web & header palsu (`403`), dan tangkapan berautentikasi `Cookie` + `Referer`.
* `npm run test:features` — Refresh link kedaluwarsa, Batch Download (`Content-Disposition` auto-rename + deduplikasi), Disk Space Guard, dan Kategori Folder Otomatis.

### Build Installer Windows (`.exe`)
```powershell
npm run build:win
```
Hasil build tersedia di folder `dist/`:
* `Icarus-DM-Setup-1.6.0.exe` (NSIS Installer x64)
* `Icarus-DM-Portable-1.6.0.exe` (Portable x64)
