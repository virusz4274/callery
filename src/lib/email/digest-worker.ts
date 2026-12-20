import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';
import { definiteEmailRejection } from './types';
import { collectDigestStats, digestWindow, sendDigestEmail } from './notifications';

const retryDelaySeconds = 10 * 60;

export async function processActivityDigest(now = new Date(), limit = 20, wakeRetry?: (delaySeconds: number) => Promise<void>) {
    const windows = [digestWindow('weekly', now), digestWindow('monthly', now)].filter(window => window !== null);
    const result = { sent: 0, skipped: 0, failed: 0, uncertain: 0, retryScheduled: 0, more: false };
    if (!windows.length) return result;

    let retryWakeSent = false;
    const day = new Date(now).toISOString().slice(0, 10);
    const users = (await getMongoDb()).collection<User & { activityDigestAttemptDay?: string; activityDigestRetryAt?: Date }>(Collections.USERS);
    const eligible = { disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true }, teamInvitationPending: { $ne: true } };
    const unattempted = { $or: [
        { activityDigestAttemptDay: { $exists: false } }, { activityDigestAttemptDay: { $lt: day } },
        { activityDigestAttemptDay: day, activityDigestRetryAt: { $lte: now } },
    ] };
    const candidates = await users.find({ ...eligible, ...unattempted,
        'notificationSettings.activityDigest': { $in: windows.map(window => window.period) },
    }).sort({ activityDigestAttemptDay: 1, _id: 1 }).limit(limit + 1).toArray();
    const deadline = Date.now() + 45_000;
    for (const candidate of candidates.slice(0, limit)) {
        if (Date.now() >= deadline) return { ...result, more: true };
        const window = windows.find(item => item.period === candidate.notificationSettings.activityDigest);
        if (!window) continue;
        const stats = await collectDigestStats(candidate.authSubject, window.since, window.until);
        // SMTP cannot deduplicate an interrupted send. Claim the period before sending so a repeated cron will not deliver twice.
        const user = await users.findOneAndUpdate({ _id: candidate._id, ...eligible, ...unattempted,
            'notificationSettings.activityDigest': window.period,
        }, { $set: { activityDigestAttemptDay: day }, $unset: { activityDigestRetryAt: '' } }, { returnDocument: 'before' });
        if (!user) continue;
        try {
            if (await sendDigestEmail(user, window.period, stats)) result.sent++;
            else result.skipped++;
        } catch (error) {
            result.failed++;
            if (!definiteEmailRejection(error)) {
                result.uncertain++;
                continue;
            }
            // Allow one delayed retry for a known refusal, preserving the claim for ambiguous sends.
            const retryAt = new Date(now.getTime() + retryDelaySeconds * 1000);
            if (user.activityDigestAttemptDay !== day && retryAt.toISOString().startsWith(day)) {
                // One delayed wake covers this batch. Secure it before promising a retry,
                // including on the last scheduled run of the reporting day.
                if (wakeRetry && !retryWakeSent) {
                    await wakeRetry(retryDelaySeconds);
                    retryWakeSent = true;
                }
                const retry = await users.updateOne({ _id: user._id, activityDigestAttemptDay: day },
                    { $set: { activityDigestRetryAt: retryAt } });
                if (retry.matchedCount) result.retryScheduled++;
            }
        }
    }
    return { ...result, more: candidates.length > limit };
}
