import { randomUUID } from 'node:crypto';
import { ObjectId, type Db, type Filter } from 'mongodb';
import { Collections, getMongoDb } from './mongodb';
import type { SupportDelivery, SupportMessageDocument, SupportDeliveryHistory } from './db/support-messages';
import { buildSupportMessageEmailHtml } from './support-email';
import { deliverSupportEmail, sameSupportConfiguration, supportDeliveryConfiguration, SupportDeliveryError, SUPPORT_SEND_TIMEOUT_MS } from './support-message-delivery';
import { publicSitePolicy } from './public-site-policy';

export const SUPPORT_MAX_ATTEMPTS = 5;
export const SUPPORT_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;
export const SUPPORT_DELIVERY_WINDOW_MS = 24 * 60 * 60_000;
export const SUPPORT_LEASE_MS = 2 * 60_000;
type Configuration = NonNullable<ReturnType<typeof supportDeliveryConfiguration>>;

export function prepareSupportDelivery(message: SupportMessageDocument, configuration: Configuration, now = new Date()): SupportDelivery {
    const generation = randomUUID();
    return { generation, ...configuration, subject: `[Callery Support] ${message.subject}`,
        html: buildSupportMessageEmailHtml(message), key: `support/${message._id}/${generation}`,
        messageId: `<support.${message._id}.${generation}@callery.invalid>`, queuedAt: now };
}

export async function saveSupportMessage(input: Pick<SupportMessageDocument, 'authSubject' | 'name' | 'email' | 'subject' | 'message' | 'userAgent' | 'ipAddress'>,
    dependencies?: { db: Db; configuration: ReturnType<typeof supportDeliveryConfiguration>; now?: Date }) {
    const db = dependencies?.db || await getMongoDb();
    const now = dependencies?.now || new Date();
    const configuration = dependencies ? dependencies.configuration : supportDeliveryConfiguration();
    const message: SupportMessageDocument = { ...input, _id: new ObjectId(), createdAt: now,
        deliveryStatus: configuration ? 'pending' : 'skipped', deliveryAttempts: 0 };
    if (configuration) { message.delivery = prepareSupportDelivery(message, configuration, now); message.nextAttemptAt = now; }
    await db.collection<SupportMessageDocument>(Collections.SUPPORT_MESSAGES).insertOne(message);
    return message;
}

type WorkerDependencies = {
    db?: Db;
    configuration?: ReturnType<typeof supportDeliveryConfiguration>;
    send?: typeof deliverSupportEmail;
    now?: () => Date;
    enabled?: boolean;
};

/** Immediate and scheduled workers both require a lease to submit email. */
export async function processSupportMessages(limit = 5, dependencies: WorkerDependencies = {}, messageId?: string) {
    const result = { sent: 0, retried: 0, failed: 0, review: 0 };
    if (!(dependencies.enabled ?? publicSitePolicy().managedEnabled)) return result;
    const db = dependencies.db || await getMongoDb();
    const messages = db.collection<SupportMessageDocument>(Collections.SUPPORT_MESSAGES);
    const clock = dependencies.now || (() => new Date());
    const send = dependencies.send || deliverSupportEmail;
    const startedAt = clock().getTime();
    for (let i = 0; i < Math.min(Math.max(limit, 0), 10); i++) {
        const now = clock();
        if (now.getTime() - startedAt >= 60_000) break;
        const leaseOwner = randomUUID();
        const message = await messages.findOneAndUpdate({ 'delivery.generation': { $exists: true }, ...(messageId ? { _id: new ObjectId(messageId) } : {}), $or: [
            { deliveryStatus: 'pending', nextAttemptAt: { $lte: now } },
            { deliveryStatus: 'sending', leaseUntil: { $lte: now } },
        ] }, { $set: { deliveryStatus: 'sending', leaseOwner, leaseUntil: new Date(now.getTime() + SUPPORT_LEASE_MS) } },
        { sort: { createdAt: 1 }, returnDocument: 'before' });
        if (!message?.delivery) break;
        const delivery = message.delivery;
        const fence = (): Filter<SupportMessageDocument> => ({ _id: message._id, 'delivery.generation': delivery.generation,
            deliveryStatus: 'sending', leaseOwner, leaseUntil: { $gt: clock() } });
        const finish = async (status: 'failed' | 'needs_review', code: string) => {
            const updated = await messages.updateOne(fence(), { $set: { deliveryStatus: status, lastDeliveryError: code },
                $unset: { leaseOwner: '', leaseUntil: '', nextAttemptAt: '' } });
            if (updated.matchedCount) result[status === 'failed' ? 'failed' : 'review']++;
        };
        const abandonedSubmission = message.deliveryStatus === 'sending' && !!delivery.firstSubmittedAt;
        // A later rejection says nothing about the outcome of a prior submission under this key.
        const earlierUnknown = abandonedSubmission || message.lastDeliveryError === 'delivery_unknown';
        if (abandonedSubmission && delivery.provider === 'smtp') { await finish('needs_review', 'delivery_unknown'); continue; }
        const deadline = Math.min(delivery.queuedAt.getTime() + SUPPORT_DELIVERY_WINDOW_MS,
            delivery.firstSubmittedAt ? delivery.firstSubmittedAt.getTime() + SUPPORT_DELIVERY_WINDOW_MS : Infinity);
        if (message.deliveryAttempts >= SUPPORT_MAX_ATTEMPTS || clock().getTime() + SUPPORT_SEND_TIMEOUT_MS >= deadline) {
            await finish(earlierUnknown ? 'needs_review' : 'failed', 'delivery_limit_reached'); continue;
        }
        let configuration: ReturnType<typeof supportDeliveryConfiguration>;
        try { configuration = 'configuration' in dependencies ? dependencies.configuration! : supportDeliveryConfiguration(); }
        catch { await finish('needs_review', 'configuration_changed'); continue; }
        if (!sameSupportConfiguration(delivery, configuration)) { await finish('needs_review', 'configuration_changed'); continue; }
        // Record submission intent before the external side effect. An abandoned
        // SMTP intent is uncertain even if the process died before opening a socket.
        const submission = await messages.updateOne(fence(), { $inc: { deliveryAttempts: 1 },
            $set: { 'delivery.firstSubmittedAt': delivery.firstSubmittedAt || clock() } });
        if (!submission.matchedCount) continue;
        const attempt = message.deliveryAttempts + 1;
        try {
            const receipt = await send(delivery);
            const updated = await messages.updateOne(fence(), { $set: { deliveryStatus: 'sent', emailedAt: clock(),
                ...(receipt.id ? { providerMessageId: receipt.id } : {}) }, $unset: { leaseOwner: '', leaseUntil: '', nextAttemptAt: '', lastDeliveryError: '' } });
            if (updated.matchedCount) result.sent++;
        } catch (error) {
            const failure = error instanceof SupportDeliveryError ? error : new SupportDeliveryError('delivery_unknown', 'unknown', delivery.provider === 'resend');
            const uncertain = earlierUnknown || failure.outcome === 'unknown';
            const code = uncertain ? 'delivery_unknown' : failure.code;
            if (uncertain && delivery.provider === 'smtp') { await finish('needs_review', 'delivery_unknown'); continue; }
            const retryAt = new Date(clock().getTime() + (SUPPORT_RETRY_DELAYS_MS[attempt - 1] || 0));
            if (!failure.retryable || attempt >= SUPPORT_MAX_ATTEMPTS || retryAt.getTime() + SUPPORT_SEND_TIMEOUT_MS >= deadline) {
                await finish(uncertain ? 'needs_review' : 'failed', code); continue;
            }
            const updated = await messages.updateOne(fence(), { $set: { deliveryStatus: 'pending', nextAttemptAt: retryAt,
                lastDeliveryError: code }, $unset: { leaseOwner: '', leaseUntil: '' } });
            if (updated.matchedCount) result.retried++;
        }
    }
    return result;
}

/** Administrative retries create one new generation. */
export async function retrySupportDelivery(input: { id: string; generation: string | null; acknowledgeDuplicate: boolean },
    dependencies: { db: Db; configuration: Configuration; now?: Date }) {
    if (!ObjectId.isValid(input.id)) throw new Error('Invalid support request.');
    const messages = dependencies.db.collection<SupportMessageDocument>(Collections.SUPPORT_MESSAGES);
    const message = await messages.findOne({ _id: new ObjectId(input.id) });
    if (!message) throw new Error('Support request not found.');
    if ((message.delivery?.generation || null) !== input.generation) throw new Error('Delivery changed. Refresh this request before retrying.');
    if (['pending', 'sending', 'sent'].includes(message.deliveryStatus)) {
        throw new Error('This delivery is already queued or sent.');
    }
    const uncertain = message.deliveryStatus === 'needs_review';
    if (uncertain && !input.acknowledgeDuplicate) throw new Error('A previous email may have been delivered. Acknowledge the possible duplicate before retrying.');
    const now = dependencies.now || new Date();
    const delivery = prepareSupportDelivery(message, dependencies.configuration, now);
    const previous: SupportDeliveryHistory = { generation: message.delivery?.generation, status: message.deliveryStatus,
        attempts: message.deliveryAttempts, endedAt: now, ...(message.lastDeliveryError ? { error: 'previous_delivery_failed' } : {}) };
    const update = await messages.updateOne({ _id: message._id, deliveryStatus: message.deliveryStatus, deliveryAttempts: message.deliveryAttempts,
        'delivery.generation': message.delivery?.generation || { $exists: false } }, {
        $set: { delivery, deliveryStatus: 'pending', deliveryAttempts: 0, nextAttemptAt: now },
        $unset: { leaseOwner: '', leaseUntil: '', emailedAt: '', providerMessageId: '', lastDeliveryError: '' },
        $push: { deliveryHistory: { $each: [previous], $slice: -20 } },
    });
    if (!update.matchedCount) throw new Error('Delivery changed. Refresh this request before retrying.');
    return { generation: delivery.generation, recipient: delivery.to };
}
