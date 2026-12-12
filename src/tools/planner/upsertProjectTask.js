import ProjectTask from '../../models/ProjectTask.js';

export const declaration = {
    name: 'upsert_project_task',
    description: 'Menambah atau memperbarui tugas/roadmap proyek di MongoDB (gunakan id jika ingin update tugas yang sudah ada, atau project + title untuk membuat/update berdasarkan judul).',
    parameters: {
        type: 'OBJECT',
        properties: {
            id: {
                type: 'STRING',
                description: 'ID tugas MongoDB (opsional, untuk update langsung)'
            },
            project: {
                type: 'STRING',
                description: 'Nama proyek (misal: "revanda-commerce", "second-brain", "skripsi")'
            },
            title: {
                type: 'STRING',
                description: 'Judul singkat tugas/milestone'
            },
            status: {
                type: 'STRING',
                enum: ['backlog', 'in_progress', 'blocked', 'done'],
                description: 'Status tugas (default: backlog)'
            },
            priority: {
                type: 'STRING',
                enum: ['tinggi', 'sedang', 'rendah'],
                description: 'Prioritas tugas (default: sedang)'
            },
            nextAction: {
                type: 'STRING',
                description: 'Langkah konkret berikutnya yang perlu dilakukan'
            },
            notes: {
                type: 'STRING',
                description: 'Catatan tambahan atau blocker'
            },
            dueDate: {
                type: 'STRING',
                description: 'Target tanggal selesai (ISO string, misal "2026-12-20")'
            },
            tags: {
                type: 'ARRAY',
                items: { type: 'STRING' },
                description: 'Tag kategori tugas'
            }
        },
        required: ['project', 'title']
    }
};

export async function execute(args = {}) {
    const project = String(args.project || '').trim();
    const title = String(args.title || '').trim();
    if (!project || !title) {
        throw new Error('Parameter project dan title wajib diisi.');
    }

    const updateFields = {
        project,
        title
    };
    if (args.status !== undefined) updateFields.status = args.status;
    if (args.priority !== undefined) updateFields.priority = args.priority;
    if (args.nextAction !== undefined) updateFields.nextAction = String(args.nextAction);
    if (args.notes !== undefined) updateFields.notes = String(args.notes);
    if (args.dueDate !== undefined) updateFields.dueDate = args.dueDate ? new Date(args.dueDate) : null;
    if (Array.isArray(args.tags)) updateFields.tags = args.tags.map(t => String(t).trim()).filter(Boolean);

    let doc;
    if (args.id) {
        doc = await ProjectTask.findByIdAndUpdate(args.id, { $set: updateFields }, { new: true, runValidators: true });
        if (!doc) throw new Error(`Tugas dengan id '${args.id}' tidak ditemukan.`);
    } else {
        doc = await ProjectTask.findOneAndUpdate(
            { project: new RegExp(`^${project}$`, 'i'), title },
            { $set: updateFields },
            { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
        );
    }

    return {
        status: 'success',
        task: {
            id: String(doc._id),
            project: doc.project,
            title: doc.title,
            status: doc.status,
            priority: doc.priority,
            nextAction: doc.nextAction,
            dueDate: doc.dueDate
        }
    };
}
