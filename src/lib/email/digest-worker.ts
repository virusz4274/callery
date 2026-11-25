import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';
import { collectDigestStats, digestWindow, sendDigestEmail } from './notifications';

export async function processActivityDigest(now = new Date(), limit = 20) {
    const end = new Date(now);
    end.setUTCHours(8, 0, 0, 0);
    if (end > now) end.setTime(now.valueOf());
    const windows = [digestWindow('weekly', end), digestWindow('monthly', end)].filter(window => window !== null);
    const result = { sent: 0, skipped: 0, more: false };
    if (!windows.length) return result;

    const day = new Date(now).toISOString().slice(0, 10);
    const users = (await getMongoDb()).collection<User & { activityDigestAttemptDay?: string }>(Collections.USERS);
    const eligible = { disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true }, teamInvitationPending: { $ne: true } };
    const unattempted = { $or: [{ activityDigestAttemptDay: { $exists: false } }, { activityDigestAttemptDay: { $lt: day } }] };
    const candidates = await users.find({ ...eligible, ...unattempted,
        'notificationSettings.activityDigest': { $in: windows.map(window => window.period) },
    }).sort({ _id: 1 }).limit(limit + 1).toArray();
    const deadline = Date.now() + 45_000;
    for (const candidate of candidates.slice(0, limit)) {
        if (Date.now() >= deadline) return { ...result, more: true };
        const window = windows.find(item => item.period === candidate.notificationSettings.activityDigest);
        if (!window) continue;
        const stats = await collectDigestStats(candidate.authSubject, window.since, window.until);
        // SMTP cannot deduplicate an interrupted send. Claim the period before sending so a repeated cron will not deliver twice.
        const user = await users.findOneAndUpdate({ _id: candidate._id, ...eligible, ...unattempted,
            'notificationSettings.activityDigest': window.period,
        }, { $set: { activityDigestAttemptDay: day } }, { returnDocument: 'before' });
        if (user && await sendDigestEmail(user, window.period, stats)) result.sent++;
        else result.skipped++;
    }
    return { ...result, more: candidates.length > limit };
}
