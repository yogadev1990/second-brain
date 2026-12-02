import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
    computeMarginPersen,
    computeStatusStok,
    computePreorderFields,
    slugify,
    normalizeTags,
    commerceDb
} from '../src/services/commerceDb.js';
import {
    parseDelimitedText,
    parseNumber,
    mapSpreadsheetRow,
    importCommerceFile
} from '../src/scripts/importCommerceCsv.js';
import { createCommerceRouter } from '../src/routes/commerceMcp.js';

test('commerceDb helpers compute margin, status_stok, preorder, slug, and tags accurately', () => {
    assert.equal(computeMarginPersen(100000, 75000), 25);
    assert.equal(computeMarginPersen(0, 50000), 0);
    assert.equal(computeMarginPersen(50000, 75000), -50);

    assert.equal(computeStatusStok({ stok: 0, stok_minimum: 5, sistem_pengadaan: 'po_jit' }), 'Pre-Order (JIT)');
    assert.equal(computeStatusStok({ stok: 0, stok_minimum: 5, sistem_pengadaan: 'ready_stock' }), 'Habis');
    assert.equal(computeStatusStok({ stok: 5, stok_minimum: 5, sistem_pengadaan: 'ready_stock' }), 'Menipis');
    assert.equal(computeStatusStok({ stok: 10, stok_minimum: 5, sistem_pengadaan: 'ready_stock' }), 'Aman');

    assert.deepEqual(computePreorderFields({ sistem_pengadaan: 'po_jit', estimasi_lead_time_hari: 7 }), { preorder: 1, pohari: 7 });
    assert.deepEqual(computePreorderFields({ sistem_pengadaan: 'ready_stock', estimasi_lead_time_hari: 3 }), { preorder: 1, pohari: 3 });
    assert.deepEqual(computePreorderFields({ sistem_pengadaan: 'ready_stock', estimasi_lead_time_hari: 0 }), { preorder: 0, pohari: 0 });

    assert.equal(slugify('Kaca Mulut No. 4 (Stainless)'), 'kaca-mulut-no-4-stainless');
    assert.equal(normalizeTags(['diagnostik', '  dasar ', '']), 'diagnostik, dasar');
    assert.equal(normalizeTags('konservasi,  endodontik , '), 'konservasi, endodontik');
});

test('importCommerceCsv parses Indonesian currency, TSV/CSV, and spreadsheet headers', async () => {
    assert.equal(parseNumber('Rp 150.000'), 150000);
    assert.equal(parseNumber('Rp. 75.500,50'), 75500.5);
    assert.equal(parseNumber('14 hari'), 14);
    assert.equal(parseNumber('-'), 0);

    const tsv = [
        'semester\tnama_alat_bahan\ttautan_gambar\tprioritas_kebutuhan\tketerangan\tkode_sku\tstatus_stok\testimasi_lead_time_hari\tstok_saat_ini\tstok_minimum\ttarget_stok\tharga_beli\tharga_jual\tmargin_keuntungan',
        'Semester 1\tKaca Mulut No 4\thttps://img.test/km4.jpg\tTinggi\tAlat diagnostik dasar\tKG-KM-004\tAman\t0\t20\t5\t25\tRp 15.000\tRp 25.000\t40%',
        'Semester 3\tPhantom Gigi Preloved\t\tSedang\tKondisi preloved mulus\tKG-PH-001\tPre-Order\t7\t0\t1\t2\tRp 500.000\t0\t0%'
    ].join('\n');

    const parsed = parseDelimitedText(tsv, '\t');
    assert.equal(parsed.length, 3);

    const mappedPo = mapSpreadsheetRow({
        semester: 'Semester 3',
        nama_alat_bahan: 'Phantom Gigi',
        kode_sku: 'KG-PH-001',
        status_stok: 'Pre-Order',
        estimasi_lead_time_hari: '7',
        stok_saat_ini: '0',
        harga_beli: 'Rp 500.000',
        harga_jual: '0'
    });
    assert.equal(mappedPo.sistem_pengadaan, 'po_jit');
    assert.equal(mappedPo.harga_beli, 500000);
    assert.equal(mappedPo.harga_jual, 0);

    const tmpFile = path.join(os.tmpdir(), `commerce-test-${Date.now()}.tsv`);
    fs.writeFileSync(tmpFile, tsv, 'utf-8');
    try {
        const dryRes = await importCommerceFile(tmpFile, { dryRun: true });
        assert.equal(dryRes.dry_run, true);
        assert.equal(dryRes.total_rows, 2);
        assert.equal(dryRes.valid_items, 2);
        assert.equal(dryRes.sample[0].kode_sku, 'KG-KM-004');
        assert.equal(dryRes.sample[1].sistem_pengadaan, 'po_jit');
    } finally {
        fs.unlinkSync(tmpFile);
    }
});

test('StreamableHTTPServerTransport /mcp/commerce exposes all 8 tools and executes mocked tool calls', async () => {
    // Mock MySQL pool untuk verifikasi end-to-end MCP protocol tanpa koneksi MySQL eksternal
    const originalPool = commerceDb.pool;
    const originalSchemaReady = commerceDb.schemaReady;
    commerceDb.schemaReady = true;
    commerceDb.pool = {
        async query(sql) {
            if (sql.includes('COUNT(*) AS total')) {
                return [[{ total: 1 }]];
            }
            return [[{
                idproduk: 1,
                kode_sku: 'KG-TEST-01',
                nama: 'Sonde Halfmoon',
                harga_jual: 35000,
                harga_beli: 20000,
                stok: 12,
                status: 1,
                sistem_pengadaan: 'ready_stock'
            }]];
        },
        async end() {}
    };

    const app = express();
    app.use(express.json());
    app.use('/mcp/commerce', createCommerceRouter());

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}/mcp/commerce`;

    try {
        // 1. Initialize stateful session
        const initRes = await fetch(baseUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json, text/event-stream'
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-03-26',
                    capabilities: {},
                    clientInfo: { name: 'test-client', version: '1.0.0' }
                }
            })
        });
        assert.equal(initRes.status, 200);
        const sessionId = initRes.headers.get('mcp-session-id');
        assert.ok(sessionId, 'Expected mcp-session-id header from StreamableHTTPServerTransport');

        // 2. List tools
        const listRes = await fetch(baseUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json, text/event-stream',
                'mcp-session-id': sessionId
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/list',
                params: {}
            })
        });
        assert.equal(listRes.status, 200);
        const listText = await listRes.text();
        const listJsonLine = listText.split('\n').find(l => l.startsWith('data: '))?.slice(6) || listText;
        const listPayload = JSON.parse(listJsonLine);
        const toolNames = listPayload.result.tools.map(t => t.name).sort();

        assert.deepEqual(toolNames, [
            'adjust_stock',
            'analyze_pricing_and_margin',
            'apply_bulk_price_update',
            'bulk_update_classification',
            'get_restock_recommendations',
            'list_products',
            'preview_bulk_price_update',
            'upsert_product'
        ]);

        // 3. Call list_products
        const callRes = await fetch(baseUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json, text/event-stream',
                'mcp-session-id': sessionId
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: {
                    name: 'list_products',
                    arguments: { limit: 10 }
                }
            })
        });
        assert.equal(callRes.status, 200);
        const callText = await callRes.text();
        const callJsonLine = callText.split('\n').find(l => l.startsWith('data: '))?.slice(6) || callText;
        const callPayload = JSON.parse(callJsonLine);
        const parsedToolOutput = JSON.parse(callPayload.result.content[0].text);
        assert.equal(parsedToolOutput.total, 1);
        assert.equal(parsedToolOutput.products[0].kode_sku, 'KG-TEST-01');
    } finally {
        commerceDb.pool = originalPool;
        commerceDb.schemaReady = originalSchemaReady;
        server.close();
    }
});
