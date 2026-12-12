import ServerMetrics from '../models/ServerMetrics.js';

/**
 * Mencatat pemakaian token (input, output/thinking, total, dan porsi cron) ke MongoDB ServerMetrics.
 * Menerima format internal `tokenUsage` ({ promptTokens, candidatesTokens, totalTokens })
 * maupun `usageMetadata` mentah dari SDK @google/genai ({ promptTokenCount, candidatesTokenCount, totalTokenCount }).
 *
 * @param {object} usage
 * @param {{ source?: 'chat' | 'cron' }} [options]
 */
export async function recordTokenUsage(usage, { source = 'chat' } = {}) {
    if (!usage || typeof usage !== 'object') return;

    const inputTokens = Number(usage.promptTokens ?? usage.promptTokenCount ?? 0) || 0;
    const outputTokens = Number(usage.candidatesTokens ?? usage.candidatesTokenCount ?? 0) || 0;
    const totalTokens = Number(usage.totalTokens ?? usage.totalTokenCount ?? (inputTokens + outputTokens)) || 0;

    if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0) return;

    const incFields = {
        monthlyTokenUsage: totalTokens,
        monthlyInputTokens: inputTokens,
        monthlyOutputTokens: outputTokens
    };

    if (source === 'cron') {
        incFields.monthlyCronTokens = totalTokens;
    }

    try {
        await ServerMetrics.findOneAndUpdate(
            { type: 'global' },
            { $inc: incFields },
            { upsert: true }
        );
    } catch (err) {
        console.warn(`[TokenTracker] Gagal mencatat token ke ServerMetrics: ${err.message}`);
    }
}
