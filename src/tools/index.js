import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { mcpClient, McpClient } from '../services/mcpClient.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


export const PROJECT_MODES = [
    { id: 'all', label: 'Semua Tools (Auto)', groups: null },
    { id: 'general', label: 'Second Brain (Umum)', groups: ['memori', 'jadwal', 'keuangan', 'eksternal', 'android', 'sandbox'] },
    { id: 'planner', label: 'Planner & Strategist', groups: ['planner', 'memori', 'jadwal'] },
    { id: 'commerce', label: 'Revanda Commerce (Kedokteran Gigi)', groups: ['commerce', 'memori', 'eksternal'] },
    { id: 'devops', label: 'DevOps & VPS', groups: ['vps', 'sandbox', 'memori'] },
    { id: 'iot', label: 'IoT Kamar', groups: ['android', 'memori'] }
];

async function loadTools() {
    const declarations = [];
    const handlers = {};
    const groupMap = {};
    const folders = ['vps', 'android', 'eksternal', 'memori', 'jadwal', 'keuangan', 'planner'];

    console.log(`[Tools Registry] Memulai pemuatan alat-alat Waguri...`);

    for (const folder of folders) {
        const folderPath = path.join(__dirname, folder);
        
        // Buat folder secara otomatis jika belum ada
        if (!fs.existsSync(folderPath)) {
            fs.mkdirSync(folderPath, { recursive: true });
            continue;
        }

        // Cari semua file .js di dalam folder
        const files = fs.readdirSync(folderPath).filter(f => f.endsWith('.js'));
        
        for (const file of files) {
            const filePath = path.join(folderPath, file);
            
            // Konversi absolute path ke file:// URL format agar bisa di import dynamic di Windows
            const fileUrl = pathToFileURL(filePath).href;
            
            try {
                const toolModule = await import(fileUrl);
                
                // Pastikan alat memenuhi Separation of Concerns (punya declaration dan execute)
                if (toolModule.declaration && typeof toolModule.execute === 'function') {
                    declarations.push(toolModule.declaration);
                    handlers[toolModule.declaration.name] = toolModule.execute;
                    groupMap[toolModule.declaration.name] = folder;
                    console.log(`✅ Alat terdaftar: ${toolModule.declaration.name} (${folder}/${file})`);
                } else {
                    console.warn(`⚠️  Peringatan: ${folder}/${file} tidak memiliki export 'declaration' atau 'execute' yang valid.`);
                }
            } catch (err) {
                console.error(`❌ Gagal memuat alat ${folder}/${file}:`, err);
            }
        }
    }
    
    // Pemuatan alat dinamis dari MCP Sandbox Server (jika aktif)
    try {
        const mcpTools = await mcpClient.fetchTools();
        for (const tool of mcpTools) {
            const geminiDecl = McpClient.convertMcpSchemaToGemini(tool);
            declarations.push(geminiDecl);
            handlers[tool.name] = (args) => mcpClient.executeTool(tool.name, args);
            groupMap[tool.name] = tool._projectGroup || 'sandbox';
            console.log(`📦 Alat MCP terdaftar: ${tool.name} (${groupMap[tool.name]})`);
        }
    } catch (mcpErr) {
        console.warn(`[Tools Registry] Melewati pemuatan awal MCP tools: ${mcpErr.message}`);
    }

    return { declarations, handlers, groupMap };
}

// Top-level await diperbolehkan di ES Modules
// Kami load secara dinamis semua tools pada saat modul ini di-import
const registry = await loadTools();

// Ekspor registry yang akan disuntikkan ke Gemini
export const toolDeclarations = registry.declarations;
export const toolHandlers = registry.handlers;
export const toolGroupMap = registry.groupMap;

/**
 * Memfilter deklarasi tools sesuai projectMode yang dipilih dari UI.
 * @param {string} [projectMode='all']
 */
export function getToolsForProject(projectMode = 'all') {
    const mode = PROJECT_MODES.find(m => m.id === projectMode);
    if (!mode || !mode.groups) {
        return toolDeclarations;
    }
    const allowed = new Set(mode.groups);
    return toolDeclarations.filter(decl => allowed.has(toolGroupMap[decl.name] || 'sandbox'));
}

/**
 * Fungsi untuk memperbarui tools dari MCP Sandbox secara on-the-fly tanpa restart
 */
export async function refreshMcpTools() {
    try {
        const mcpTools = await mcpClient.fetchTools();
        for (const tool of mcpTools) {
            const geminiDecl = McpClient.convertMcpSchemaToGemini(tool);
            const existingIdx = toolDeclarations.findIndex(d => d.name === tool.name);
            if (existingIdx >= 0) {
                toolDeclarations[existingIdx] = geminiDecl;
            } else {
                toolDeclarations.push(geminiDecl);
            }
            toolHandlers[tool.name] = (args) => mcpClient.executeTool(tool.name, args);
            toolGroupMap[tool.name] = tool._projectGroup || 'sandbox';
        }
        return { success: true, count: mcpTools.length };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

