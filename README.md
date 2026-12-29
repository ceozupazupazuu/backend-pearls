# Backend Zupazupazuu Pearls

Backend untuk **pearls.zupazupazuu.id**. Toko menampilkan **kode + harga + stok**, dengan foto opsional (1 per kode, 1 per etalase). Pembeli checkout pakai kode, pesanannya dicatat di server, lalu WhatsApp admin terbuka dengan detail pesanan.

## Isi paket

| Bagian | Fungsinya |
|---|---|
| `GET /api/products` | Daftar produk untuk front end (format sesuai `index.html` di repo `zupazupazuu/pearls`) |
| `POST /api/orders` | Checkout: cek stok, buat no. pesanan (ZP261212-0001), kirim balik link WhatsApp |
| `GET /api/orders/track` | Cek status pesanan (pakai no. pesanan + no. HP) |
| `/admin` | **Toko Panel**: pesanan, konfirmasi bayar, input resi JNT, produk, upload Excel, pengaturan |

## Alur pesanan

1. Pembeli buka **Koleksi** → klik kode → **Tambah ke tas**.
2. Klik **Buat Pesanan** → server mengecek stok masih ada. Stok **belum dipotong** di tahap ini.
3. WhatsApp admin terbuka dengan no. pesanan, kode, total, dan alamat. Pembeli juga melihat info rekening.
4. Di Toko Panel: **Menunggu bayar → Konfirmasi sudah bayar → isi resi JNT → Kirim → Tandai selesai**.
   Begitu "sudah bayar" diklik, **resi / packing slip A5** langsung terbuka di tab baru, siap di-print. Bisa juga dicetak ulang kapan saja lewat tombol **Cetak resi**. Kalau salah klik, pakai **Batalkan centang bayar**.
   Begitu resi disimpan, **pesan resi langsung dikirim ke WhatsApp customer** (lihat bagian *Pesan resi otomatis*).
5. **Stok dipotong saat admin centang "sudah dibayar"**. Kalau stok ternyata sudah habis karena pesanan lain dibayar duluan, centangnya ditolak dengan pesan jelas. Admin lalu hubungi customer (refund atau ganti kode) dan batalkan pesanannya.
6. **Batalkan centang bayar** dan **Batalkan** pesanan yang sudah dibayar akan mengembalikan stok. Pesanan yang belum dibayar sampai batas waktu (default 24 jam) batal otomatis tanpa mengubah stok.

Ongkir JNT tetap dibayar penerima saat paket sampai. Total di pesanan cuma harga barang.

---

## Deploy ke Railway (sekali saja), sama seperti Diamonds

1. Upload isi folder ini ke repo GitHub **pearls-backend** (folder `node_modules` tidak perlu).
2. Di Railway: **New Project → Deploy from GitHub repo → pearls-backend**.
3. Tab **Settings → Volumes**: tambah volume, mount path **`/data`**. Volume inilah yang membuat database tidak hilang saat redeploy.
4. Tab **Variables**, tambahkan:

   | Nama | Isi |
   |---|---|
   | `DATA_DIR` | `/data` |
   | `ADMIN_USERNAME` | username Toko Panel (default `admin`) |
   | `ADMIN_PASSWORD` | password Toko Panel (minimal 8 karakter, jangan dibagikan) |
   | `SESSION_SECRET` | teks acak minimal 32 karakter (ketik asal saja, gabungan huruf & angka panjang) |
   | `NODE_ENV` | `production` |
   | `CORS_ORIGINS` | `https://pearls.zupazupazuu.id` (sudah default, boleh tidak diisi) |
   | `FONNTE_TOKEN` | opsional: token device Fonnte untuk kirim resi otomatis via WA |
   | `RESEND_API_KEY` | opsional: untuk kirim resi via email |
   | `EMAIL_FROM` | opsional: alamat pengirim email, default `onboarding@resend.dev` |

5. Tab **Settings → Networking → Generate Domain**. Kamu akan dapat URL seperti `https://pearls-backend-production.up.railway.app`.
6. Buka `URL-itu/admin`, lalu login dengan `ADMIN_USERNAME` dan `ADMIN_PASSWORD`.
7. Masuk ke **Pengaturan**: isi nomor WhatsApp admin, info rekening, dan batas waktu bayar.

> Database tersimpan di `/data/pearls.sqlite`. Kalau lupa memasang volume, produk dan pesanan akan hilang setiap kali deploy ulang. Cek di log Railway: baris `Database: /data/pearls.sqlite` artinya sudah benar.

## Sambungkan front end

Di repo **zupazupazuu/pearls**, ganti `index.html` dengan `index.html` dari paket front end baru, lalu isi satu baris ini dengan URL Railway kamu:

```js
var API_BASE_URL = 'https://pearls-backend-production.up.railway.app';
```

(tanpa garis miring di akhir). Commit, lalu tunggu GitHub Pages update sekitar 1 menit.

Isi front end:
- Halaman depan (video laut) dan **Kenali mutiaramu** tetap seperti semula.
- Halaman **Koleksi** berisi daftar kode per koleksi, dengan foto kalau sudah diupload. Kode yang habis dicoret.
- **Klik kode** untuk melihat harga dan stok, pilih jumlah (dan ukuran kalau produknya pakai ukuran), lalu tambah ke tas.
- **Tas → Checkout** → isi data pengiriman → **Buat pesanan** → WhatsApp admin terbuka dengan detail pesanan.
- Harga dan pembayaran dalam Rupiah; dolar hanya perkiraan.
- Selama `API_BASE_URL` masih kosong atau belum ada produk, halaman Koleksi menampilkan "Segera hadir".
- Isi tas tetap tersimpan kalau halaman tertutup. Kalau toko ditutup dari Toko Panel, checkout nonaktif.

## Pesan resi otomatis ke WhatsApp customer

Waktu admin mengisi no. resi lalu klik **Kirim**, ada dua kemungkinan:

- **Dengan `FONNTE_TOKEN`:** pesan terkirim otomatis dari nomor WA toko lewat Fonnte (fonnte.com, layanan WA gateway berbayar). Caranya: daftar di Fonnte, tambah device, scan QR pakai WhatsApp nomor toko, salin token device, lalu tempel di Railway sebagai variabel `FONNTE_TOKEN`. Di kartu pesanan akan muncul "✓ Resi terkirim ke WA customer".
- **Tanpa token:** WhatsApp terbuka di tab baru, sudah mengarah ke nomor customer dengan pesan resi terisi. Admin tinggal tekan kirim.

Kalau pengiriman otomatis gagal (misalnya device Fonnte terputus), alasannya tampil di kartu pesanan. Dari situ bisa pakai **Kirim ulang resi (otomatis)** atau **Kirim resi manual via WhatsApp**.

Isi pesannya bisa diubah di **Pengaturan → Pesan resi ke customer**, dengan variabel {nama} {no_pesanan} {items} {kurir} {resi} {total} {toko}.

---

## Banner toko (2 foto)

Toko Panel → **Banner**. Ada 2 slot yang tampil bergantian otomatis di atas halaman Koleksi. Ukuran ideal **4000 × 2000 px (rasio 2:1, landscape)**. Klik **Ganti foto** dan pilih foto. Foto dengan rasio lain otomatis dipotong bagian tengahnya jadi 2:1, dan foto yang lebih besar dari 4000 × 2000 dikecilkan (JPG) di browser sebelum di-upload, jadi foto langsung dari HP pun aman. Toko langsung memakai foto baru.
**Hapus foto** mengosongkan slot. Kalau kedua slot kosong, halaman Koleksi tampil tanpa banner.
Foto tersimpan di volume (`/data/banners`), jadi tidak hilang saat deploy ulang.

## Foto kode & foto etalase

- **Foto kode (1 per kode):** Toko Panel → **Produk** → klik **+ Foto** di baris kodenya. Klik fotonya untuk mengganti, klik × untuk menghapus.
- **Foto etalase (1 per koleksi):** Toko Panel → **Etalase** → **Tambah foto**. Foto tersambung ke nama koleksi, jadi kalau nama koleksi diganti, fotonya perlu diupload lagi.

Semua foto tampil persegi 1:1. Foto dengan rasio lain otomatis dipotong bagian tengahnya, dan foto besar dikecilkan di browser. Kode tanpa foto tetap tampil seperti biasa. Foto tersimpan di volume (`/data/photos`), jadi tidak hilang saat deploy ulang.

## Kirim resi via email (opsional)

Daftar di resend.com, salin API key ke `RESEND_API_KEY`, lalu isi `EMAIL_FROM` (untuk tes boleh `onboarding@resend.dev`; untuk pemakaian nyata, verifikasi domain dulu di Resend). Tombol **Kirim resi via email** muncul di pesanan yang sudah punya resi dan customer-nya mengisi email.

## Checklist banyak produk sekaligus

Di tab Produk, centang beberapa produk (atau centang semua di judul tabel). Setelah itu muncul baris aksi dengan pilihan:
- **Ganti stok jadi / Tambah stok / Kurangi stok** lalu klik **Terapkan stok**
- **Arsipkan**: disembunyikan dari toko, data tetap tersimpan. **Pulihkan** untuk menampilkan lagi.
- **Hapus terpilih**

## Upload produk lewat Excel

Di Toko Panel → **Produk → Download template**. Kolomnya:

| Kolom | Wajib | Isi |
|---|---|---|
| `kode` | ✔ | kode yang dilihat pembeli, misal `P001` |
| `harga` | ✔ | `450000` (format `Rp 450.000` juga bisa) |
| `stok` | | jumlah pcs |
| `material` | | `tembaga` / `silver` (opsional, untuk catatan internal) |
| `mutiara` | | `freshwater` / `akoya` / `south sea` / `tahitian` (opsional) |
| `kategori` | | `cincin` / `kalung` / `anting` / `gelang` (opsional) |
| `kode_supplier` | | kode internal (SZ925, LE…), **tidak tampil** ke pembeli |
| `pakai_ukuran` | | `ya` = pembeli pilih ukuran 4–13; kosong/`tidak` = all size |
| `nama` | | opsional; kalau kosong, yang tampil adalah kode |
| `catatan`, `aktif`, `urutan` | | `aktif: tidak` = disembunyikan |

Waktu upload, pilih salah satu:
- **Ganti stok**: stok jadi persis angka di file (untuk stock opname).
- **Tambah stok**: angka di file ditambahkan ke stok yang ada (untuk restock).

Kode yang sudah ada akan di-update, kode baru ditambahkan. Baris yang salah dilewati dan ditunjukkan nomor barisnya.

Cukup isi **kode, harga, stok**, produk langsung tampil di toko.

## Export

- **Pesanan → Export Excel**: satu baris per item, lengkap dengan kode supplier, ukuran, alamat, dan resi. Bisa dipakai untuk packing atau order ke supplier. Yang diekspor mengikuti filter status yang sedang aktif.
- **Produk → Export Excel**: semua produk dalam format yang sama dengan template, jadi bisa diedit lalu di-upload ulang.

## Jalankan di komputer sendiri (opsional)

```bash
npm install
ADMIN_PASSWORD=... SESSION_SECRET=... npm start
```
Database akan dibuat otomatis sebagai `pearls.sqlite` di folder proyek.
