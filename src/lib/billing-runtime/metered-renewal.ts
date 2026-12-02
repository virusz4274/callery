import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { NATIVE_USAGE_EVENT_NAMES, type NativeUsageEventName } from '@/lib/billing/providers/contract';
import { METERED_USAGE_EVENTS, type MeteredUsageEventIntent } from './metered-usage-events';

export type MeteredQuantities = { storage: number; transcription: number };

/** Verify the exact preceding invoice window against Callery's durable, delivered events. */
export async function verifyLocalMeteredCycle(db: Db, user: User, usageStartsAt: Date, usageEndsAt: Date, expected: MeteredQuantities) {
    const contract = user.localBilling;
    if (!contract?.terms.usageMeters || !Number.isFinite(+usageStartsAt) || !Number.isFinite(+usageEndsAt) || usageStartsAt >= usageEndsAt) return false;
    const start = usageStartsAt.toISOString(), end = usageEndsAt.toISOString();
    const journals = Object.values(user.billingAccount?.meteredUsageEvents ?? {});
    if (journals.some(event => event.contractId === contract.contractId && start <= event.timestamp && event.timestamp < end)) return false;

    const scopedRows = db.collection<{ state: string; event: MeteredUsageEventIntent }>(METERED_USAGE_EVENTS);
    const sums = await scopedRows.aggregate<{ _id: { state: string; eventName: NativeUsageEventName }; quantity: number }>([
        { $match: {
            'event.subject': user.authSubject, 'event.contractId': contract.contractId,
            'event.timestamp': { $gte: start, $lt: end },
            'event.customer.provider': contract.customer.provider, 'event.customer.merchantAccount': contract.customer.merchantAccount,
            'event.customer.environment': contract.customer.environment, 'event.customer.id': contract.customer.id,
        } },
        { $group: { _id: { state: '$state', eventName: '$event.eventName' }, quantity: { $sum: '$event.quantity' } } },
    ]).toArray();
    const actual: MeteredQuantities = { storage: 0, transcription: 0 };
    for (const row of sums) {
        if (row._id.state !== 'delivered' || !Number.isSafeInteger(row.quantity) || row.quantity < 0) return false;
        if (row._id.eventName === NATIVE_USAGE_EVENT_NAMES.storage) actual.storage = row.quantity;
        else if (row._id.eventName === NATIVE_USAGE_EVENT_NAMES.transcription) actual.transcription = row.quantity;
        else return false;
    }
    return actual.storage === expected.storage && actual.transcription === expected.transcription;
}
