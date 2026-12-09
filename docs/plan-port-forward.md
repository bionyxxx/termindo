# Rencana: Port forwarding SSH (local, dynamic, remote) — issue #19

> Dokumen ini untuk dijalankan di sesi Claude Code baru. Contoh prompt:
> "Kerjakan `docs/plan-port-forward.md`, mulai dari PR 1."

## Tujuan

User bisa menyimpan tunnel per host, lalu menyalakan dan mematikannya dari aplikasi:

- **Local** (`-L`): `127.0.0.1:5433` di laptop → `db.internal:5432` dilihat dari server.
- **Dynamic** (`-D`): proxy SOCKS5 di `127.0.0.1:1080`, tujuan ditentukan klien SOCKS.
- **Remote** (`-R`): port di server → layanan di laptop / jaringan lokal.

Status tiap tunnel terlihat (aktif, mati, gagal) dan error tampil dengan jelas. Ini juga fondasi
untuk RDP lewat SSH tunnel (issue #28).

## Kondisi sekarang

### SSH layer (`crates/ssh`)
- `client.rs:231-256`: ProxyJump sudah memakai `handle.channel_open_direct_tcpip(host, port,
  "127.0.0.1", 0)` lalu `channel.into_stream()`. Ini **inti dari local forwarding**, sudah terbukti
  jalan di produksi.
- `client.rs:149-153`: `Handler { host, port, interaction }`. Dibuat di dalam
  `SshConnection::connect` (`client.rs:225`), tidak terlihat dari luar crate.
- `client.rs:191-196`: `SshConnection { handle, _jump, target }`. `handle()` sudah
  `pub(crate)` (`client.rs:276`), jadi modul baru di crate yang sama bisa memakainya.
- russh 0.65.4 (diverifikasi dengan program uji terhadap container test, lihat "Hasil verifikasi"):
  - `Handle::tcpip_forward(addr, port) -> Result<u32>` (`client/mod.rs:935`). Kalau `port == 0`
    server memilih port dan mengembalikannya; kalau `port != 0` **mengembalikan 0**, jadi pakai
    port yang diminta.
  - `Handle::cancel_tcpip_forward(addr, port)` (`client/mod.rs:961`).
  - `Handler::server_channel_open_forwarded_tcpip(channel, connected_address, connected_port,
    originator_address, originator_port, reply: ChannelOpenHandle, session)`
    (`client/mod.rs:2960`). Default-nya `reply.accept()`. Drop `reply` = reject.
- Test integrasi: `crates/ssh/tests/openssh.rs`, aktif kalau `TERMINDO_TEST_SSH` diset;
  container dari `scripts/test-sshd.sh` (`lscr.io/linuxserver/openssh-server`).
  **Container ini menolak forwarding secara default** (`/config/sshd/sshd_config:92-93`:
  `AllowTcpForwarding no`, `GatewayPorts no`). Lihat "Hasil verifikasi".

### Model & penyimpanan (`crates/core`)
- `models.rs:154-181`: `HostOptions` disimpan sebagai **kolom JSON**, semua field
  `#[serde(default)]`, plus `#[serde(flatten)] extra` yang menyimpan field tak dikenal.
- `Host` adalah `Entity` (`models.rs:219`) yang sudah ikut sync (LWW + tombstone) dan backup JSON.

### Desktop (`apps/desktop`)
- `state.rs:34-43`: `AppState` punya `sessions` (terminal) dan `sftp`, masing-masing
  `Mutex<HashMap<String, …>>` dengan `Arc<SshConnection>` di dalamnya.
- `commands/ssh.rs:209-237`: `connect_host(app, host, target)` = build config, prompt via
  `DesktopInteraction`, log riwayat, map error. `resolve_target` mengubah `ConnectTarget` jadi `Host`.
  SFTP (`commands/sftp.rs:30-63`) memakai keduanya; tunnel akan memakai pola yang sama persis.
- Event ke frontend: `transfers.rs:66-67` memakai `app.emit("transfer-update", info)`. Tunnel
  memakai pola yang sama.
- Frontend:
  - `lib/types.ts:17-25`: `HostOptions` versi TS.
  - `views/HostEditor.tsx:320-340`: bagian opsi host (startup snippet, SFTP start dir).
  - `stores/ui.ts:5`: `View = "hosts" | "snippets" | "keychain" | "knownHosts" | "history" | "settings"`;
    navigasinya di `components/Sidebar.tsx:28-35`.
  - `lib/secrets.ts`: `PromptedSecrets` (addTo / request / set) untuk prompt password,
    passphrase, dan password jump host. Contoh pemakaian ulang ada di `sftp/SftpView.tsx:408-428`.

## Keputusan desain

Tiga pertanyaan terbuka di issue #19:

1. **Tunnel membuka koneksi SSH sendiri**, tidak berbagi dengan terminal. Tunnel harus tetap hidup
   saat tab terminal ditutup; kalau berbagi, menutup tab yang kebetulan dipakai akan mematikan
   tunnel tanpa peringatan. Sharing tetap urusan SFTP (`docs/plan-sftp-shared-connection.md`).
   **Satu koneksi per host** dipakai bersama oleh semua tunnel host itu, supaya user tidak ditanya
   password/2FA sekali per tunnel.
2. **Konfigurasi tunnel ikut sync**, tanpa entity baru: simpan sebagai `HostOptions.forwards`.
   Otomatis ikut LWW, tombstone, dan backup JSON. Tidak ada migrasi SQLite. Klien versi lama
   tidak menghapus field ini saat sync karena `extra` (flatten) menyimpan field tak dikenal.
   **Status nyala/mati tidak disimpan** (lihat poin 6).
3. **`LocalForward` / `RemoteForward` / `DynamicForward` dari `~/.ssh/config` tidak diimpor** di
   rencana ini. Bisa ditambah kemudian tanpa mengubah model.

Keputusan lain:

4. **Model untuk tiga jenis didesain sekali di PR 1**, walau implementasinya bertahap. Ini
   mencegah migrasi bentuk data saat `-D` dan `-R` masuk. UI hanya menawarkan jenis yang
   sudah diimplementasikan.
5. **Bind default `127.0.0.1`.** Mengubahnya ke alamat lain (mis. `0.0.0.0`) butuh aksi eksplisit
   di editor dan menampilkan peringatan bahwa port akan terbuka untuk jaringan lokal. Ini kriteria
   keamanan dari issue, jangan dipotong.
6. **Tidak ada auto-start dan auto-reconnect** (di luar cakupan issue). Tunnel mati saat aplikasi
   ditutup dan saat koneksi putus; statusnya jadi "gagal" dengan pesan, user menyalakan ulang.
7. **Error per koneksi tidak mematikan tunnel.** Kalau server menolak membuka channel ke tujuan
   (mis. `db.internal` tidak bisa dijangkau), koneksi TCP itu ditutup dan pesan disimpan di
   `last_error`, tapi listener tetap jalan. Yang mematikan tunnel: bind gagal, `tcpip_forward`
   ditolak, atau koneksi SSH putus.
8. **Lingkup per PR**, merge berurutan: PR 1 local (+ semua infrastruktur), PR 2 dynamic,
   PR 3 remote, PR 4 dokumentasi + tutup #19. RDP (#28) bisa mulai setelah PR 1.

## Model data

`crates/core/src/models.rs`, di `HostOptions`:

```rust
/// Saved port forwards for this host.
#[serde(default, skip_serializing_if = "Vec::is_empty")]
pub forwards: Vec<PortForward>,
```

```rust
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PortForward {
    /// Stable id, from `uid()` in the UI.
    pub id: String,
    pub kind: ForwardKind,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub label: String,
    /// Local: listen address here. Remote: listen address on the server.
    #[serde(default = "loopback")]
    pub bind_host: String,
    pub bind_port: u16,
    /// Local/Remote only. Local: as seen by the server. Remote: as seen from this machine.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dest_host: String,
    #[serde(default)]
    pub dest_port: u16,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ForwardKind { Local, Remote, Dynamic }

fn loopback() -> String { "127.0.0.1".into() }
```

Mirror di `lib/types.ts` (`PortForward`, `ForwardKind`, `HostOptions.forwards?`).

Validasi (di `PortForward::validate() -> Result<(), String>`, dipanggil saat host disimpan dan
sebelum tunnel dinyalakan): `bind_port` > 0 kecuali `Remote` (0 = server pilih); `Local`/`Remote`
wajib `dest_host` non-kosong dan `dest_port` > 0; `Dynamic` mengabaikan `dest_*`. Unit test kecil
untuk tiap cabang.

## Langkah implementasi

### PR 1 — Infrastruktur + local forwarding

#### 1. Model (`crates/core/src/models.rs`, `lib/types.ts`)
Seperti di atas. Tambah test round-trip: JSON lama tanpa `forwards` tetap terbaca; JSON dengan
`forwards` terbaca dan ditulis ulang sama.

#### 2. Modul forward (`crates/ssh/src/forward.rs`, baru)

```rust
pub enum ForwardEvent {
    Opened,               // a client connected
    Closed,               // that client disconnected
    Error(String),        // per-connection error (tunnel keeps running)
}

/// Running forward. Dropping it stops the listener and closes its connections.
pub struct ForwardHandle { task: tokio::task::AbortHandle, /* PR 3: remote cancel info */ }
impl Drop for ForwardHandle { fn drop(&mut self) { self.task.abort(); } }

pub async fn start_local(
    conn: Arc<SshConnection>,
    bind: (String, u16),
    dest: (String, u16),
    on_event: impl Fn(ForwardEvent) + Send + Sync + 'static,
) -> Result<ForwardHandle>;
```

- **Bind dulu, baru spawn.** `TcpListener::bind` di dalam fungsi (bukan di task), supaya error
  "port sudah dipakai" / "butuh izin" kembali langsung ke pemanggil.
- Loop accept di task. Per koneksi: spawn task kecil →
  `conn.handle().channel_open_direct_tcpip(dest_host, dest_port, peer_ip, peer_port)` →
  `tokio::io::copy_bidirectional(&mut tcp, &mut channel.into_stream())`.
- Koneksi per-client disimpan di `JoinSet` milik task accept, sehingga `abort()` pada task accept
  ikut menutup semuanya (kriteria "mematikan tunnel menutup listener-nya").
- `Arc<SshConnection>` dipegang task accept supaya koneksi hidup selama tunnel hidup.
- Ekspor di `lib.rs`: `pub mod forward;`.

Error (`crates/ssh/src/error.rs`): tambah `SshError::Forward(String)`. Pemetaan pesan:
- `io::ErrorKind::AddrInUse` → "Port {port} sudah dipakai aplikasi lain"
- `io::ErrorKind::PermissionDenied` → "Port {port} butuh hak administrator (port < 1024)"
- `AddrNotAvailable` → "Alamat {bind_host} tidak ada di mesin ini"
- channel open ditolak dengan `AdministrativelyProhibited` → `ForwardEvent::Error("Server
  menonaktifkan port forwarding (AllowTcpForwarding di sshd_config)")`. Ini yang muncul kalau
  server mematikan forwarding; listener tetap hidup tapi semua koneksi gagal, jadi pesannya harus
  menyebut penyebabnya, bukan sekadar "ditolak".
- channel open ditolak dengan alasan lain → `ForwardEvent::Error("Server tidak bisa menjangkau
  {dest}: {e}")`

#### 3. Registry di desktop (`apps/desktop/src-tauri/src/tunnels.rs`, baru)

```rust
pub struct HostTunnels {
    conn: Arc<SshConnection>,
    running: HashMap<String /* forward id */, ForwardHandle>,
}
// AppState: pub tunnels: tokio::sync::Mutex<HashMap<String /* host id */, HostTunnels>>,
```

`tokio::sync::Mutex` karena `tunnel_start` menahan lock selama connect (mencegah dua klik cepat
membuka dua koneksi ke host yang sama).

Status yang dikirim ke frontend lewat event `tunnel-update` (pola `transfers.rs:66`):

```rust
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub host_id: String,
    pub forward_id: String,
    pub state: TunnelState,          // Starting | Active | Stopped | Failed
    pub connections: u32,            // dari Opened/Closed
    pub bound_port: Option<u16>,     // PR 3: port yang dipilih server untuk remote port 0
    pub error: Option<String>,       // pesan terakhir
}
```

Pemantau putus: satu task per `HostTunnels` yang mengecek `conn.is_closed()` tiap 5 detik; kalau
tertutup → semua forward host itu jadi `Failed("Koneksi SSH terputus")` dan entry dihapus.
Beri komentar `shortcut: polling 5 dtk, ganti dengan sinyal close dari russh kalau tersedia`.

#### 4. Command Tauri (`apps/desktop/src-tauri/src/commands/tunnel.rs`, baru)

- `tunnel_start(target: ConnectTarget, forward_id) -> CmdResult<()>`: `resolve_target` →
  cari forward di `host.options.forwards` → `validate()` → pakai `HostTunnels` yang ada atau
  `connect_host(...)` baru → `start_local` → simpan handle → emit `Active`.
  Error connect dikembalikan apa adanya (kode `password_required`, `auth_failed`, dll. tetap
  utuh) supaya frontend bisa memakai `PromptedSecrets`.
- `tunnel_stop(host_id, forward_id)`: drop handle → emit `Stopped`. Kalau `running` kosong →
  `conn.disconnect()` dan hapus entry host.
- `tunnel_list() -> Vec<TunnelStatus>`: untuk mengisi store saat view dibuka.
- Daftarkan di `lib.rs:105` `generate_handler!`, dan wrapper di `lib/api.ts`.
- Quick connect (`target.quick`) **ditolak** dengan pesan jelas: tunnel butuh host tersimpan.

#### 5. Frontend
- **Editor** (`views/HostEditor.tsx`, setelah opsi SFTP ~baris 336): bagian "Port forwarding",
  daftar baris (jenis, bind host:port, tujuan host:port, label, tombol hapus) dan tombol tambah.
  Select jenis hanya berisi jenis yang sudah diimplementasikan (PR 1: Local). Field bind host
  tersembunyi di balik "Izinkan dari jaringan lain" (checkbox) yang mengisi `0.0.0.0` dan
  menampilkan peringatan.
- **Store** (`stores/tunnels.ts`, baru): `Record<forwardId, TunnelStatus>`, isi dari
  `tunnel_list` lalu `listen("tunnel-update")`.
- **View** (`views/TunnelsView.tsx`, baru): tambah `"tunnels"` ke `View` (`stores/ui.ts:5`) dan
  entri nav di `Sidebar.tsx`. Isi: semua host yang punya `forwards`, per forward: ringkasan
  (`L 127.0.0.1:5433 → db.internal:5432`), titik status, jumlah koneksi, pesan error, tombol
  nyala/mati, dan tombol salin alamat lokal.
- Prompt password: satu `PromptedSecrets` per host id di level modul view, retry persis seperti
  `SftpView.tsx:408-428`.
- Aksi "Tunnels" di menu host (opsional, kalau menu kontekstual host sudah punya pola aksi):
  langsung buka view Tunnels terfilter host itu. Lewati kalau tidak ada pola yang bisa dipakai ulang.

#### 6. Test
- Unit: `PortForward::validate`, round-trip JSON `HostOptions`.
- Integrasi (`crates/ssh/tests/openssh.rs`): `local_forward_reaches_dest`, forward
  `127.0.0.1:0` → `127.0.0.1:2222` (sshd di dalam container mendengarkan di sana), connect TCP ke
  port lokal, baca baris pertama, harus diawali `SSH-2.0-`. Tidak perlu layanan tambahan.
  Tambah juga: drop handle → connect ke port lokal harus gagal (listener tertutup).
- **`scripts/test-sshd.sh` harus menyalakan forwarding**, karena default container menolaknya.
  Setelah loop tunggu yang sudah ada, tambahkan:

  ```bash
  docker exec "$NAME" sed -i \
    's/^AllowTcpForwarding no/AllowTcpForwarding yes/; s/^GatewayPorts no/GatewayPorts clientspecified/' \
    /config/sshd/sshd_config
  docker restart "$NAME" >/dev/null
  ```

  lalu ulangi loop tunggu (jadikan fungsi). Cara ini sudah diuji; tidak memakai `DOCKER_MODS`
  karena mod diunduh dari registry saat container start, jadi lambat dan bisa gagal di CI.

### PR 2 — Dynamic (SOCKS5)

- `crates/ssh/src/socks.rs` (baru, `pub(crate)`):
  `async fn handshake(stream: &mut TcpStream) -> Result<(String, u16)>`.
  Hanya SOCKS5, metode "no auth" (0x00), perintah CONNECT (0x01), ATYP IPv4 / domain / IPv6.
  Selain itu balas error yang benar (0xFF untuk metode, 0x07 untuk perintah) lalu tutup.
  Balasan sukses dikirim **setelah** `channel_open_direct_tcpip` berhasil; kalau gagal balas
  0x05 (connection refused).
- `forward::start_dynamic(conn, bind, on_event)`: sama dengan `start_local`, bedanya tujuan
  diambil dari `handshake`. Refactor loop accept jadi satu fungsi privat dengan closure "cari
  tujuan" supaya tidak ada dua salinan.
- Tidak ada SOCKS4, tidak ada autentikasi user/password (listener bind ke loopback).
- Test: unit `handshake` lewat `tokio::io::duplex` (IPv4, domain, perintah tidak didukung);
  integrasi `dynamic_forward_connects` = SOCKS CONNECT ke `127.0.0.1:2222`, baca `SSH-2.0-`.
- UI: tambah opsi "Dynamic (SOCKS5)" di select; sembunyikan field tujuan.

### PR 3 — Remote

Satu-satunya bagian yang menambah jalur plumbing baru.

- `Handler` (`client.rs:149`) dapat field
  `remote: Arc<Mutex<HashMap<u32 /* port di server */, RemoteTarget>>>` dengan
  `RemoteTarget { dest: (String, u16), on_event: Arc<dyn Fn(ForwardEvent) + Send + Sync> }`.
  `SshConnection` menyimpan clone `Arc` yang sama. Dibuat di `connect()`; tanda tangan
  `SshConnection::connect` **tidak berubah**.
  Untuk koneksi lewat ProxyJump, yang dipakai adalah `Handler` hop terakhir; sudah benar dengan
  sendirinya karena tunnel memanggil `tcpip_forward` pada handle hop terakhir.
- Override `server_channel_open_forwarded_tcpip`: cari `connected_port` di map. Tidak ada → drop
  `reply` (reject). Ada → **spawn** task (jangan await di callback, karena callback berjalan di
  loop sesi): `TcpStream::connect(dest)`; gagal → `reply.reject(...)` + `Error`; sukses →
  `reply.accept()` lalu `copy_bidirectional` dengan `channel.into_stream()`.
  `ChannelOpenHandle` dan `Channel<Msg>` sudah terbukti `Send + 'static` dan bisa
  di-`accept()` dari task yang di-spawn (lihat "Hasil verifikasi").
- `forward::start_remote(conn, bind, dest, on_event) -> Result<(ForwardHandle, u16)>`:
  `tcpip_forward(bind_host, bind_port)`; port efektif = hasil kalau `bind_port == 0`, kalau tidak
  `bind_port` (port eksplisit memang mengembalikan 0, sudah diuji). Daftarkan di map **sebelum**
  memanggil `tcpip_forward` untuk port eksplisit, supaya koneksi yang masuk cepat tidak di-reject;
  untuk port 0 daftarkan segera setelah port diketahui. `RequestDenied` → "Server menolak remote
  forwarding (cek `AllowTcpForwarding` / `GatewayPorts` di sshd_config)".
- `ForwardHandle` untuk remote: saat drop, hapus dari map lalu spawn
  `cancel_tcpip_forward` (best-effort, abaikan error karena koneksi mungkin sudah putus).
- `TunnelStatus.bound_port` diisi supaya UI bisa menampilkan port yang dipilih server.
- Test integrasi `remote_forward_reaches_local`: `TcpListener` lokal yang menulis `pong`,
  `start_remote` ke port 0 di server, lalu dari koneksi yang sama
  `channel_open_direct_tcpip("127.0.0.1", port_server)` dan baca `pong`. Ini lewat server dan
  kembali via `forwarded-tcpip`, tanpa butuh `nc`/`bash` di dalam container.
- UI: tambah opsi "Remote" di select; label field dibalik ("Port di server" → "Tujuan di
  mesin ini"). Bind host remote berarti alamat di server, dan baru berlaku kalau
  `GatewayPorts` di server mengizinkan; tulis itu di hint field.

### PR 4 — Dokumentasi dan penutupan
- `README.md` bagian Fitur: satu poin "Port forwarding".
- `PLAN.md` §9: F6, port forwarding ✅.
- `docs/architecture.md`: satu paragraf registry tunnel dan alasan koneksi terpisah.
- Tutup #19; komentar di #28 bahwa prasyaratnya sudah ada.

## Hasil verifikasi (2026-12-09)

Diuji dengan program russh 0.65.4 kecil (fitur sama dengan `crates/ssh`: `ring`, `rsa`, `flate2`)
terhadap `lscr.io/linuxserver/openssh-server:latest`:

| Uji | Config default | Setelah sed + restart |
|---|---|---|
| `channel_open_direct_tcpip("127.0.0.1", 2222)` (inti `-L`/`-D`) | gagal, `AdministrativelyProhibited` | OK, baca `SSH-2.0-` |
| `tcpip_forward("127.0.0.1", 0)` (inti `-R`) | gagal, `RequestDenied` | OK, server memilih port |
| Koneksi balik lewat port remote → `server_channel_open_forwarded_tcpip` | — | OK, callback menerima port yang benar, data `pong` sampai |
| `reply.accept()` dari task yang di-spawn | — | OK |
| `tcpip_forward("127.0.0.1", 40123)` (port eksplisit) | — | mengembalikan `0` |

Plus compile-check: `russh::client::ChannelOpenHandle` dan `russh::Channel<client::Msg>`
keduanya `Send + 'static`.

## Di luar cakupan
- Auto-start tunnel saat aplikasi dibuka, auto-reconnect tunnel.
- Forwarding UDP, Unix socket (`streamlocal`), SOCKS4, autentikasi SOCKS.
- Impor `*Forward` dari `~/.ssh/config`.
- Berbagi koneksi tunnel dengan terminal/SFTP.
- Tunnel untuk quick connect (host tidak tersimpan).
- Menghentikan tunnel saat vault dikunci. Perilakunya mengikuti terminal dan SFTP saat ini, yang
  juga tidak diputus saat lock. Kalau itu mau diubah, ubah untuk ketiganya sekaligus.

## Kriteria selesai (dari issue #19)
- [ ] Status tiap tunnel terlihat (aktif, mati, gagal) — `TunnelStatus` + `TunnelsView`
- [ ] Error port dipakai / forwarding ditolak server tampil jelas — pemetaan di PR 1 dan PR 3
- [ ] Listener lokal default hanya bind ke `127.0.0.1` — default model + checkbox eksplisit
- [ ] Mematikan tunnel atau memutus sesi menutup listener — `Drop` + pemantau `is_closed`
- [ ] Ada pengujian terhadap server OpenSSH — tiga test integrasi (local, dynamic, remote)
- [ ] Tunnel tetap bisa dipakai pada host lewat ProxyJump — gratis lewat `connect_host`;
      uji manual sekali dengan host ber-jump

## Verifikasi manual
1. Local: tunnel ke Postgres/MySQL di server, buka dengan klien DB lokal.
2. Dynamic: set proxy SOCKS5 browser ke `127.0.0.1:1080`, buka halaman internal server.
3. Remote: `python -m http.server 8000` lokal, remote `0 → 127.0.0.1:8000`, di server
   `curl 127.0.0.1:<bound_port>`.
4. Matikan Wi-Fi saat tunnel aktif → status jadi gagal dalam ±5 detik, port lokal tertutup.
5. Dua tunnel di host yang sama → hanya satu prompt password.
6. Host lewat ProxyJump → tunnel local tetap jalan.
