import mysql from 'mysql2/promise';

export const VALID_PENGADAAN = ['po_jit', 'preloved', 'ready_stock', 'contingent'];
export const VALID_KONDISI = ['Baru', 'Preloved'];

/**
 * Konfigurasi koneksi MySQL untuk domain e-commerce (revanda-commerce / toramdb).
 */
export function getDbConfig() {
    return {
        host: process.env.COMMERCE_DB_HOST || 'mysql',
        port: Number(process.env.COMMERCE_DB_PORT || 3306),
        database: process.env.COMMERCE_DB_NAME || 'toramdb',
        user: process.env.COMMERCE_DB_USER || 'root',
        password: process.env.COMMERCE_DB_PASSWORD || 'root2005',
        waitForConnections: true,
        connectionLimit: Number(process.env.COMMERCE_DB_POOL_LIMIT || 10),
        queueLimit: 0,
        decimalNumbers: true
    };
}

export function getTablePrefix() {
    return process.env.COMMERCE_DB_PREFIX || 'blw_';
}

export function formatMysqlDateTime(date = new Date()) {
    return date.toISOString().slice(0, 19).replace('T', ' ');
}

export function slugify(text) {
    return String(text || '')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'produk';
}

export function normalizeTags(tags) {
    if (Array.isArray(tags)) {
        return tags.map(t => String(t).trim()).filter(Boolean).join(', ');
    }
    if (typeof tags === 'string') {
        return tags
            .split(',')
            .map(t => t.trim())
            .filter(Boolean)
            .join(', ');
    }
    return '';
}

export function computeMarginPersen(hargaJual, hargaBeli) {
    const jual = Number(hargaJual) || 0;
    const beli = Number(hargaBeli) || 0;
    if (jual <= 0) return 0;
    return Number((((jual - beli) / jual) * 100).toFixed(2));
}

export function computeStatusStok({ stok, stok_minimum, sistem_pengadaan }) {
    const qty = Number(stok) || 0;
    const minQty = Number(stok_minimum) || 0;
    if (sistem_pengadaan === 'po_jit' && qty <= 0) {
        return 'Pre-Order (JIT)';
    }
    if (qty <= 0) {
        return 'Habis';
    }
    if (qty <= minQty) {
        return 'Menipis';
    }
    return 'Aman';
}

export function computePreorderFields({ sistem_pengadaan, estimasi_lead_time_hari }) {
    const leadTime = Math.max(0, Math.trunc(Number(estimasi_lead_time_hari) || 0));
    const isPreorder = sistem_pengadaan === 'po_jit' || leadTime > 0;
    return {
        preorder: isPreorder ? 1 : 0,
        pohari: isPreorder ? leadTime : 0
    };
}

class CommerceDatabase {
    constructor() {
        this.pool = null;
        this.schemaReady = false;
        this.produkColumnsCache = null;
    }

    getPool() {
        if (!this.pool) {
            this.pool = mysql.createPool(getDbConfig());
        }
        return this.pool;
    }

    async close() {
        if (this.pool) {
            await this.pool.end();
            this.pool = null;
            this.schemaReady = false;
            this.produkColumnsCache = null;
        }
    }

    /**
     * Memastikan tabel pendamping `blw_produk_inventory` tersedia tanpa mengubah `blw_produk`.
     */
    async ensureSchema() {
        if (this.schemaReady) return;
        const pool = this.getPool();
        const prefix = getTablePrefix();
        const inventoryTable = `${prefix}produk_inventory`;

        await pool.query(`
            CREATE TABLE IF NOT EXISTS \`${inventoryTable}\` (
                \`id\` INT NOT NULL AUTO_INCREMENT,
                \`idproduk\` INT NULL,
                \`kode_sku\` VARCHAR(100) NOT NULL,
                \`semester\` VARCHAR(50) NOT NULL DEFAULT '',
                \`sistem_pengadaan\` VARCHAR(50) NOT NULL DEFAULT 'ready_stock',
                \`kondisi\` VARCHAR(30) NOT NULL DEFAULT 'Baru',
                \`tags\` TEXT NULL,
                \`tautan_gambar\` TEXT NULL,
                \`prioritas_kebutuhan\` VARCHAR(50) NOT NULL DEFAULT 'Sedang',
                \`status_stok\` VARCHAR(50) NOT NULL DEFAULT 'Aman',
                \`estimasi_lead_time_hari\` INT NOT NULL DEFAULT 0,
                \`stok_minimum\` INT NOT NULL DEFAULT 0,
                \`target_stok\` INT NOT NULL DEFAULT 0,
                \`harga_beli\` DECIMAL(15,2) NOT NULL DEFAULT 0.00,
                \`margin_keuntungan\` DECIMAL(10,2) NOT NULL DEFAULT 0.00,
                \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (\`id\`),
                UNIQUE KEY \`uq_kode_sku\` (\`kode_sku\`),
                KEY \`idx_idproduk\` (\`idproduk\`),
                KEY \`idx_sistem_pengadaan\` (\`sistem_pengadaan\`),
                KEY \`idx_semester\` (\`semester\`)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);

        this.schemaReady = true;
    }

    /**
     * Membaca metadata kolom `blw_produk` sekali untuk mengisi kolom NOT NULL tanpa default di MySQL 8 strict mode.
     */
    async getProdukRequiredDefaults(conn) {
        if (this.produkColumnsCache) return this.produkColumnsCache;
        const prefix = getTablePrefix();
        const [columns] = await conn.query(`SHOW COLUMNS FROM \`${prefix}produk\``);
        const extraDefaults = {};
        const now = formatMysqlDateTime();

        for (const col of columns) {
            const isAutoInc = String(col.Extra || '').toLowerCase().includes('auto_increment');
            const isNotNullNoDefault = col.Null === 'NO' && col.Default === null && !isAutoInc;
            if (!isNotNullNoDefault) continue;

            const type = String(col.Type || '').toLowerCase();
            if (type.includes('int') || type.includes('decimal') || type.includes('float') || type.includes('double') || type.includes('tinyint')) {
                extraDefaults[col.Field] = 0;
            } else if (type.includes('datetime') || type.includes('timestamp')) {
                extraDefaults[col.Field] = now;
            } else if (type === 'date') {
                extraDefaults[col.Field] = now.slice(0, 10);
            } else {
                extraDefaults[col.Field] = '';
            }
        }

        this.produkColumnsCache = extraDefaults;
        return extraDefaults;
    }

    /**
     * Menjalankan callback di dalam transaksi MySQL.
     */
    async withTransaction(fn) {
        await this.ensureSchema();
        const conn = await this.getPool().getConnection();
        try {
            await conn.beginTransaction();
            const result = await fn(conn);
            await conn.commit();
            return result;
        } catch (err) {
            await conn.rollback();
            throw err;
        } finally {
            conn.release();
        }
    }

    /**
     * Membuat slug unik untuk `blw_produk.url`.
     */
    async generateUniqueSlug(conn, nama, kodeSku, excludeId = null) {
        const prefix = getTablePrefix();
        const produkTable = `${prefix}produk`;
        const base = slugify(nama);
        let candidate = base;

        const checkExists = async (slug) => {
            const sql = excludeId
                ? `SELECT id FROM \`${produkTable}\` WHERE url = ? AND id != ? LIMIT 1`
                : `SELECT id FROM \`${produkTable}\` WHERE url = ? LIMIT 1`;
            const params = excludeId ? [slug, excludeId] : [slug];
            const [rows] = await conn.query(sql, params);
            return rows.length > 0;
        };

        if (!(await checkExists(candidate))) return candidate;

        candidate = `${base}-${slugify(kodeSku)}`;
        if (!(await checkExists(candidate))) return candidate;

        let counter = 2;
        while (await checkExists(`${candidate}-${counter}`)) {
            counter += 1;
        }
        return `${candidate}-${counter}`;
    }
}

export const commerceDb = new CommerceDatabase();
