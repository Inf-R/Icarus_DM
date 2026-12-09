# Icarus DM

Aplikasi desktop *download manager* modern yang dirancang khusus untuk mengunduh **file berukuran besar dan direct link** dengan kecepatan maksimal, stabilitas tinggi, dan verifikasi integritas file.

## Fitur Utama
- **Multi-Connection Segmented Download (1–16 koneksi):** Memecah file menggunakan HTTP `Range` dan menulis langsung ke *offset* file yang sudah diprealokasi (`.icarus`), sehingga tidak membutuhkan langkah penggabungan lambat dan hemat RAM bahkan untuk file puluhan GB.
- **Dynamic Segment Splitting (ala IDM):** Saat satu koneksi selesai lebih cepat, engine otomatis memecah sisa segmen milik koneksi lain yang masih panjang agar bandwidth tetap penuh sampai 100%.
- **Pause & Resume Aman Lintas Sesi:** Progres per segmen disimpan otomatis ke disk (`downloads.json`). Unduhan tetap dapat dilanjutkan setelah aplikasi ditutup.
- **Auto-Retry dengan Exponential Backoff:** Otomatis menyambung ulang segmen jika koneksi putus atau macet di tengah jalan.
- **Visualisasi Segmen Real-Time:** Menampilkan peta segmen paralel dan progres masing-masing koneksi di panel inspektor bawah.
- **Pembatas Kecepatan (Per-file & Global):** Token-bucket rate limiter untuk membatasi konsumsi bandwidth.
- **Verifikasi Integritas SHA-256:** Menghitung dan mencocokkan hash SHA-256 secara streaming (aman untuk file multi-GB).
- **Batch Download (Multi-URL & Impor `.txt`):** Tempel puluhan link sekaligus (atau impor file teks), otomatis mengekstrak & menghapus duplikat URL lalu memasukkannya ke antrean.
- **Refresh Link Kedaluwarsa (*Update Download Address*):** Ganti URL & cookie yang *expired* tanpa mengulang dari 0% (dilengkapi validasi kecocokan ukuran file dan tangkapan otomatis dari Chrome).
- **Disk Space Guard:** Memantau kapasitas drive tujuan secara *live* dan mencegah alokasi file bila ruang disk tidak mencukupi.
- **Kategori Folder Otomatis (ala IDM):** Otomatis mengelompokkan unduhan ke subfolder kategori (`Arsip`, `Program`, `Video`, `Musik`, `Dokumen`, `Dataset`) yang bisa dikustomisasi di Pengaturan, sambil tetap mematuhi **Ingat path ini** bila dicentang.
- **Ingat Path Ini & System Tray:** Mengingat folder khusus untuk unduhan *multi-part* dan tetap berjalan di System Tray saat jendela ditutup.
- **Pintasan Cepat:** `Ctrl+N` untuk tambah URL, `Ctrl+Shift+N` untuk Batch URL, `Ctrl+V` untuk langsung menangkap link dari clipboard, `Space` untuk jeda/lanjutkan.

## Menjalankan Aplikasi
```powershell
cd D:\Project\Icarus_DM
npm start
```

## Memasang Ekstensi Chrome / Edge
1. Pastikan aplikasi desktop **Icarus DM** sudah dijalankan (`npm start`).
2. Buka Google Chrome (atau Microsoft Edge) lalu kunjungi `chrome://extensions` (atau `edge://extensions`).
3. Aktifkan **Developer mode** di pojok kanan atas.
4. Klik **Load unpacked** dan pilih folder `D:\Project\Icarus_DM\extension`.
5. Sematkan (*pin*) ikon **Icarus DM Integration** di toolbar browser. Status di popup akan menampilkan **Terhubung**.

## Build Installer Windows (.exe)
```powershell
cd D:\Project\Icarus_DM
npm run build:win
```
Hasil build tersedia di folder `dist\`:
- `Icarus-DM-Setup-1.0.0.exe` (Installer Windows lengkap dengan shortcut Desktop & Start Menu)
- `Icarus-DM-Portable-1.0.0.exe` (Versi portabel tanpa instalasi)

## Menjalankan Pengujian
```powershell
cd D:\Project\Icarus_DM
npm run test:engine
npm run test:bridge
```
