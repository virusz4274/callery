import 'server-only';
import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import { sameExternalReference } from '@/lib/billing/local-account';
import type { ExternalReference, PaymentProviderAdapter } from '@/lib/billing/providers/contract';

interface ContractClosure {
    _id: string;
    subscription: ExternalReference<'subscription'>;
    customer: ExternalReference<'customer'>;
    state: 'pending' | 'scheduled' | 'ended';
    createdAt: Date;
    nextCheckAt: Date;
}

const CLOSURES = 'billing_local_contract_closures';

function closureKey(subscription: ExternalReference<'subscription'>) {
    return createHash('sha256').update(JSON.stringify([subscription.provider, subscription.merchantAccount, subscription.environment, subscription.id])).digest('hex');
}

/** Store only provider references so cancellation can finish after account erasure. */
export async function retainLocalContractClosure(db: Db, subscription: ExternalReference<'subscription'>, customer: ExternalReference<'customer'>) {
    const now = new Date();
    await db.collection<ContractClosure>(CLOSURES).updateOne({ _id: closureKey(subscription) }, {
        $setOnInsert: { subscription, customer, createdAt: now, nextCheckAt: now, state: 'pending' },
    }, { upsert: true });
}

export async function localContractClosureState(db: Db, subscription: ExternalReference<'subscription'>, customer: ExternalReference<'customer'>) {
    const row = await db.collection<ContractClosure>(CLOSURES).findOne({ _id: closureKey(subscription) });
    if (row && sameExternalReference(row.subscription, subscription) && sameExternalReference(row.customer, customer)) return row.state;
}

export async function reconcileLocalContractClosures(db: Db, adapter: PaymentProviderAdapter, limit = 10) {
    const recurring = adapter.recurring;
    if (!recurring) return { scheduled: 0, ended: 0, failed: 0 };
    const rows = db.collection<ContractClosure>(CLOSURES);
    const result = { scheduled: 0, ended: 0, failed: 0 };
    const startedAt = Date.now();
    const due = await rows.find({ state: { $ne: 'ended' }, nextCheckAt: { $lte: new Date() },
        'subscription.provider': adapter.scope.provider, 'subscription.merchantAccount': adapter.scope.merchantAccount,
        'subscription.environment': adapter.scope.environment }).sort({ nextCheckAt: 1 }).limit(limit).toArray();
    for (const operation of due) {
        if (Date.now() - startedAt > 30_000) break;
        // Give another sweep a chance to recover if this process stops after a request.
        const claimed = await rows.updateOne({ _id: operation._id, nextCheckAt: operation.nextCheckAt }, {
            $set: { nextCheckAt: new Date(Date.now() + 5 * 60_000) },
        });
        if (!claimed.matchedCount) continue;
        try {
            let subscription = await recurring.retrieve(operation.subscription);
            if (!sameExternalReference(subscription.subscription, operation.subscription) || !sameExternalReference(subscription.customer, operation.customer)) {
                throw new Error('The subscription does not match its closure record.');
            }
            if (subscription.status !== 'ended' && !subscription.cancelAtPeriodEnd) subscription = await recurring.cancelAtPeriodEnd(operation.subscription);
            if (!sameExternalReference(subscription.subscription, operation.subscription) || !sameExternalReference(subscription.customer, operation.customer)) {
                throw new Error('The provider returned another subscription after scheduling closure.');
            }
            if (subscription.status === 'ended' && subscription.terminalForReplacement === true) {
                await rows.updateOne({ _id: operation._id }, { $set: { state: 'ended' } });
                result.ended++;
            } else if (subscription.cancelAtPeriodEnd) {
                await rows.updateOne({ _id: operation._id }, { $set: { state: 'scheduled', nextCheckAt: new Date(Date.now() + 60 * 60_000) } });
                result.scheduled++;
            } else result.failed++;
        } catch { result.failed++; }
    }
    return result;
}
