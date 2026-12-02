import {
    commerceDb,
    getTablePrefix,
    formatMysqlDateTime,
    normalizeTags,
    computeMarginPersen,
    computeStatusStok,
    computePreorderFields,
    VALID_PENGADAAN,
    VALID_KONDISI
} from './commerceDb.js';

function applyPriceRounding(price, roundingNearest) {
    const num = Number(price) || 0;
    if (num <= 0) return 0;
    const step = Number(roundingNearest) || 0;
    if (step > 1) {
        return Math.ceil(num / step) * step;
    }
    return Math.round(num);
}

function buildJoinedSelect(prefix) {
    const p = `${prefix}produk`;
    const i = `${prefix}produk_inventory`;
    return `
        SELECT
            p.id AS idproduk,
            COALESCE(i.kode_sku, p.kode) AS kode_sku,
            p.nama,
            p.url,
            p.deskripsi,
            p.idcat,
            p.berat,
            p.harga AS harga_jual,
            p.stok,
            p.status,
            p.preorder,
            p.pohari,
            p.tglbuat,
            p.tglupdate,
            COALESCE(i.semester, '') AS semester,
            COALESCE(i.sistem_pengadaan, 'ready_stock') AS sistem_pengadaan,
            COALESCE(i.kondisi, 'Baru') AS kondisi,
            COALESCE(i.tags, '') AS tags,
            COALESCE(i.tautan_gambar, '') AS tautan_gambar,
            COALESCE(i.prioritas_kebutuhan, 'Sedang') AS prioritas_kebutuhan,
            COALESCE(i.status_stok, 'Aman') AS status_stok,
            COALESCE(i.estimasi_lead_time_hari, p.pohari, 0) AS estimasi_lead_time_hari,
            COALESCE(i.stok_minimum, 0) AS stok_minimum,
            COALESCE(i.target_stok, 0) AS target_stok,
            COALESCE(i.harga_beli, 0.00) AS harga_beli,
            COALESCE(i.margin_keuntungan, 0.00) AS margin_keuntungan
        FROM \`${p}\` p
        LEFT JOIN \`${i}\` i ON i.idproduk = p.id
    `;
}

export async function listProducts(filters = {}) {
    await commerceDb.ensureSchema();
    const pool = commerceDb.getPool();
    const prefix = getTablePrefix();

    const conditions = [];
    const params = [];

    if (filters.keyword) {
        const kw = `%${String(filters.keyword).trim()}%`;
        conditions.push('(p.nama LIKE ? OR p.kode LIKE ? OR i.kode_sku LIKE ? OR i.tags LIKE ?)');
        params.push(kw, kw, kw, kw);
    }
    if (filters.semester) {
        conditions.push('LOWER(TRIM(COALESCE(i.semester, ""))) = LOWER(TRIM(?))');
        params.push(String(filters.semester));
    }
    if (filters.sistem_pengadaan) {
        conditions.push('COALESCE(i.sistem_pengadaan, "ready_stock") = ?');
        params.push(filters.sistem_pengadaan);
    }
    if (filters.tag) {
        conditions.push('COALESCE(i.tags, "") LIKE ?');
        params.push(`%${String(filters.tag).trim()}%`);
    }
    if (filters.prioritas_kebutuhan) {
        conditions.push('LOWER(TRIM(COALESCE(i.prioritas_kebutuhan, "Sedang"))) = LOWER(TRIM(?))');
        params.push(String(filters.prioritas_kebutuhan));
    }
    if (filters.low_stock_only) {
        conditions.push('p.stok <= COALESCE(i.stok_minimum, 0)');
    }
    if (filters.unpriced_only) {
        conditions.push('p.harga <= 0');
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(1, Math.trunc(Number(filters.limit) || 50)), 500);

    const countSql = `
        SELECT COUNT(*) AS total
        FROM \`${prefix}produk\` p
        LEFT JOIN \`${prefix}produk_inventory\` i ON i.idproduk = p.id
        ${whereClause}
    `;
    const [countRows] = await pool.query(countSql, params);
    const total = Number(countRows[0]?.total || 0);

    const dataSql = `
        ${buildJoinedSelect(prefix)}
        ${whereClause}
        ORDER BY p.id DESC
        LIMIT ?
    `;
    const [rows] = await pool.query(dataSql, [...params, limit]);

    return {
        total,
        count: rows.length,
        products: rows
    };
}

export async function upsertProductWithConn(conn, input) {
    const prefix = getTablePrefix();
    const produkTable = `${prefix}produk`;
    const inventoryTable = `${prefix}produk_inventory`;

    const kodeSku = String(input.kode_sku || '').trim();
    if (!kodeSku) {
        throw new Error('kode_sku wajib diisi.');
    }

    const [existingInvRows] = await conn.query(
        `SELECT * FROM \`${inventoryTable}\` WHERE kode_sku = ? LIMIT 1 FOR UPDATE`,
        [kodeSku]
    );
    const existingInv = existingInvRows[0] || null;

    let existingProd = null;
    if (existingInv?.idproduk) {
        const [prodRows] = await conn.query(
            `SELECT * FROM \`${produkTable}\` WHERE id = ? LIMIT 1 FOR UPDATE`,
            [existingInv.idproduk]
        );
        existingProd = prodRows[0] || null;
    }
    if (!existingProd) {
        const [prodByCode] = await conn.query(
            `SELECT * FROM \`${produkTable}\` WHERE kode = ? LIMIT 1 FOR UPDATE`,
            [kodeSku]
        );
        existingProd = prodByCode[0] || null;
    }

    const nama = (input.nama !== undefined ? String(input.nama).trim() : existingProd?.nama) || '';
    if (!nama) {
        throw new Error(`nama produk wajib diisi untuk SKU baru '${kodeSku}'.`);
    }

    const sistemPengadaan = input.sistem_pengadaan ?? existingInv?.sistem_pengadaan ?? 'ready_stock';
    if (!VALID_PENGADAAN.includes(sistemPengadaan)) {
        throw new Error(`sistem_pengadaan tidak valid: '${sistemPengadaan}'. Harus salah satu dari: ${VALID_PENGADAAN.join(', ')}`);
    }

    const defaultKondisi = sistemPengadaan === 'preloved' ? 'Preloved' : 'Baru';
    const kondisi = input.kondisi ?? existingInv?.kondisi ?? defaultKondisi;
    if (!VALID_KONDISI.includes(kondisi)) {
        throw new Error(`kondisi tidak valid: '${kondisi}'. Harus 'Baru' atau 'Preloved'.`);
    }

    const hargaJual = Math.max(0, Math.round(Number(input.harga_jual ?? existingProd?.harga ?? 0)));
    const hargaBeli = Math.max(0, Number(input.harga_beli ?? existingInv?.harga_beli ?? 0));
    const stok = Math.max(0, Math.trunc(Number(input.stok ?? existingProd?.stok ?? 0)));
    const stokMinimum = Math.max(0, Math.trunc(Number(input.stok_minimum ?? existingInv?.stok_minimum ?? 0)));
    const targetStok = Math.max(0, Math.trunc(Number(input.target_stok ?? existingInv?.target_stok ?? 0)));
    const leadTime = Math.max(0, Math.trunc(Number(input.estimasi_lead_time_hari ?? existingInv?.estimasi_lead_time_hari ?? 0)));

    const deskripsi = input.deskripsi !== undefined ? String(input.deskripsi) : (existingProd?.deskripsi ?? '');
    const idcat = Math.trunc(Number(input.idcat ?? existingProd?.idcat ?? 1));
    const berat = Math.max(0, Math.trunc(Number(input.berat ?? existingProd?.berat ?? 100)));
    const semester = input.semester !== undefined ? String(input.semester).trim() : (existingInv?.semester ?? '');
    const tags = input.tags !== undefined ? normalizeTags(input.tags) : (existingInv?.tags ?? '');
    const tautanGambar = input.tautan_gambar !== undefined ? String(input.tautan_gambar).trim() : (existingInv?.tautan_gambar ?? '');
    const prioritasKebutuhan = input.prioritas_kebutuhan !== undefined
        ? String(input.prioritas_kebutuhan).trim() || 'Sedang'
        : (existingInv?.prioritas_kebutuhan ?? 'Sedang');

    const status = hargaJual <= 0 ? 0 : 1;
    const { preorder, pohari } = computePreorderFields({
        sistem_pengadaan: sistemPengadaan,
        estimasi_lead_time_hari: leadTime
    });
    const marginKeuntungan = computeMarginPersen(hargaJual, hargaBeli);
    const statusStok = computeStatusStok({
        stok,
        stok_minimum: stokMinimum,
        sistem_pengadaan: sistemPengadaan
    });
    const now = formatMysqlDateTime();

    let idproduk;
    let action;

    if (existingProd) {
        idproduk = existingProd.id;
        action = 'updated';
        await conn.query(
            `UPDATE \`${produkTable}\`
             SET tglupdate = ?, nama = ?, kode = ?, deskripsi = ?, idcat = ?, berat = ?,
                 harga = ?, stok = ?, status = ?, pohari = ?, preorder = ?
             WHERE id = ?`,
            [now, nama, kodeSku, deskripsi, idcat, berat, hargaJual, stok, status, pohari, preorder, idproduk]
        );
    } else {
        action = 'inserted';
        const requiredDefaults = await commerceDb.getProdukRequiredDefaults(conn);
        const urlSlug = await commerceDb.generateUniqueSlug(conn, nama, kodeSku);

        const rowData = {
            ...requiredDefaults,
            tglbuat: now,
            tglupdate: now,
            digital: 0,
            akses: '',
            demo: '',
            demoadmin: '',
            nama,
            kode: kodeSku,
            url: urlSlug,
            deskripsi,
            idcat,
            berat,
            harga: hargaJual,
            hargacoret: 0,
            hargareseller: 0,
            hargaagen: 0,
            hargaagensp: 0,
            hargadistri: 0,
            afiliasi: 0,
            minorder: 1,
            stok,
            gudang: 0,
            variasi: '',
            subvariasi: '',
            status,
            pohari,
            preorder
        };

        const cols = Object.keys(rowData);
        const placeholders = cols.map(() => '?').join(', ');
        const colNames = cols.map(c => `\`${c}\``).join(', ');
        const [insertRes] = await conn.query(
            `INSERT INTO \`${produkTable}\` (${colNames}) VALUES (${placeholders})`,
            cols.map(c => rowData[c])
        );
        idproduk = insertRes.insertId;
    }

    await conn.query(
        `INSERT INTO \`${inventoryTable}\`
         (idproduk, kode_sku, semester, sistem_pengadaan, kondisi, tags, tautan_gambar,
          prioritas_kebutuhan, status_stok, estimasi_lead_time_hari, stok_minimum, target_stok,
          harga_beli, margin_keuntungan)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           idproduk = VALUES(idproduk),
           semester = VALUES(semester),
           sistem_pengadaan = VALUES(sistem_pengadaan),
           kondisi = VALUES(kondisi),
           tags = VALUES(tags),
           tautan_gambar = VALUES(tautan_gambar),
           prioritas_kebutuhan = VALUES(prioritas_kebutuhan),
           status_stok = VALUES(status_stok),
           estimasi_lead_time_hari = VALUES(estimasi_lead_time_hari),
           stok_minimum = VALUES(stok_minimum),
           target_stok = VALUES(target_stok),
           harga_beli = VALUES(harga_beli),
           margin_keuntungan = VALUES(margin_keuntungan)`,
        [
            idproduk, kodeSku, semester, sistemPengadaan, kondisi, tags, tautanGambar,
            prioritasKebutuhan, statusStok, leadTime, stokMinimum, targetStok,
            hargaBeli, marginKeuntungan
        ]
    );

    return {
        action,
        idproduk,
        kode_sku: kodeSku,
        nama,
        harga_jual: hargaJual,
        harga_beli: hargaBeli,
        margin_keuntungan: marginKeuntungan,
        stok,
        status,
        status_label: status === 1 ? 'online' : 'draft',
        preorder,
        pohari,
        sistem_pengadaan: sistemPengadaan,
        kondisi,
        status_stok: statusStok
    };
}

export async function upsertProduct(input) {
    return commerceDb.withTransaction(async (conn) => upsertProductWithConn(conn, input));
}

export async function bulkUpdateClassification(input) {
    const items = [];

    if (Array.isArray(input.updates) && input.updates.length > 0) {
        for (const u of input.updates) {
            if (u?.kode_sku) items.push(u);
        }
    }

    if (Array.isArray(input.kode_skus) && input.kode_skus.length > 0) {
        for (const sku of input.kode_skus) {
            items.push({
                kode_sku: sku,
                sistem_pengadaan: input.sistem_pengadaan,
                kondisi: input.kondisi,
                tags: input.tags,
                semester: input.semester,
                prioritas_kebutuhan: input.prioritas_kebutuhan,
                estimasi_lead_time_hari: input.estimasi_lead_time_hari
            });
        }
    }

    if (items.length === 0) {
        throw new Error('Berikan array `updates` atau `kode_skus` yang tidak kosong.');
    }

    return commerceDb.withTransaction(async (conn) => {
        const prefix = getTablePrefix();
        const produkTable = `${prefix}produk`;
        const inventoryTable = `${prefix}produk_inventory`;
        const now = formatMysqlDateTime();

        const updatedSkus = [];
        const notFoundSkus = [];

        for (const item of items) {
            const sku = String(item.kode_sku || '').trim();
            if (!sku) continue;

            const [invRows] = await conn.query(
                `SELECT i.*, p.stok, p.id AS prod_id
                 FROM \`${inventoryTable}\` i
                 LEFT JOIN \`${produkTable}\` p ON p.id = i.idproduk
                 WHERE i.kode_sku = ? LIMIT 1 FOR UPDATE`,
                [sku]
            );

            if (invRows.length === 0) {
                notFoundSkus.push(sku);
                continue;
            }

            const current = invRows[0];
            const sistemPengadaan = item.sistem_pengadaan ?? current.sistem_pengadaan ?? 'ready_stock';
            if (!VALID_PENGADAAN.includes(sistemPengadaan)) {
                throw new Error(`sistem_pengadaan tidak valid untuk SKU '${sku}': '${sistemPengadaan}'`);
            }

            const kondisi = item.kondisi ?? current.kondisi ?? 'Baru';
            if (!VALID_KONDISI.includes(kondisi)) {
                throw new Error(`kondisi tidak valid untuk SKU '${sku}': '${kondisi}'`);
            }

            const tags = item.tags !== undefined ? normalizeTags(item.tags) : current.tags;
            const semester = item.semester !== undefined ? String(item.semester).trim() : current.semester;
            const prioritas = item.prioritas_kebutuhan !== undefined
                ? String(item.prioritas_kebutuhan).trim()
                : current.prioritas_kebutuhan;
            const leadTime = item.estimasi_lead_time_hari !== undefined
                ? Math.max(0, Math.trunc(Number(item.estimasi_lead_time_hari)))
                : Number(current.estimasi_lead_time_hari || 0);

            const { preorder, pohari } = computePreorderFields({
                sistem_pengadaan: sistemPengadaan,
                estimasi_lead_time_hari: leadTime
            });
            const statusStok = computeStatusStok({
                stok: current.stok ?? 0,
                stok_minimum: current.stok_minimum ?? 0,
                sistem_pengadaan: sistemPengadaan
            });

            await conn.query(
                `UPDATE \`${inventoryTable}\`
                 SET sistem_pengadaan = ?, kondisi = ?, tags = ?, semester = ?,
                     prioritas_kebutuhan = ?, estimasi_lead_time_hari = ?, status_stok = ?
                 WHERE id = ?`,
                [sistemPengadaan, kondisi, tags, semester, prioritas, leadTime, statusStok, current.id]
            );

            if (current.idproduk) {
                await conn.query(
                    `UPDATE \`${produkTable}\`
                     SET tglupdate = ?, preorder = ?, pohari = ?
                     WHERE id = ?`,
                    [now, preorder, pohari, current.idproduk]
                );
            }

            updatedSkus.push(sku);
        }

        return {
            updated_count: updatedSkus.length,
            not_found_count: notFoundSkus.length,
            updated_skus: updatedSkus,
            not_found_skus: notFoundSkus
        };
    });
}

export async function adjustStock({ kode_sku, mode, quantity }) {
    const sku = String(kode_sku || '').trim();
    if (!sku) throw new Error('kode_sku wajib diisi.');
    if (!['add', 'subtract', 'set'].includes(mode)) {
        throw new Error("mode harus salah satu dari: 'add', 'subtract', 'set'.");
    }
    const qty = Math.max(0, Math.trunc(Number(quantity)));
    if (!Number.isFinite(qty)) throw new Error('quantity harus berupa angka valid.');

    return commerceDb.withTransaction(async (conn) => {
        const prefix = getTablePrefix();
        const produkTable = `${prefix}produk`;
        const inventoryTable = `${prefix}produk_inventory`;

        const [rows] = await conn.query(
            `SELECT p.id AS idproduk, p.nama, p.stok, i.id AS inv_id,
                    COALESCE(i.stok_minimum, 0) AS stok_minimum,
                    COALESCE(i.sistem_pengadaan, 'ready_stock') AS sistem_pengadaan
             FROM \`${produkTable}\` p
             LEFT JOIN \`${inventoryTable}\` i ON i.idproduk = p.id
             WHERE i.kode_sku = ? OR p.kode = ?
             LIMIT 1 FOR UPDATE`,
            [sku, sku]
        );

        if (rows.length === 0) {
            throw new Error(`Produk dengan kode_sku '${sku}' tidak ditemukan.`);
        }

        const item = rows[0];
        const previousStok = Math.trunc(Number(item.stok) || 0);
        let newStok = previousStok;

        if (mode === 'add') newStok = previousStok + qty;
        else if (mode === 'subtract') newStok = Math.max(0, previousStok - qty);
        else if (mode === 'set') newStok = qty;

        const statusStok = computeStatusStok({
            stok: newStok,
            stok_minimum: item.stok_minimum,
            sistem_pengadaan: item.sistem_pengadaan
        });

        await conn.query(
            `UPDATE \`${produkTable}\` SET stok = ?, tglupdate = ? WHERE id = ?`,
            [newStok, formatMysqlDateTime(), item.idproduk]
        );

        if (item.inv_id) {
            await conn.query(
                `UPDATE \`${inventoryTable}\` SET status_stok = ? WHERE id = ?`,
                [statusStok, item.inv_id]
            );
        }

        return {
            kode_sku: sku,
            nama: item.nama,
            mode,
            quantity: qty,
            previous_stok: previousStok,
            new_stok: newStok,
            stok_minimum: item.stok_minimum,
            status_stok: statusStok
        };
    });
}

export async function getRestockRecommendations(filters = {}) {
    await commerceDb.ensureSchema();
    const pool = commerceDb.getPool();
    const prefix = getTablePrefix();

    const includeBelowTarget = filters.include_below_target !== false;
    const conditions = [
        includeBelowTarget
            ? '(p.stok <= COALESCE(i.stok_minimum, 0) OR p.stok < COALESCE(i.target_stok, 0))'
            : 'p.stok <= COALESCE(i.stok_minimum, 0)'
    ];
    const params = [];

    if (filters.sistem_pengadaan) {
        conditions.push('COALESCE(i.sistem_pengadaan, "ready_stock") = ?');
        params.push(filters.sistem_pengadaan);
    }
    if (filters.semester) {
        conditions.push('LOWER(TRIM(COALESCE(i.semester, ""))) = LOWER(TRIM(?))');
        params.push(String(filters.semester));
    }

    const limit = Math.min(Math.max(1, Math.trunc(Number(filters.limit) || 100)), 500);

    const sql = `
        ${buildJoinedSelect(prefix)}
        WHERE ${conditions.join(' AND ')}
        ORDER BY
            CASE LOWER(COALESCE(i.prioritas_kebutuhan, 'sedang'))
                WHEN 'kritis' THEN 1
                WHEN 'wajib' THEN 1
                WHEN 'tinggi' THEN 2
                WHEN 'sedang' THEN 3
                WHEN 'rendah' THEN 4
                ELSE 5
            END ASC,
            COALESCE(i.estimasi_lead_time_hari, 0) DESC,
            (COALESCE(i.stok_minimum, 0) - p.stok) DESC
        LIMIT ?
    `;

    const [rows] = await pool.query(sql, [...params, limit]);

    let totalQty = 0;
    let totalCost = 0;

    const recommendations = rows.map((row) => {
        const desired = Math.max(Number(row.target_stok) || 0, Number(row.stok_minimum) || 0);
        const orderQty = Math.max(0, desired - (Number(row.stok) || 0));
        const estimasiBiaya = Number((orderQty * (Number(row.harga_beli) || 0)).toFixed(2));
        totalQty += orderQty;
        totalCost += estimasiBiaya;

        return {
            kode_sku: row.kode_sku,
            nama: row.nama,
            semester: row.semester,
            sistem_pengadaan: row.sistem_pengadaan,
            prioritas_kebutuhan: row.prioritas_kebutuhan,
            status_stok: row.status_stok,
            stok_saat_ini: row.stok,
            stok_minimum: row.stok_minimum,
            target_stok: row.target_stok,
            estimasi_lead_time_hari: row.estimasi_lead_time_hari,
            harga_beli: row.harga_beli,
            rekomendasi_order_qty: orderQty,
            estimasi_biaya_restock: estimasiBiaya
        };
    });

    return {
        total_items: recommendations.length,
        total_rekomendasi_order_qty: totalQty,
        total_estimasi_biaya_restock: Number(totalCost.toFixed(2)),
        recommendations
    };
}

export async function analyzePricingAndMargin(filters = {}) {
    await commerceDb.ensureSchema();
    const pool = commerceDb.getPool();
    const prefix = getTablePrefix();

    const includeUnpriced = filters.include_unpriced !== false;
    const conditions = [];
    const params = [];

    if (!includeUnpriced) {
        conditions.push('p.harga > 0');
    }
    if (filters.semester) {
        conditions.push('LOWER(TRIM(COALESCE(i.semester, ""))) = LOWER(TRIM(?))');
        params.push(String(filters.semester));
    }
    if (filters.sistem_pengadaan) {
        conditions.push('COALESCE(i.sistem_pengadaan, "ready_stock") = ?');
        params.push(filters.sistem_pengadaan);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(1, Math.trunc(Number(filters.limit) || 200)), 1000);

    const sql = `
        ${buildJoinedSelect(prefix)}
        ${whereClause}
        ORDER BY p.harga ASC, p.id DESC
        LIMIT ?
    `;

    const [rows] = await pool.query(sql, [...params, limit]);

    let pricedCount = 0;
    let unpricedCount = 0;
    let negativeMarginCount = 0;
    let marginSum = 0;

    let items = rows.map((row) => {
        const hargaJual = Number(row.harga_jual) || 0;
        const hargaBeli = Number(row.harga_beli) || 0;
        const marginAktual = computeMarginPersen(hargaJual, hargaBeli);
        const isUnpriced = hargaJual <= 0;

        if (isUnpriced) {
            unpricedCount += 1;
        } else {
            pricedCount += 1;
            marginSum += marginAktual;
            if (marginAktual <= 0) negativeMarginCount += 1;
        }

        return {
            kode_sku: row.kode_sku,
            nama: row.nama,
            semester: row.semester,
            sistem_pengadaan: row.sistem_pengadaan,
            status: row.status,
            harga_beli: hargaBeli,
            harga_jual: hargaJual,
            margin_aktual_persen: marginAktual,
            unpriced: isUnpriced
        };
    });

    if (filters.min_margin_persen !== undefined) {
        const threshold = Number(filters.min_margin_persen);
        items = items.filter(it => !it.unpriced && it.margin_aktual_persen < threshold);
    }

    return {
        summary: {
            total_items: items.length,
            priced_count: pricedCount,
            unpriced_count: unpricedCount,
            negative_or_zero_margin_count: negativeMarginCount,
            average_margin_persen: pricedCount > 0 ? Number((marginSum / pricedCount).toFixed(2)) : 0
        },
        items
    };
}

async function resolveBulkPriceTargets(conn, input) {
    const prefix = getTablePrefix();
    const produkTable = `${prefix}produk`;
    const inventoryTable = `${prefix}produk_inventory`;

    const explicitMap = new Map();
    const targetSkus = [];

    if (Array.isArray(input.items) && input.items.length > 0) {
        for (const it of input.items) {
            const sku = String(it.kode_sku || '').trim();
            if (!sku) continue;
            explicitMap.set(sku, it);
            targetSkus.push(sku);
        }
    } else if (Array.isArray(input.kode_skus) && input.kode_skus.length > 0) {
        for (const s of input.kode_skus) {
            const sku = String(s || '').trim();
            if (sku) targetSkus.push(sku);
        }
    }

    let rows = [];
    const notFoundSkus = [];

    if (targetSkus.length > 0) {
        const placeholders = targetSkus.map(() => '?').join(', ');
        const [foundRows] = await conn.query(
            `${buildJoinedSelect(prefix)} WHERE COALESCE(i.kode_sku, p.kode) IN (${placeholders})`,
            targetSkus
        );
        const foundBySku = new Map(foundRows.map(r => [r.kode_sku, r]));
        for (const sku of targetSkus) {
            if (foundBySku.has(sku)) rows.push(foundBySku.get(sku));
            else notFoundSkus.push(sku);
        }
    } else {
        const conditions = [];
        const params = [];
        if (input.semester) {
            conditions.push('LOWER(TRIM(COALESCE(i.semester, ""))) = LOWER(TRIM(?))');
            params.push(String(input.semester));
        }
        if (input.sistem_pengadaan) {
            conditions.push('COALESCE(i.sistem_pengadaan, "ready_stock") = ?');
            params.push(input.sistem_pengadaan);
        }
        if (input.unpriced_only) {
            conditions.push('p.harga <= 0');
        }
        if (conditions.length === 0) {
            throw new Error('Berikan `items`, `kode_skus`, atau filter (`semester`, `sistem_pengadaan`, `unpriced_only`).');
        }
        const [foundRows] = await conn.query(
            `${buildJoinedSelect(prefix)} WHERE ${conditions.join(' AND ')} LIMIT 500`,
            params
        );
        rows = foundRows;
    }

    const computed = rows.map((row) => {
        const explicit = explicitMap.get(row.kode_sku) || {};
        const hargaBeliBaru = explicit.new_harga_beli !== undefined
            ? Math.max(0, Number(explicit.new_harga_beli))
            : Number(row.harga_beli || 0);

        const hargaJualLama = Number(row.harga_jual || 0);
        let hargaJualBaru = hargaJualLama;

        if (explicit.new_harga_jual !== undefined) {
            hargaJualBaru = Math.max(0, Math.round(Number(explicit.new_harga_jual)));
        } else if (input.target_margin_persen !== undefined) {
            const marginFrac = Number(input.target_margin_persen) / 100;
            if (marginFrac >= 1) throw new Error('target_margin_persen harus < 100.');
            const raw = hargaBeliBaru / (1 - marginFrac);
            hargaJualBaru = applyPriceRounding(raw, input.rounding_nearest);
        } else if (input.markup_persen !== undefined) {
            const raw = hargaBeliBaru * (1 + Number(input.markup_persen) / 100);
            hargaJualBaru = applyPriceRounding(raw, input.rounding_nearest);
        }

        const marginLama = computeMarginPersen(hargaJualLama, Number(row.harga_beli || 0));
        const marginBaru = computeMarginPersen(hargaJualBaru, hargaBeliBaru);

        return {
            idproduk: row.idproduk,
            kode_sku: row.kode_sku,
            nama: row.nama,
            harga_beli: hargaBeliBaru,
            harga_jual_lama: hargaJualLama,
            harga_jual_baru: hargaJualBaru,
            margin_lama_persen: marginLama,
            margin_baru_persen: marginBaru,
            status_lama: row.status,
            akan_publish: hargaJualBaru > 0 && row.status === 0
        };
    });

    return { computed, notFoundSkus };
}

export async function previewBulkPriceUpdate(input) {
    await commerceDb.ensureSchema();
    const pool = commerceDb.getPool();
    const { computed, notFoundSkus } = await resolveBulkPriceTargets(pool, input);

    return {
        dry_run: true,
        count: computed.length,
        not_found_skus: notFoundSkus,
        previews: computed.map(({ idproduk, status_lama, ...rest }) => rest)
    };
}

export async function applyBulkPriceUpdate(input) {
    const publishIfPriced = input.publish_if_priced !== false;

    return commerceDb.withTransaction(async (conn) => {
        const prefix = getTablePrefix();
        const produkTable = `${prefix}produk`;
        const inventoryTable = `${prefix}produk_inventory`;
        const now = formatMysqlDateTime();

        const { computed, notFoundSkus } = await resolveBulkPriceTargets(conn, input);
        let publishedCount = 0;

        for (const item of computed) {
            if (publishIfPriced) {
                const newStatus = item.harga_jual_baru > 0 ? 1 : 0;
                if (newStatus === 1 && item.status_lama === 0) publishedCount += 1;
                await conn.query(
                    `UPDATE \`${produkTable}\` SET harga = ?, status = ?, tglupdate = ? WHERE id = ?`,
                    [item.harga_jual_baru, newStatus, now, item.idproduk]
                );
            } else {
                await conn.query(
                    `UPDATE \`${produkTable}\` SET harga = ?, tglupdate = ? WHERE id = ?`,
                    [item.harga_jual_baru, now, item.idproduk]
                );
            }

            await conn.query(
                `UPDATE \`${inventoryTable}\`
                 SET harga_beli = ?, margin_keuntungan = ?
                 WHERE kode_sku = ? OR idproduk = ?`,
                [item.harga_beli, item.margin_baru_persen, item.kode_sku, item.idproduk]
            );
        }

        return {
            updated_count: computed.length,
            published_count: publishedCount,
            not_found_skus: notFoundSkus,
            updated_items: computed.map(({ idproduk, status_lama, ...rest }) => rest)
        };
    });
}
