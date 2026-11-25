import type { Db } from 'mongodb';

const collection = 'processing_provider_cooldowns';
const minimumMs = 1000;
const maximumMs = 60 * 60_000;
const defaultMs = 60_000;

export function submissionThrottle(status: number, header?: string | null, now = Date.now()): number | undefined {
    if (status !== 429) return;
    const value = header && /^\d+$/.test(header.trim()) ? Number(header) * 1000 : header ? Date.parse(header) - now : NaN;
    return Number.isFinite(value) ? Math.min(maximumMs, Math.max(minimumMs, value)) : defaultMs;
}

export async function readProviderCooldowns(db: Db, now = new Date()) {
    const rows = await db.collection<{ _id: string; until: Date }>(collection).find({ until: { $gt: now } }).limit(8).toArray();
    return new Map(rows.map(row => [row._id, row.until]));
}

export async function recordProviderCooldown(db: Db, provider: string, waitMs: number) {
    if (!Number.isFinite(waitMs) || waitMs <= 0) return;
    const until = new Date(Date.now() + Math.min(waitMs, maximumMs));
    await db.collection<{ _id: string; until: Date }>(collection).updateOne({ _id: provider }, { $max: { until } }, { upsert: true });
}
