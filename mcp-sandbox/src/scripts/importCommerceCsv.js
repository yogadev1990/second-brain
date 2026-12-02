#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { commerceDb } from '../services/commerceDb.js';
import { upsertProductWithConn } from '../services/commerceService.js';

dotenv.config();

/**
 * Parser CSV/TSV ringan yang mendukung tanda kutip ganda (RFC 4180).
 */
export function parseDelimitedText(content, delimiter) {
    const rows = [];
    let currentRow = [];
    let currentField = '';
    let inQuotes = false;

    const text = content.replace(/^\uFEFF/, ''); // strip BOM

    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        const next = text[i + 1];

        if (inQuotes) {
            if (ch === '"' && next === '"') {
                currentField += '"';
                i += 1;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                currentField += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === delimiter) {
            currentRow.push(currentField);
            currentField = '';
        } else if (ch === '\r' && next === '\n') {
            currentRow.push(currentField);
            rows.push(currentRow);
            currentRow = [];
            currentField = '';
            i += 1;
        } else if (ch === '\n' || ch === '\r') {
            currentRow.push(currentField);
            rows.push(currentRow);
            currentRow = [];
            currentField = '';
        } else {
            currentField += ch;
        }
    }

    if (currentField.length > 0 || currentRow.length > 0) {
        currentRow.push(currentField);
        rows.push(currentRow);
    }

    return rows.filter(r => r.some(cell => String(cell).trim() !== ''));
}

export function detectDelimiter(filePath, content) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.tsv' || ext === '.tab') return '\t';
    const firstLine = content.split(/\r?\n/, 1)[0] || '';
    const tabCount = (firstLine.match(/\t/g) || []).length;
    const commaCount = (firstLine.match(/,/g) || []).length;
    return tabCount > commaCount ? '\t' : ',';
}

export function parseNumber(raw, defaultValue = 0) {
    if (raw === undefined || raw === null) return defaultValue;
    let s = String(raw).trim();
    if (!s || s === '-' || s.toLowerCase() === 'n/a') return defaultValue;

    // Bersihkan simbol mata uang, persen, dan spasi
    s = s.replace(/rp\.?/gi, '').replace(/%/g, '').trim();

    // Tangani format angka Indonesia (150.000 atau 150.000,50) vs US (150,000.50)
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) {
        s = s.replace(/\./g, '').replace(',', '.');
    } else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) {
        s = s.replace(/,/g, '');
    } else {
        s = s.replace(/[^\d.-]/g, '');
    }

    const num = Number(s);
    return Number.isFinite(num) ? num : defaultValue;
}

export function normalizeHeader(h) {
    return String(h || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

export function mapSpreadsheetRow(record) {
    const kodeSku = String(record.kode_sku || '').trim();
    const nama = String(record.nama_alat_bahan || record.nama || '').trim();
    const leadTime = Math.max(0, Math.trunc(parseNumber(record.estimasi_lead_time_hari, 0)));
    const statusStokRaw = String(record.status_stok || '').toLowerCase();
    const ketRaw = String(record.keterangan || '').toLowerCase();
    const namaLower = nama.toLowerCase();

    let sistemPengadaan = String(record.sistem_pengadaan || '').trim();
    if (!sistemPengadaan) {
        if (statusStokRaw.includes('po') || statusStokRaw.includes('pre-order') || statusStokRaw.includes('jit') || leadTime > 0) {
            sistemPengadaan = 'po_jit';
        } else if (ketRaw.includes('preloved') || ketRaw.includes('bekas') || namaLower.includes('preloved')) {
            sistemPengadaan = 'preloved';
        } else {
            sistemPengadaan = 'ready_stock';
        }
    }

    let kondisi = String(record.kondisi || '').trim();
    if (!kondisi) {
        kondisi = sistemPengadaan === 'preloved' ? 'Preloved' : 'Baru';
    }

    return {
        kode_sku: kodeSku,
        nama,
        semester: String(record.semester || '').trim(),
        tautan_gambar: String(record.tautan_gambar || '').trim(),
        prioritas_kebutuhan: String(record.prioritas_kebutuhan || 'Sedang').trim() || 'Sedang',
        deskripsi: String(record.keterangan || record.deskripsi || '').trim(),
        estimasi_lead_time_hari: leadTime,
        stok: Math.max(0, Math.trunc(parseNumber(record.stok_saat_ini ?? record.stok, 0))),
        stok_minimum: Math.max(0, Math.trunc(parseNumber(record.stok_minimum, 0))),
        target_stok: Math.max(0, Math.trunc(parseNumber(record.target_stok, 0))),
        harga_beli: Math.max(0, parseNumber(record.harga_beli, 0)),
        harga_jual: Math.max(0, Math.round(parseNumber(record.harga_jual, 0))),
        sistem_pengadaan: sistemPengadaan,
        kondisi,
        tags: record.tags || ''
    };
}

export async function importCommerceFile(filePath, { dryRun = false } = {}) {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
        throw new Error(`File tidak ditemukan: ${absPath}`);
    }

    const content = fs.readFileSync(absPath, 'utf-8');
    const delimiter = detectDelimiter(absPath, content);
    const matrix = parseDelimitedText(content, delimiter);

    if (matrix.length < 2) {
        throw new Error('File CSV/TSV kosong atau tidak memiliki baris data.');
    }

    const headers = matrix[0].map(normalizeHeader);
    const mappedItems = [];
    const skipped = [];

    for (let idx = 1; idx < matrix.length; idx += 1) {
        const row = matrix[idx];
        const record = {};
        for (let c = 0; c < headers.length; c += 1) {
            if (headers[c]) record[headers[c]] = row[c] ?? '';
        }

        const item = mapSpreadsheetRow(record);
        if (!item.kode_sku || !item.nama) {
            skipped.push({ row: idx + 1, reason: 'kode_sku atau nama_alat_bahan kosong' });
            continue;
        }
        mappedItems.push(item);
    }

    if (dryRun) {
        return {
            dry_run: true,
            total_rows: matrix.length - 1,
            valid_items: mappedItems.length,
            skipped_count: skipped.length,
            skipped,
            sample: mappedItems.slice(0, 5)
        };
    }

    const summary = await commerceDb.withTransaction(async (conn) => {
        let inserted = 0;
        let updated = 0;

        for (const item of mappedItems) {
            const res = await upsertProductWithConn(conn, item);
            if (res.action === 'inserted') inserted += 1;
            else updated += 1;
        }

        return {
            dry_run: false,
            total_rows: matrix.length - 1,
            processed: mappedItems.length,
            inserted,
            updated,
            skipped_count: skipped.length,
            skipped
        };
    });

    return summary;
}

function parseCliArgs(argv) {
    const args = { file: null, dryRun: false };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--dry-run') args.dryRun = true;
        else if (a === '--file' || a === '-f') {
            args.file = argv[i + 1];
            i += 1;
        } else if (!a.startsWith('-') && !args.file) {
            args.file = a;
        }
    }
    return args;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isMain) {
    const { file, dryRun } = parseCliArgs(process.argv.slice(2));
    if (!file) {
        console.error('Penggunaan: import-commerce-csv <path-to-csv-or-tsv> [--dry-run]');
        process.exit(1);
    }

    try {
        const result = await importCommerceFile(file, { dryRun });
        console.log(JSON.stringify(result, null, 2));
        await commerceDb.close();
        process.exit(0);
    } catch (err) {
        console.error(`[import-commerce-csv] Gagal: ${err.message}`);
        await commerceDb.close().catch(() => {});
        process.exit(1);
    }
}
