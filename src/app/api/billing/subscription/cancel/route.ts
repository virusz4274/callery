import { NextRequest, NextResponse } from 'next/server';
import { getMongoDb } from '@/lib/mongodb';
import { resolveSettlementAdapter } from '@/lib/billing-runtime/provider-resolver';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { withBillingLease } from '@/lib/billing-runtime/account-lock';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { schedulePostpaidCancellation } from '@/lib/billing-runtime/postpaid-collections';

export async function POST(req: NextRequest) {
    try {
        const caller = await requireBillingUser(req);
        const db = await getMongoDb();
        return await withBillingLease(db, caller.authSubject, async (user, owner) => {
            const account = user.localBilling;
            if (account?.source !== 'subscription' || account.state === 'ended'
                || user.disabled || user.softDelete?.isDeleted || user.billingRecovery?.purgingAt) {
                throw new PaymentProviderError('unsupported', 'There is no active subscription to cancel from this screen.');
            }
            const pending = user.billingAccount?.postpaidUsage?.pending;
            const adapter = pending?.kind === 'renewal' && pending.payment ? await resolveSettlementAdapter(pending.payment) : undefined;
            await schedulePostpaidCancellation(db, user, owner, adapter);
            return NextResponse.json({ cancelAtPeriodEnd: true });
        });
    } catch (error) { return billingErrorResponse(error); }
}
