import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { createAgentLogger } from '../core/logger/index.js';

const logger = createAgentLogger('McpClient');

export class McpClient {
    constructor() {
        this.serverUrl = process.env.MCP_SERVER_URL || 'http://localhost:4000';
        this.toolsCache = [];
        this.toolEndpointMap = new Map();
        this.isAvailable = false;
        this.lastChecked = null;
    }

    /**
     * Parse respons Streamable HTTP (bisa berupa JSON langsung atau SSE `data: {...}`)
     */
    static parseStreamableResponse(rawData) {
        if (rawData && typeof rawData === 'object') return rawData;
        if (typeof rawData === 'string') {
            const dataLine = rawData
                .split(/\r?\n/)
                .find(line => line.startsWith('data: '));
            if (dataLine) {
                return JSON.parse(dataLine.slice(6));
            }
            return JSON.parse(rawData);
        }
        return null;
    }

    /**
     * Konversi JSON Schema standar MCP ke format functionDeclaration Gemini
     * @param {object} mcpTool 
     * @returns {object} Gemini FunctionDeclaration
     */
    static convertMcpSchemaToGemini(mcpTool) {
        const { name, description, inputSchema } = mcpTool;

        const resolveType = (value) => {
            if (value.type) return value.type.toUpperCase();
            if (Array.isArray(value.anyOf) && value.anyOf.length > 0) {
                const firstTyped = value.anyOf.find(v => v && v.type && v.type !== 'null');
                if (firstTyped?.type) return firstTyped.type.toUpperCase();
            }
            return 'STRING';
        };

        const convertSchema = (value = {}) => {
            const resolvedType = resolveType(value);
            const node = {
                type: resolvedType,
                description: value.description || ''
            };
            if (value.enum) {
                node.enum = value.enum;
            }
            if (resolvedType === 'OBJECT' && value.properties) {
                node.properties = convertProperties(value.properties);
                if (Array.isArray(value.required) && value.required.length > 0) {
                    node.required = value.required;
                }
            }
            if (resolvedType === 'ARRAY' && value.items) {
                node.items = convertSchema(value.items);
            }
            return node;
        };

        const convertProperties = (props = {}) => {
            const converted = {};
            for (const [key, value] of Object.entries(props)) {
                converted[key] = convertSchema(value);
            }
            return converted;
        };

        return {
            name,
            description: description || `Tool MCP Sandbox: ${name}`,
            parameters: {
                type: 'OBJECT',
                properties: convertProperties(inputSchema?.properties || {}),
                required: inputSchema?.required || []
            }
        };
    }

    /**
     * Ambil daftar tool dari endpoint Streamable HTTP MCP (misal: /mcp/commerce)
     */
    async fetchStreamableTools(endpoint, groupName) {
        const client = axios.create({
            baseURL: this.serverUrl,
            timeout: 5000
        });

        try {
            const response = await client.post(endpoint, {
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/list',
                params: {}
            }, {
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json, text/event-stream'
                }
            });

            const payload = McpClient.parseStreamableResponse(response.data);
            const tools = payload?.result?.tools;
            if (Array.isArray(tools)) {
                return tools.map(t => {
                    this.toolEndpointMap.set(t.name, endpoint);
                    return { ...t, _projectGroup: groupName, _mcpEndpoint: endpoint };
                });
            }
        } catch (err) {
            logger.warn(`⚠️ Gagal memuat tools dari ${endpoint}: ${err.message}`);
        }
        return [];
    }

    /**
     * Ambil daftar tool dari MCP Sandbox Server (termasuk /mcp/commerce)
     */
    async fetchTools() {
        const client = axios.create({
            baseURL: this.serverUrl,
            timeout: 5000
        });

        let baseTools = [];

        try {
            // Coba ambil via endpoint REST cepat terlebih dahulu
            const response = await client.get('/tools');
            if (response.data && Array.isArray(response.data.tools)) {
                baseTools = response.data.tools.map(t => {
                    this.toolEndpointMap.set(t.name, '/tools/call');
                    return { ...t, _projectGroup: 'sandbox' };
                });
                this.isAvailable = true;
                this.lastChecked = new Date();
                logger.info(`✅ Berhasil memuat ${baseTools.length} tools dari MCP Sandbox.`);
            }
        } catch (err) {
            // Jika REST belum merespons, coba JSON-RPC standard
            try {
                const rpcResponse = await client.post('/message', {
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/list',
                    params: {}
                });
                if (rpcResponse.data?.result?.tools) {
                    baseTools = rpcResponse.data.result.tools.map(t => {
                        this.toolEndpointMap.set(t.name, '/tools/call');
                        return { ...t, _projectGroup: 'sandbox' };
                    });
                    this.isAvailable = true;
                    this.lastChecked = new Date();
                    logger.info(`✅ Berhasil memuat ${baseTools.length} tools dari MCP JSON-RPC.`);
                }
            } catch (rpcErr) {
                this.isAvailable = false;
                logger.warn(`⚠️ MCP Sandbox (${this.serverUrl}) sedang offline atau belum siap: ${rpcErr.message}`);
                return [];
            }
        }

        // Muat juga tool dari modular Streamable HTTP MCP (/mcp/commerce)
        const commerceTools = await this.fetchStreamableTools('/mcp/commerce', 'commerce');
        if (commerceTools.length > 0) {
            logger.info(`🛒 Berhasil memuat ${commerceTools.length} tools dari MCP Commerce (/mcp/commerce).`);
        }

        this.toolsCache = [...baseTools, ...commerceTools];
        return this.toolsCache;
    }

    /**
     * Eksekusi tool di dalam kontainer MCP Sandbox (otomatis routing ke /tools/call atau /mcp/commerce)
     * @param {string} toolName 
     * @param {object} args 
     */
    async executeTool(toolName, args = {}) {
        const client = axios.create({
            baseURL: this.serverUrl,
            timeout: 130000 // 130s (mengizinkan eksekusi script sampai 120s)
        });

        const targetEndpoint = this.toolEndpointMap.get(toolName) || '/tools/call';
        logger.info({ toolName, args, targetEndpoint }, `[MCP Client] Meneruskan eksekusi tool ke Sandbox...`);

        try {
            let responseData;
            if (targetEndpoint.startsWith('/mcp/')) {
                const rpcRes = await client.post(targetEndpoint, {
                    jsonrpc: '2.0',
                    id: Date.now(),
                    method: 'tools/call',
                    params: {
                        name: toolName,
                        arguments: args
                    }
                }, {
                    headers: {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json, text/event-stream'
                    }
                });
                const parsed = McpClient.parseStreamableResponse(rpcRes.data);
                if (parsed?.error) {
                    throw new Error(parsed.error.message || 'MCP Streamable HTTP error');
                }
                responseData = parsed?.result;
            } else {
                const response = await client.post('/tools/call', {
                    name: toolName,
                    arguments: args
                });
                responseData = response.data;
            }

            const content = responseData?.content;
            let resultData = null;

            if (Array.isArray(content) && content[0]?.text) {
                try {
                    resultData = JSON.parse(content[0].text);
                } catch (_) {
                    resultData = { result: content[0].text, isError: responseData?.isError || false };
                }
            } else {
                resultData = responseData || { status: 'success' };
            }

            // 1. Ekstraksi otomatis format standar MCP Image: { type: "image", data: "...", mimeType: "image/png" }
            const mcpImage = Array.isArray(content) && content.find(c => c.type === 'image' && c.data);
            if (mcpImage) {
                const mediaDir = path.join(process.cwd(), 'public', 'media');
                if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });

                const ext = mcpImage.mimeType?.includes('png') ? '.png' : '.jpg';
                const fileName = `mcp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}${ext}`;
                const filePath = path.join(mediaDir, fileName);

                fs.writeFileSync(filePath, Buffer.from(mcpImage.data, 'base64'));

                resultData = typeof resultData === 'object' && resultData !== null ? resultData : {};
                resultData.media = {
                    type: 'image',
                    url: `/media/${fileName}`,
                    relativePath: `/media/${fileName}`,
                    caption: resultData.caption || `Hasil visualisasi dari ${toolName}`
                };
            }

            // 2. Ekstraksi jika output tool menyimpan image_base64 di dalam resultData.stdout
            if (resultData && typeof resultData.stdout === 'string' && resultData.stdout.includes('image_base64') && !resultData.image_base64) {
                try {
                    const parsedStdout = JSON.parse(resultData.stdout);
                    if (parsedStdout.image_base64) {
                        resultData.image_base64 = parsedStdout.image_base64;
                        if (parsedStdout.caption) resultData.caption = parsedStdout.caption;
                    }
                } catch (_) {
                    const match = resultData.stdout.match(/"image_base64"\s*:\s*"([^"]+)"/);
                    if (match) {
                        resultData.image_base64 = match[1];
                    }
                }
            }

            // 3. Ekstraksi jika output tool mengembalikan image_base64 di dalam JSON
            if (resultData && typeof resultData === 'object' && resultData.image_base64) {
                const mediaDir = path.join(process.cwd(), 'public', 'media');
                if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });

                const cleanBase64 = resultData.image_base64.replace(/^data:image\/\w+;base64,/, '');
                const fileName = `mcp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.png`;
                const filePath = path.join(mediaDir, fileName);

                fs.writeFileSync(filePath, Buffer.from(cleanBase64, 'base64'));

                resultData.media = {
                    type: 'image',
                    url: `/media/${fileName}`,
                    relativePath: `/media/${fileName}`,
                    caption: resultData.caption || `Hasil visualisasi dari ${toolName}`
                };
                delete resultData.image_base64; // Bersihkan agar hemat token
            }

            // 4. Normalisasi URL media jika BASE_URL disetel
            if (resultData?.media?.url && process.env.BASE_URL) {
                const baseUrl = process.env.BASE_URL.replace(/\/$/, '');
                if (!resultData.media.url.startsWith('http')) {
                    resultData.media.url = `${baseUrl}${resultData.media.url}`;
                }
            }

            return resultData;
        } catch (error) {
            logger.error({ toolName, err: error.message }, `[MCP Client] Eksekusi tool di sandbox gagal.`);
            return {
                status: 'error',
                message: `Gagal menghubungi MCP Sandbox: ${error.message}`
            };
        }
    }
}

export const mcpClient = new McpClient();
