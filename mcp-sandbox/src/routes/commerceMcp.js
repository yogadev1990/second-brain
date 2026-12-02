import express from 'express';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
    listProducts,
    upsertProduct,
    bulkUpdateClassification,
    adjustStock,
    getRestockRecommendations,
    analyzePricingAndMargin,
    previewBulkPriceUpdate,
    applyBulkPriceUpdate
} from '../services/commerceService.js';

const PENGADAAN_ENUM = z.enum(['po_jit', 'preloved', 'ready_stock', 'contingent']);
const KONDISI_ENUM = z.enum(['Baru', 'Preloved']);

function wrapToolHandler(fn) {
    return async (args) => {
        try {
            const result = await fn(args || {});
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(result, null, 2)
                    }
                ]
            };
        } catch (err) {
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({ status: 'error', message: err.message }, null, 2)
                    }
                ],
                isError: true
            };
        }
    };
}

export function createCommerceMcpServer() {
    const server = new McpServer({
        name: 'revanda-commerce',
        version: '1.0.0'
    });

    // 1. list_products
    server.registerTool(
        'list_products',
        {
            description: 'Daftar produk alat praktikum kedokteran gigi dengan filter keyword, semester, sistem_pengadaan, tag, prioritas_kebutuhan, low_stock_only, unpriced_only, dan limit.',
            inputSchema: {
                keyword: z.string().optional().describe('Kata kunci pencarian di nama, kode SKU, atau tags'),
                semester: z.string().optional().describe('Filter semester (misal: "Semester 1", "S3")'),
                sistem_pengadaan: PENGADAAN_ENUM.optional().describe('Filter sistem pengadaan: po_jit | preloved | ready_stock | contingent'),
                tag: z.string().optional().describe('Filter berdasarkan tag tertentu'),
                prioritas_kebutuhan: z.string().optional().describe('Filter prioritas kebutuhan (misal: Tinggi, Sedang, Rendah, Wajib)'),
                low_stock_only: z.boolean().optional().describe('Jika true, hanya tampilkan item dengan stok <= stok_minimum'),
                unpriced_only: z.boolean().optional().describe('Jika true, hanya tampilkan item yang belum diberi harga jual (harga <= 0)'),
                limit: z.number().int().positive().max(500).optional().describe('Maksimal jumlah item yang dikembalikan (default 50)')
            }
        },
        wrapToolHandler(listProducts)
    );

    // 2. upsert_product
    server.registerTool(
        'upsert_product',
        {
            description: 'Tambah atau perbarui produk berdasarkan kode_sku secara transaksional ke blw_produk dan blw_produk_inventory. Auto-draft (status=0) jika harga_jual <= 0, dan auto-set preorder=1 & pohari jika po_jit atau lead_time > 0.',
            inputSchema: {
                kode_sku: z.string().min(1).describe('Kode SKU unik produk'),
                nama: z.string().optional().describe('Nama alat/bahan praktikum (wajib untuk SKU baru)'),
                deskripsi: z.string().optional().describe('Deskripsi/keterangan produk'),
                idcat: z.number().int().optional().describe('ID kategori di blw_produk (default 1)'),
                berat: z.number().int().nonnegative().optional().describe('Berat dalam gram (default 100)'),
                harga_jual: z.number().nonnegative().optional().describe('Harga jual (int). <= 0 otomatis draft (status=0)'),
                harga_beli: z.number().nonnegative().optional().describe('Harga beli / HPP modal'),
                stok: z.number().int().nonnegative().optional().describe('Jumlah stok saat ini'),
                stok_minimum: z.number().int().nonnegative().optional().describe('Batas stok minimum'),
                target_stok: z.number().int().nonnegative().optional().describe('Target stok ideal'),
                semester: z.string().optional().describe('Semester mata kuliah praktikum'),
                sistem_pengadaan: PENGADAAN_ENUM.optional().describe('po_jit | preloved | ready_stock | contingent'),
                kondisi: KONDISI_ENUM.optional().describe('Baru | Preloved'),
                tags: z.union([z.string(), z.array(z.string())]).optional().describe('Tags dipisah koma atau array string'),
                tautan_gambar: z.string().optional().describe('URL gambar produk'),
                prioritas_kebutuhan: z.string().optional().describe('Prioritas kebutuhan (misal: Tinggi, Sedang, Rendah)'),
                estimasi_lead_time_hari: z.number().int().nonnegative().optional().describe('Estimasi waktu pengadaan (hari)')
            }
        },
        wrapToolHandler(upsertProduct)
    );

    // 3. bulk_update_classification
    server.registerTool(
        'bulk_update_classification',
        {
            description: 'Update massal sistem_pengadaan, kondisi, tags, semester, prioritas_kebutuhan, dan estimasi_lead_time_hari untuk banyak SKU sekaligus.',
            inputSchema: {
                updates: z.array(z.object({
                    kode_sku: z.string().min(1),
                    sistem_pengadaan: PENGADAAN_ENUM.optional(),
                    kondisi: KONDISI_ENUM.optional(),
                    tags: z.union([z.string(), z.array(z.string())]).optional(),
                    semester: z.string().optional(),
                    prioritas_kebutuhan: z.string().optional(),
                    estimasi_lead_time_hari: z.number().int().nonnegative().optional()
                })).optional().describe('Daftar objek update per SKU'),
                kode_skus: z.array(z.string().min(1)).optional().describe('Daftar SKU jika ingin menerapkan nilai klasifikasi yang sama secara massal'),
                sistem_pengadaan: PENGADAAN_ENUM.optional(),
                kondisi: KONDISI_ENUM.optional(),
                tags: z.union([z.string(), z.array(z.string())]).optional(),
                semester: z.string().optional(),
                prioritas_kebutuhan: z.string().optional(),
                estimasi_lead_time_hari: z.number().int().nonnegative().optional()
            }
        },
        wrapToolHandler(bulkUpdateClassification)
    );

    // 4. adjust_stock
    server.registerTool(
        'adjust_stock',
        {
            description: 'Sesuaikan stok produk (add | subtract | set) berdasarkan kode_sku dan perbarui status_stok otomatis (Pre-Order (JIT), Habis, Menipis, Aman).',
            inputSchema: {
                kode_sku: z.string().min(1).describe('Kode SKU produk'),
                mode: z.enum(['add', 'subtract', 'set']).describe('Mode penyesuaian stok: add | subtract | set'),
                quantity: z.number().int().nonnegative().describe('Jumlah perubahan atau nilai stok baru')
            }
        },
        wrapToolHandler(adjustStock)
    );

    // 5. get_restock_recommendations
    server.registerTool(
        'get_restock_recommendations',
        {
            description: 'Daftar item dengan stok <= stok_minimum (atau < target_stok), diurutkan berdasar prioritas & lead time, lengkap dengan rekomendasi_order_qty dan estimasi_biaya_restock.',
            inputSchema: {
                sistem_pengadaan: PENGADAAN_ENUM.optional().describe('Filter sistem pengadaan'),
                semester: z.string().optional().describe('Filter semester'),
                include_below_target: z.boolean().optional().describe('Sertakan item dengan stok < target_stok (default true)'),
                limit: z.number().int().positive().max(500).optional().describe('Maksimal hasil (default 100)')
            }
        },
        wrapToolHandler(getRestockRecommendations)
    );

    // 6. analyze_pricing_and_margin
    server.registerTool(
        'analyze_pricing_and_margin',
        {
            description: 'Analisis harga jual, HPP, dan margin aktual ((harga_jual - harga_beli) / harga_jual) * 100. Mendukung include_unpriced=true untuk mendata item yang belum diberi harga.',
            inputSchema: {
                include_unpriced: z.boolean().optional().describe('Sertakan item dengan harga_jual <= 0 (default true)'),
                semester: z.string().optional().describe('Filter semester'),
                sistem_pengadaan: PENGADAAN_ENUM.optional().describe('Filter sistem pengadaan'),
                min_margin_persen: z.number().optional().describe('Jika diisi, hanya tampilkan item priced dengan margin < nilai ini'),
                limit: z.number().int().positive().max(1000).optional().describe('Maksimal hasil (default 200)')
            }
        },
        wrapToolHandler(analyzePricingAndMargin)
    );

    // 7. preview_bulk_price_update
    server.registerTool(
        'preview_bulk_price_update',
        {
            description: 'Dry-run (tanpa mengubah DB) untuk melihat perbandingan harga_beli, harga_jual_lama, harga_jual_baru, margin_lama_persen, dan margin_baru_persen sebelum eksekusi.',
            inputSchema: {
                items: z.array(z.object({
                    kode_sku: z.string().min(1),
                    new_harga_jual: z.number().nonnegative().optional(),
                    new_harga_beli: z.number().nonnegative().optional()
                })).optional().describe('Daftar harga baru eksplisit per SKU'),
                kode_skus: z.array(z.string().min(1)).optional().describe('Daftar SKU target jika memakai aturan target_margin_persen / markup_persen'),
                semester: z.string().optional().describe('Filter semester jika tidak menyebut SKU satu per satu'),
                sistem_pengadaan: PENGADAAN_ENUM.optional().describe('Filter sistem pengadaan'),
                unpriced_only: z.boolean().optional().describe('Hanya targetkan item yang belum diberi harga'),
                target_margin_persen: z.number().max(99.9).optional().describe('Hitung harga jual baru dari HPP agar mencapai margin % target'),
                markup_persen: z.number().optional().describe('Hitung harga jual baru dari HPP + markup %'),
                rounding_nearest: z.number().int().positive().optional().describe('Pembulatan ke atas ke kelipatan terdekat (misal 500 atau 1000)')
            }
        },
        wrapToolHandler(previewBulkPriceUpdate)
    );

    // 8. apply_bulk_price_update
    server.registerTool(
        'apply_bulk_price_update',
        {
            description: 'Eksekusi transaksi update harga_jual & harga_beli + hitung ulang margin_keuntungan, dengan opsi publish_if_priced=true (otomatis set status=1 jika harga_jual_baru > 0).',
            inputSchema: {
                items: z.array(z.object({
                    kode_sku: z.string().min(1),
                    new_harga_jual: z.number().nonnegative().optional(),
                    new_harga_beli: z.number().nonnegative().optional()
                })).optional().describe('Daftar harga baru eksplisit per SKU'),
                kode_skus: z.array(z.string().min(1)).optional().describe('Daftar SKU target jika memakai aturan target_margin_persen / markup_persen'),
                semester: z.string().optional(),
                sistem_pengadaan: PENGADAAN_ENUM.optional(),
                unpriced_only: z.boolean().optional(),
                target_margin_persen: z.number().max(99.9).optional(),
                markup_persen: z.number().optional(),
                rounding_nearest: z.number().int().positive().optional(),
                publish_if_priced: z.boolean().optional().describe('Jika true (default), otomatis ubah blw_produk.status=1 bila harga_jual_baru > 0')
            }
        },
        wrapToolHandler(applyBulkPriceUpdate)
    );

    return server;
}

export function createCommerceRouter() {
    const router = express.Router();
    const sessions = new Map();

    router.post('/', async (req, res) => {
        const sessionId = req.headers['mcp-session-id'];

        try {
            // Stateful session reuse
            if (sessionId && sessions.has(sessionId)) {
                const { transport } = sessions.get(sessionId);
                await transport.handleRequest(req, res, req.body);
                return;
            }

            const isInit = req.body && (req.body.method === 'initialize' || (Array.isArray(req.body) && req.body.some(m => m?.method === 'initialize')));

            if (sessionId && !sessions.has(sessionId)) {
                res.status(404).json({
                    jsonrpc: '2.0',
                    error: { code: -32001, message: 'Session not found' },
                    id: null
                });
                return;
            }

            if (isInit) {
                const server = createCommerceMcpServer();
                const transport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: () => randomUUID(),
                    onsessioninitialized: (sid) => {
                        sessions.set(sid, { server, transport });
                    }
                });

                transport.onclose = () => {
                    if (transport.sessionId) {
                        sessions.delete(transport.sessionId);
                    }
                    server.close().catch(() => {});
                };

                await server.connect(transport);
                await transport.handleRequest(req, res, req.body);
                return;
            }

            // Stateless fallback for direct requests without mcp-session-id
            const server = createCommerceMcpServer();
            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: undefined
            });
            res.on('close', () => {
                transport.close().catch(() => {});
                server.close().catch(() => {});
            });
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        } catch (err) {
            console.error('[MCP Commerce] Request error:', err);
            if (!res.headersSent) {
                res.status(500).json({
                    jsonrpc: '2.0',
                    error: { code: -32603, message: err.message },
                    id: null
                });
            }
        }
    });

    router.get('/', async (req, res) => {
        const sessionId = req.headers['mcp-session-id'];
        if (!sessionId || !sessions.has(sessionId)) {
            res.status(400).json({
                jsonrpc: '2.0',
                error: { code: -32000, message: 'Missing or invalid mcp-session-id header' },
                id: null
            });
            return;
        }
        const { transport } = sessions.get(sessionId);
        await transport.handleRequest(req, res);
    });

    router.delete('/', async (req, res) => {
        const sessionId = req.headers['mcp-session-id'];
        if (!sessionId || !sessions.has(sessionId)) {
            res.status(404).json({
                jsonrpc: '2.0',
                error: { code: -32001, message: 'Session not found' },
                id: null
            });
            return;
        }
        const { transport } = sessions.get(sessionId);
        await transport.handleRequest(req, res);
    });

    return router;
}
