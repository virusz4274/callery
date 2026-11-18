'use server';

import { after } from 'next/server';
import { z } from 'zod';
import type { Filter } from 'mongodb';
import { requireCurrentAdmin, parseObjectId } from '@/lib/admin-auth';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { SupportMessageDocument } from '@/lib/db/support-messages';
import { publicSitePolicy } from '@/lib/public-site-policy';
import { supportInboxItem } from '@/lib/support-inbox';
import { processSupportMessages, retrySupportDelivery } from '@/lib/support-message-queue';
import { supportDeliveryConfiguration } from '@/lib/support-message-delivery';
import { logAdminAction } from './audit-log';
import { logger } from '@/lib/logger';

const listSchema = z.object({ page: z.number().int().min(1).max(10000).default(1),
    status: z.enum(['all', 'pending', 'sending', 'sent', 'failed', 'skipped', 'needs_review']).default('all') });
const retrySchema = z.object({ id: z.string().regex(/^[a-f\d]{24}$/i), generation: z.string().uuid().nullable(),
    acknowledgeDuplicate: z.boolean() });

async function authorizeSupport() {
    const admin = await requireCurrentAdmin();
    if (!publicSitePolicy().managedEnabled) throw new Error('Support inbox is available on the managed service.');
    return admin;
}

export async function getSupportMessages(input: { page?: number; status?: string } = {}) {
    await authorizeSupport();
    const { page, status } = listSchema.parse(input);
    const db = await getMongoDb();
    const filter: Filter<SupportMessageDocument> = status === 'all' ? {} : status === 'needs_review' ? { $or: [
        { deliveryStatus: 'needs_review' }, { 'delivery.version': { $ne: 1 }, deliveryStatus: { $in: ['pending', 'sending', 'failed'] } },
    ] } : { deliveryStatus: status };
    const messages = db.collection<SupportMessageDocument>(Collections.SUPPORT_MESSAGES);
    const [rows, total] = await Promise.all([
        messages.find(filter, { projection: { message: 0, 'delivery.html': 0, deliveryHistory: 0, ipAddress: 0, userAgent: 0 } })
            .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 20).limit(20).toArray(),
        messages.countDocuments(filter),
    ]);
    return { messages: rows.map(supportInboxItem), total, page, totalPages: Math.ceil(total / 20) };
}

export async function getSupportMessageDetail(id: string) {
    await authorizeSupport();
    const db = await getMongoDb();
    const message = await db.collection<SupportMessageDocument>(Collections.SUPPORT_MESSAGES).findOne({ _id: parseObjectId(id) });
    if (!message) throw new Error('Support request not found.');
    let retryRecipient: string | null = null;
    try { retryRecipient = supportDeliveryConfiguration()?.to || null; } catch { /* Show disabled retry until email is configured. */ }
    return { ...supportInboxItem(message), message: message.message, retryRecipient };
}

export async function retrySupportMessage(input: { id: string; generation: string | null; acknowledgeDuplicate: boolean }) {
    const admin = await authorizeSupport();
    const parsed = retrySchema.safeParse(input);
    if (!parsed.success) return { success: false as const, error: 'Invalid support delivery request.' };
    let configuration;
    try { configuration = supportDeliveryConfiguration(); } catch { return { success: false as const, error: 'Configure support email before retrying delivery.' }; }
    if (!configuration) return { success: false as const, error: 'Configure support email before retrying delivery.' };
    try {
        const queued = await retrySupportDelivery(parsed.data, { db: await getMongoDb(), configuration });
        await logAdminAction(admin._id.toString(), 'ASYNC_JOB_RETRY', { kind: 'support_delivery', generation: queued.generation,
            previousGeneration: parsed.data.generation, duplicateAcknowledged: parsed.data.acknowledgeDuplicate }, parsed.data.id, 'SYSTEM');
        after(async () => {
            try { await processSupportMessages(1, {}, parsed.data.id); }
            catch { logger.error('[Support] Retry delivery wake failed; request remains queued.'); }
        });
        return { success: true as const };
    } catch (error) {
        const known = ['Invalid support request.', 'Support request not found.', 'Delivery changed. Refresh this request before retrying.',
            'This delivery is already queued or sent.', 'A previous email may have been delivered. Acknowledge the possible duplicate before retrying.'];
        return { success: false as const, error: error instanceof Error && known.includes(error.message) ? error.message : 'Could not queue delivery. Please try again.' };
    }
}
