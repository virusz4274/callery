import { NextRequest, NextResponse } from 'next/server';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';
import { resolveSettlementAdapter } from '@/lib/billing-runtime/provider-resolver';
import { sameExternalReference } from '@/lib/billing/local-account';
import { PaymentProviderError, assertProviderReference } from '@/lib/billing/providers/contract';
import { isPendingLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';
import { withBillingLease } from '@/lib/billing-runtime/account-lock';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { schedulePostpaidCancellation } from '@/lib/billing-runtime/postpaid-collections';

export async function POST(req: NextRequest) {
    try {
        const caller = await requireBillingUser(req);
        const db = await getMongoDb();
        return await withBillingLease(db, caller.authSubject, async (user, owner) => {
            const account = user.localBilling;
            if (account?.terms.postpaid && account.source === 'subscription' && account.state !== 'ended'
                && !user.disabled && !user.softDelete?.isDeleted && !user.billingRecovery?.purgingAt) {
                const pending = user.billingAccount?.postpaidUsage?.pending;
                const adapter = pending?.kind === 'renewal' && pending.payment ? await resolveSettlementAdapter(pending.payment) : undefined;
                await schedulePostpaidCancellation(db, user, owner, adapter);
                return NextResponse.json({ cancelAtPeriodEnd: true });
            }
            const subscription = account?.subscription;
            if (!account || !subscription || account.state === 'ended' || user.disabled || user.softDelete?.isDeleted
                || user.billingRecovery?.purgingAt || isPendingLocalPlanChange(account.planChange)) {
                throw new PaymentProviderError('unsupported', 'There is no active subscription to cancel from this screen.');
            }
            if (user.billingImmediateUpgrade?.phase === 'switching') {
                throw new PaymentProviderError('uncertain', 'The provider is updating this subscription. Check the upgrade before scheduling cancellation.');
            }
            const adapter = await resolveSettlementAdapter(subscription);
            if (!adapter.recurring) throw new PaymentProviderError('unsupported', 'Cancellation is unavailable for this subscription.');
            assertProviderReference(adapter.scope, 'subscription', subscription);
            assertProviderReference(adapter.scope, 'customer', account.customer);
            assertProviderReference(adapter.scope, 'offer', account.offer);

            const verifyOwner = (remote: Awaited<ReturnType<NonNullable<typeof adapter.recurring>['retrieve']>>) => {
                if (!sameExternalReference(remote.customer, account.customer) || !sameExternalReference(remote.offer, account.offer)
                    || !sameExternalReference(remote.subscription, subscription)) {
                    throw new PaymentProviderError('invalid_response', 'The subscription ownership needs review before cancellation.');
                }
            };
            const remote = await adapter.recurring.retrieve(subscription);
            verifyOwner(remote);
            const updated = remote.cancelAtPeriodEnd || remote.status === 'ended' ? remote : await adapter.recurring.cancelAtPeriodEnd(subscription);
            verifyOwner(updated);
            if (!updated.cancelAtPeriodEnd && updated.status !== 'ended') {
                throw new PaymentProviderError('uncertain', 'Cancellation has not been confirmed. Retry to check your subscription.');
            }
            const saved = await db.collection<User>(Collections.USERS).updateOne({
                _id: user._id, 'localBilling.contractId': account.contractId,
                'localBilling.subscription.id': subscription.id, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
            }, { $set: { 'localBilling.cancelAtPeriodEnd': true, updatedAt: new Date() } });
            if (!saved.matchedCount) throw new PaymentProviderError('uncertain', 'The subscription changed during cancellation. Refresh billing status.');
            return NextResponse.json({ cancelAtPeriodEnd: true });
        });
    } catch (error) { return billingErrorResponse(error); }
}
