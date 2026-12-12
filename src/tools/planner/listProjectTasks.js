import ProjectTask from '../../models/ProjectTask.js';

export const declaration = {
    name: 'list_project_tasks',
    description: 'Melihat daftar tugas/roadmap proyek lintas domain (misal: revanda-commerce, second-brain, skripsi, torampedia) beserta status, prioritas, dan next action.',
    parameters: {
        type: 'OBJECT',
        properties: {
            project: {
                type: 'STRING',
                description: 'Filter nama proyek (opsional, misal: "revanda-commerce", "second-brain")'
            },
            status: {
                type: 'STRING',
                enum: ['backlog', 'in_progress', 'blocked', 'done'],
                description: 'Filter status tugas (opsional)'
            },
            include_done: {
                type: 'BOOLEAN',
                description: 'Jika false (default), menyembunyikan tugas yang sudah done kecuali status="done" diminta'
            },
            limit: {
                type: 'INTEGER',
                description: 'Maksimal jumlah tugas yang dikembalikan (default 30)'
            }
        }
    }
};

export async function execute(args = {}) {
    const query = {};
    if (args.project) {
        query.project = new RegExp(`^${String(args.project).trim()}$`, 'i');
    }
    if (args.status) {
        query.status = args.status;
    } else if (!args.include_done) {
        query.status = { $ne: 'done' };
    }

    const limit = Math.min(Math.max(1, Number(args.limit) || 30), 100);
    const tasks = await ProjectTask.find(query)
        .sort({ priority: 1, updatedAt: -1 })
        .limit(limit)
        .lean();

    const summaryByProject = {};
    for (const t of tasks) {
        if (!summaryByProject[t.project]) summaryByProject[t.project] = { backlog: 0, in_progress: 0, blocked: 0, done: 0 };
        summaryByProject[t.project][t.status] = (summaryByProject[t.project][t.status] || 0) + 1;
    }

    return {
        status: 'success',
        total: tasks.length,
        summary_by_project: summaryByProject,
        tasks: tasks.map(t => ({
            id: String(t._id),
            project: t.project,
            title: t.title,
            status: t.status,
            priority: t.priority,
            nextAction: t.nextAction,
            dueDate: t.dueDate,
            notes: t.notes
        }))
    };
}
