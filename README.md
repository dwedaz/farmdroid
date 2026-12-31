# Farmdroid

Menjalankan dan mengendalikan banyak ponsel Android ringan dari satu halaman browser. Setiap ponsel ("Droid") adalah satu container Docker yang menjalankan [Tinydroid](https://github.com/zhinea/tinydroid). Ponsel Android sungguhan lewat USB juga bisa dipantau.

- Lihat, klik, ketik, dan sinkronkan banyak ponsel sekaligus, dalam grup hingga 100 ponsel
- Buat, nyalakan, matikan, dan hapus Droid secara satuan atau bulk
- Skrip: `url`, `fill`, `click`, `tap`, `text`, `scroll`, dan template siap pakai
- Agent riset (Claude Code): membaca komentar tentang sebuah topik, lalu membuat laporan dan draf balasan. Agent tidak pernah mengirim, menyukai, atau mengikuti apa pun; kamu sendiri yang memeriksa dan mengirim draf
- VPN per ponsel atau per 25 ponsel (opsional, dengan akun ProtonVPN milikmu)

## Kebutuhan

| | |
|---|---|
| Komputer | Mac Apple Silicon. Linux ARM64 mungkin bisa, belum diuji |
| Ruang disk | sekitar 8 GB |
| RAM | sekitar 11 MB per Droid yang diam; halaman web 300–700 MB per ponsel selama terbuka |
| Docker: [OrbStack](https://orbstack.dev/) atau [Docker Desktop](https://www.docker.com/products/docker-desktop/) | harus sedang berjalan. Diuji dengan OrbStack |
| adb | `brew install android-platform-tools` |
| [Blood](https://github.com/anomalyco/blood) 0.0.28 | `curl -fsSL https://blood-lang.org/install.sh \| sh` |
| [Claude Code](https://claude.com/claude-code) | hanya untuk agent, sudah login |

## Pasang

```sh
git clone git@github.com:dwedaz/farmdroid.git
cd farmdroid
./install.sh
./start.sh
```

Halamannya terbuka di <http://127.0.0.1:8765>. Klik **Add Droid** untuk membuat ponsel pertama.

`install.sh` mengunduh system image Android 11 dari rilis Tinydroid 0.11.5 dan FOSS Browser dari F-Droid (keduanya diperiksa checksum-nya), membangun Tinydroid di dalam Docker, membuat image `farmdroid-phone:1`, lalu membangun monitornya. Aman dijalankan ulang: yang sudah ada dilewati. `./install.sh --x86` juga membangun Droid x86, yang tidak bisa menampilkan halaman web (opsi ini belum teruji sampai selesai).

| Perintah | |
|---|---|
| `./start.sh` | jalankan dan buka halamannya |
| `./start.sh stop` | hentikan monitor; ponsel tetap berjalan |

Untuk memperbarui: `git pull`, hapus `adb_monitor/bin/tinydroid-arm64` kalau isi `src/` atau `patches/` berubah, lalu `./install.sh`, `./start.sh stop`, dan `./start.sh`.

## Aplikasi bawaan

Setiap APK di `adb_monitor/apps/` ditawarkan saat membuat Droid, dengan nama file sebagai namanya. TikTok Lite tidak disertakan karena bukan milik kami: simpan APK-mu sendiri sebagai `adb_monitor/apps/TikTok Lite.apk`.

## VPN (opsional)

Simpan file ini di `~/Library/Application Support/ADB Monitor/proton/`:

- `openvpn-user` dan `openvpn-password`: kredensial OpenVPN dari akun Proton, bukan kata sandi akunnya
- `<negara>-test.ovpn` untuk tiap negara, misalnya `au-test.ovpn`, `jp-test.ovpn`

Jangan pernah memasukkan file-file ini ke repository.

## Keamanan

Monitor dan semua port ponsel hanya terbuka di `127.0.0.1`. Halamannya tidak punya login, jadi jangan membukanya ke jaringan: siapa pun yang bisa membukanya dapat mengendalikan semua ponsel.

## Isi

| | |
|---|---|
| `adb_monitor/` | monitor: server (Blood) dan halamannya |
| `adb_monitor/agent/` | instruksi agent dan pemanggil Claude Code |
| `adb_monitor/image/` | container ponsel dengan Chromium |
| `src/` | Tinydroid dengan perubahan kami, dari commit `c87f95e` |
| `patches/arm64.patch` | supaya Tinydroid berjalan di Linux ARM64 |

Perubahan pada Tinydroid: beberapa ponsel boleh berjalan bersamaan, beberapa penonton per layar, adb dan layar bisa dijangkau dari luar container, otomatisasi untuk semua aplikasi (aslinya hanya aplikasi yang *debuggable*), dan IMEI uji. IMEI uji ada di kode Java, yang tidak ikut dalam image rilis: untuk memakainya, bangun image sendiri menurut [src/docs/building.md](src/docs/building.md).

## Lisensi

`src/` dan `patches/` adalah Tinydroid beserta perubahannya, di bawah [PolyForm Noncommercial 1.0.0](src/LICENSE): **hanya untuk penggunaan nonkomersial**. Lihat juga [src/NOTICE](src/NOTICE).

> Required Notice: Copyright The Tinydroid Authors (https://github.com/zhinea/tinydroid)
> Required Notice: Tinydroid is free for noncommercial use. Business use needs a paid license: fadla@biome.id
