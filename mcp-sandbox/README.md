# 🧪 Waguri MCP Sandbox Server

Service kontainer modular eksekutor, *Self-Build Skill* (*Dynamic Skill Factory*), dan MCP Server untuk asisten AI **Waguri (`second-brain`)**.

## Endpoint & Fitur Utama
1. **MCP Standard & REST (`/sse`, `/message`, `/tools`, `/tools/call`)**
   - Jalur komunikasi utama dengan container `secondbrain`.
   - **Self-Build Skill (`sandbox_register_custom_tool`)**: AI dapat menulis, menyimpan permanen, dan memuat ulang tool Python/JavaScript baru di `/workspace/custom_tools/` tanpa me-restart container.
   - **Arbitrary Code Execution (`sandbox_execute_script`)**: Menjalankan Python, Node.js, dan Bash secara terisolasi.
   - **Dynamic Dependency Download (`sandbox_install_dependency`)**: Memasang paket `npm` atau `pip` ke `/workspace`.
   - **Git Sync (`sandbox_git_sync`)**: Menarik repositori tools eksternal.
2. **MCP Commerce (`/mcp/commerce`) — `revanda-commerce`**
   - Menggunakan `StreamableHTTPServerTransport` (`@modelcontextprotocol/sdk`).
   - Terhubung ke MySQL `toramdb` melalui jaringan Docker `proxy-network` (`blw_produk` & `blw_produk_inventory`).
   - Menyediakan 8 tools inventaris & pricing: `list_products`, `upsert_product`, `bulk_update_classification`, `adjust_stock`, `get_restock_recommendations`, `analyze_pricing_and_margin`, `preview_bulk_price_update`, dan `apply_bulk_price_update`.
3. **CLI Bulk Import (`import-commerce-csv`)**
   - Mengimpor file CSV/TSV spreadsheet awal ke `toramdb`:
     ```bash
     npm run import-commerce-csv -- /workspace/data.csv --dry-run
     npm run import-commerce-csv -- /workspace/data.csv
     ```

## Environment Variables
- `PORT`: Port server (default: `4000`)
- `REDIS_HOST`: Host Redis (default: `redis`)
- `REDIS_PORT`: Port Redis (default: `6379`)
- `WORKSPACE_DIR`: Direktori kerja eksekusi (default: `/workspace`)
- `TOOLS_GIT_REPO`: (Opsional) URL Git repository khusus tools
- `GIT_BRANCH`: (Opsional) Branch git (default: `main`)
- `COMMERCE_DB_HOST`: Host MySQL commerce (default: `mysql`)
- `COMMERCE_DB_PORT`: Port MySQL commerce (default: `3306`)
- `COMMERCE_DB_NAME`: Nama database commerce (default: `toramdb`)
- `COMMERCE_DB_USER`: User MySQL commerce (default: `root`)
- `COMMERCE_DB_PASSWORD`: Password MySQL commerce (default: `root2005`)
- `COMMERCE_DB_PREFIX`: Prefix tabel (default: `blw_`)
