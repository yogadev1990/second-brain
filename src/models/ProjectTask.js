import mongoose from 'mongoose';

const projectTaskSchema = new mongoose.Schema({
    project: { type: String, required: true, trim: true, index: true },
    title: { type: String, required: true, trim: true },
    status: {
        type: String,
        enum: ['backlog', 'in_progress', 'blocked', 'done'],
        default: 'backlog',
        index: true
    },
    priority: {
        type: String,
        enum: ['tinggi', 'sedang', 'rendah'],
        default: 'sedang'
    },
    nextAction: { type: String, default: '' },
    notes: { type: String, default: '' },
    dueDate: { type: Date, default: null },
    tags: [{ type: String, trim: true }]
}, { timestamps: true });

projectTaskSchema.index({ project: 1, status: 1 });

export default mongoose.model('ProjectTask', projectTaskSchema);
