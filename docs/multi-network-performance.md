# Diagnostik performa multi-network

Branch `feature/sharing-preview`, 7 Desember 2026. Target pengukuran adalah upload Google Drive pada build release melalui Ethernet (`192.168.1.13`) dan Wi-Fi (`192.168.100.2`).

## Audit transfer

- AlirDrive menyiapkan dan memeriksa konflik tujuan sebelum menjalankan satu proses Rclone per job. Satu folder memakai `copy --transfers 4` pada preset Balanced. Satu file memakai `copyto`. Transfer First menangguhkan media saat job mulai disiapkan.
- Rclone v1.76.0 menyediakan `--bind` untuk menentukan alamat lokal koneksi keluar dalam satu proses. AlirDrive menghapus override `RCLONE_*` dari lingkungan worker, sehingga pemilihan adapter dari aplikasi membutuhkan argumen eksplisit. Trafik fisik tetap perlu diverifikasi di Windows. [Dokumentasi Rclone](https://rclone.org/docs/#bind-string)
- Pengukuran release sebelumnya mendapati waktu persiapan sekitar 3–4 detik dan nol request tambahan dari sharing atau preview pada upload biasa. Audit tersebut tersedia di [Transfer First performance](transfer-first-performance.md).

## Metode

NetMerge v0.4.2 terdeteksi aktif dengan dua rute IPv4 `/1` saat pemeriksaan awal. Ethernet dan Wi-Fi memiliki gateway masing-masing. Uji live dijalankan di luar sandbox setelah koneksi HTTPS dari sandbox tertolak. Artefak pengukuran bertahap ada di `src-tauri/target/qa-multi-network/AlirDrive-UploadQA-455cd875af88`.

Fixture sintetis memiliki payload 38.505.709 byte (36,72 MiB) untuk kedua beban. Beban paralel membagi byte yang sama menjadi empat file dengan ukuran hampir sama. Uji memakai folder unik di akun Google Drive QA, Rclone release v1.76.0, chunk 32 MiB, empat checker, tiga retry dan tiga low-level retry. Throughput memakai ukuran file terverifikasi dibagi durasi aktual. Integritas diuji sesudah pengukuran dengan ukuran dan MD5 dari Drive.

Penghitung TX/RX mengukur seluruh trafik adapter selama jendela upload, termasuk overhead protokol dan kegiatan sistem lainnya. Kolom adapter memakai MiB TX/RX. CPU memakai detik CPU kumulatif. RAM ditulis sebagai puncak working set/private commit dalam MiB. Retry dihitung dari log Rclone yang terlihat pada level INFO. Uji integritas berada di luar durasi dan sampel trafik.

## Matriks Rclone CLI

| NetMerge | Binding | File | Durasi (s) | MiB/s | Ethernet TX/RX | Wi-Fi TX/RX | Tunnel TX/RX | CPU (s) | RAM | Retry | MD5 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Aktif | Default | 1 | 24,82 | 1,479 | 42,99/0,93 | 0,03/0,09 | 37,00/0,30 | 0,64 | 88,8/106,8 | 0 | 1/1 |
| Aktif | Default | 4 | 16,61 | 2,211 | 21,61/0,61 | 18,72/0,36 | 37,03/0,28 | 0,42 | 96,8/114,4 | 0 | 4/4 |
| Nonaktif | Default | 1 | 25,04 | 1,467 | 43,40/1,31 | 0,00/0,01 | — | 0,53 | 89,2/107,3 | 0 | 1/1 |
| Nonaktif | Default | 4 | 27,60 | 1,331 | 42,54/1,30 | 0,00/0,01 | — | 0,72 | 96,8/114,5 | 0 | 4/4 |
| Nonaktif | Ethernet | 1 | 24,97 | 1,471 | 43,08/1,06 | 0,00/0,00 | — | 0,72 | 89,0/106,6 | 0 | 1/1 |
| Nonaktif | Ethernet | 4 | 26,65 | 1,378 | 42,30/1,32 | 0,00/0,02 | — | 0,97 | 96,5/114,1 | 0 | 4/4 |
| Nonaktif | Wi-Fi | 1 | 9,79 | 3,751 | 0,01/0,04 | 37,47/0,61 | — | 0,53 | 89,4/107,1 | 0 | 1/1 |
| Nonaktif | Wi-Fi | 4 | 12,91 | 2,845 | 0,06/0,07 | 37,43/0,68 | — | 0,69 | 96,8/114,1 | 0 | 4/4 |
| Nonaktif | Ethernet + Wi-Fi | 4 | 15,93 | 2,306 | 21,76/0,59 | 18,88/0,29 | — | 0,92 | 149,2/183,3¹ | 0 | 4/4 |

¹ Penjumlahan puncak per worker. Durasi dua worker mencakup waktu dari worker pertama mulai hingga worker terakhir selesai. Dua file per worker, empat transfer aktif total. Socket Rclone terlihat di `198.18.0.1` saat NetMerge aktif, dan di IPv4 adapter yang digunakan saat nonaktif. NetMerge tray menggunakan 1,08 dan 0,86 detik CPU pada uji aktif. Total 24/24 pemeriksaan MD5 cocok.

Pada putaran ini, empat file dengan dua worker 73% lebih cepat daripada default sistem nonaktif dan 19% lebih lambat daripada Wi-Fi saja. Satu file tidak menunjukkan peningkatan dengan NetMerge. Implementasi Rclone Drive mengirim chunk satu file secara berurutan pada satu sesi resumable. Menambah worker memungkinkan distribusi antarfile. [Dialer Rclone](https://github.com/rclone/rclone/blob/v1.76.0/fs/fshttp/dialer.go#L22-L37), [Upload Drive](https://github.com/rclone/rclone/blob/v1.76.0/backend/drive/upload.go#L162-L215)

## AlirDrive release

AlirDrive 0.3.2 dikompilasi dengan `cargo build --release` pada branch ini dengan profil QA terisolasi. Window dipantau dalam keadaan tersembunyi. Preset Balanced, Transfer First aktif, dan benchmark masuk melalui antrean aplikasi. Empat file masuk sebagai satu job folder agar Rclone menjalankan empat transfer di satu worker. Aplikasi dan CLI memakai Rclone release dengan SHA-256 yang sama. CPU pada tabel adalah total pohon proses/worker, sedangkan RAM adalah puncak working set/private commit pohon proses. Working set dapat mencakup halaman yang dibagi antarproses.

| NetMerge | File | Durasi (s) | Persiapan/worker (s) | MiB/s | Ethernet TX/RX | Wi-Fi TX/RX | Tunnel TX/RX | CPU (s) | RAM | Retry | MD5 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Aktif | 1 | 13,68 | 2,72/10,96 | 2,685 | 0,03/0,05 | 37,10/0,40 | 36,98/0,23 | 2,02/0,52 | 611,5/395,6 | 0 | 1/1 |
| Aktif | 4 | 14,53 | 2,80/11,73 | 2,527 | 14,07/0,36 | 27,78/0,50 | 37,00/0,26 | 2,61/0,58 | 626,7/397,8 | 0 | 4/4 |
| Nonaktif | 4 | 29,99 | 3,08/26,90 | 1,225 | 42,20/1,47 | 0,00/0,01 | — | 5,27/0,64 | 627,2/393,8 | 0 | 4/4 |
