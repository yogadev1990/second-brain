# 🧠 Second Brain — Waguri AI Ecosystem

Asisten AI otonom berbasis **Event-Driven Master–Subagent Architecture** oleh Revanda. Dokumen ini merangkum arsitektur, alur kerja utama, dan panduan operasional agar mudah dipahami dan dirawat oleh *solo developer*.

---

## 1. Gambaran Besar Infrastruktur (`docker-compose.yml`)

Sistem berjalan sebagai 4 container utama yang saling terhubung melalui jaringan internal `waguri-internal` (dan `proxy-network` untuk akses ke layanan eksternal seperti MySQL / reverse proxy):

| Service | Container | Port | Peran |
| :--- | :--- | :--- | :--- |
| `waguri` | `secondbrain` | `3000` | Otak utama (Express + Socket.io + Gemini Function Calling + 5 Agen) |
| `mcp-sandbox` | `waguri-mcp-sandbox` | `4000` | Sandbox eksekusi kode, *Self-Build Skill*, & MCP Server `revanda-commerce` |
| `redis` | `waguri-redis` | `6379` | *Nervous system* (Pub/Sub, RPC antar-agen, streaming log ke chatroom) |
| `mosquitto` | `waguri-mosquitto` | `1883`, `9001` | MQTT Broker untuk perangkat IoT kamar (ESP32-S3, lampu meja, AMOLED) |

---

## 2. Arsitektur Agen (`src/agents/`)

Detail protokol komunikasi tersedia di [AGENTS.md](AGENTS.md). Secara ringkas:

1. **Master Orchestrator** (`src/agents/master/masterAgent.js`)
   - Mengelola percakapan user, memanggil tools Gemini, mengatur **Smart DND** (23:00–05:00 WIB lewat `dndManager.js`), dan **Daily Briefing** (07:00 WIB lewat `dailyBriefing.js`).
2. **The Archivist** (`src/agents/archivist/archivistAgent.js`)
   - Menyimpan memori jangka panjang di **MongoDB** + **Milvus v3.0**, serta melakukan pencarian **Hybrid RRF Search** (`hybridSearch.js`) dengan Gemini Embedding.
3. **The Watchdog** (`src/agents/watchdog/watchdogAgent.js`)
   - Memantau kesehatan container Docker host (`/var/run/docker.sock`) dan melakukan *auto-restart*.
   - Jika container target crash berulang ($\ge 2\times$), Watchdog memicu **Dynamic Ephemeral Subagent** (`waguri-coder-base:latest`) untuk perbaikan mandiri (*self-healing*) lalu menghancurkan container ephemeral tersebut setelah selesai.
4. **The Caretaker** (`src/agents/caretaker/caretakerAgent.js`)
   - Jembatan IoT dua arah antara Redis dan Eclipse Mosquitto MQTT.
5. **Content & E-Commerce** (`src/agents/sync-commerce/syncCommerceAgent.js`)
   - Sinkronisasi catatan ke file Markdown (`/app/shared/wiki_content`) dan penangkap webhook transaksi toko online.

### Cron Jobs (`src/cron/`)
- `injeksi_sholat.js`, `jantung_kognitif.js`, `reset_harian.js`, `reset_bulanan.js`, `watchdog_statis.js`, `watchdog_prediktif.js`.

---

## 3. Workflow `waguri-mcp-sandbox` (Port `4000`)

`mcp-sandbox` memiliki **dua jalur MCP yang terpisah dan tidak saling mengganggu**:

### A. Jalur Bawaan & *Self-Build Skill* (`/sse`, `/message`, `/tools`, `/tools/call`)
Digunakan oleh otak utama `secondbrain` melalui `src/services/mcpClient.js` (`MCP_SERVER_URL=http://mcp-sandbox:4000`).

Alur **Self-Build Skill (Dynamic Skill Factory)**:
1. Saat Waguri membutuhkan kemampuan baru yang belum ada, AI memanggil tool `sandbox_register_custom_tool` di `mcp-sandbox/src/handlers/toolRegistry.js`.
2. Sandbox menyimpan script Python/JavaScript dan file metadata `.json`-nya secara permanen ke volume `mcp-workspace` (`/workspace/custom_tools/`).
3. `toolRegistry.loadCustomTools()` langsung memuat tool baru tersebut ke registry sehingga bisa dipanggil berulang kali lewat `/tools/call` atau `/sse` bahkan setelah container restart.
4. Tool bawaan lain di registry ini: `sandbox_execute_script`, `sandbox_install_dependency`, `sandbox_git_sync`, `sandbox_list_files`, dan `generate_brat_sticker`.

### B. Jalur E-Commerce Kedokteran Gigi (`/mcp/commerce`)
Server MCP modular berbasis `StreamableHTTPServerTransport` (`@modelcontextprotocol/sdk`) untuk mengelola inventaris & harga **revanda-commerce** pada database MySQL `toramdb` (jaringan `proxy-network`, host `mysql:3306`, prefix tabel `blw_`).

- **Tabel utama web toko (`blw_produk`)**: Tidak diubah strukturnya. Penambahan produk menyertakan seluruh nilai default `NOT NULL` yang diwajibkan MySQL 8 strict mode. Produk dengan `harga <= 0` otomatis berstatus draft (`status = 0`), dan produk `po_jit` / `lead_time > 0` otomatis berstatus `preorder = 1`.
- **Tabel operasional & HPP (`blw_produk_inventory`)**: Auto-create (`CREATE TABLE IF NOT EXISTS`) untuk menyimpan `kode_sku`, `semester`, `sistem_pengadaan` (`po_jit`, `preloved`, `ready_stock`, `contingent`), `kondisi`, `tags`, `tautan_gambar`, `prioritas_kebutuhan`, `status_stok`, `estimasi_lead_time_hari`, `stok_minimum`, `target_stok`, `harga_beli`, dan `margin_keuntungan`.
- **8 Tools di `/mcp/commerce`**:
  1. `list_products` — Filter keyword, semester, sistem pengadaan, tag, prioritas, stok menipis, atau belum berharga.
  2. `upsert_product` — Tambah/update transaksional ke `blw_produk` + `blw_produk_inventory`.
  3. `bulk_update_classification` — Pengelompokan massal SKU (`sistem_pengadaan`, `kondisi`, `tags`, `semester`, `prioritas_kebutuhan`, `estimasi_lead_time_hari`).
  4. `adjust_stock` — Mode `add` | `subtract` | `set` dengan update otomatis `status_stok`.
  5. `get_restock_recommendations` — Daftar item `stok <= stok_minimum` / `< target_stok` lengkap dengan `rekomendasi_order_qty` & `estimasi_biaya_restock`.
  6. `analyze_pricing_and_margin` — Analisis margin aktual & daftar item yang belum diberi harga (`include_unpriced: true`).
  7. `preview_bulk_price_update` — Simulasi *dry-run* perubahan harga & margin sebelum eksekusi.
  8. `apply_bulk_price_update` — Eksekusi update harga + margin, dengan opsi `publish_if_priced: true` (`status = 1`).

---

## 4. Perintah Penting untuk Solo Dev

### Menjalankan Seluruh Stack (Docker)
```bash
docker compose up -d --build
```

### Menjalankan Unit Test
- **Test Otak Utama (`second-brain`):**
  ```bash
  npm test
  ```
- **Test Modul MCP Commerce (`mcp-sandbox`):**
  ```bash
  cd mcp-sandbox
  node --test tests/commerceMcp.test.js
  ```

### Import Awal 100+ Data Spreadsheet ke `toramdb`
Siapkan file CSV atau TSV dengan header:
`semester, nama_alat_bahan, tautan_gambar, prioritas_kebutuhan, keterangan, kode_sku, status_stok, estimasi_lead_time_hari, stok_saat_ini, stok_minimum, target_stok, harga_beli, harga_jual, margin_keuntungan`

```bash
# Dry-run (validasi parsing tanpa menulis ke database)
docker exec -it waguri-mcp-sandbox npm run import-commerce-csv -- /workspace/data.csv --dry-run

# Eksekusi import ke toramdb
docker exec -it waguri-mcp-sandbox npm run import-commerce-csv -- /workspace/data.csv
```
