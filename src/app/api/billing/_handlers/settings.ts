import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@/lib/db/types';
import { getMongoDb, Collections } from '@/lib/mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { lifetimeUsageCovers, localServiceCovers } from '@/lib/billing/local-account';
import { billingFence, withBillingLease } from '@/lib/billing-runtime/account-lock';
import { billingErrorResponse, requireBillingUser } from '@/lib/billing-runtime/http';
import { startLifetimeMetering } from '@/lib/billing-runtime/lifetime-metering';
import { getConfiguredPublicAppOrigin } from '@/lib/public-url';

export async function PATCH(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const body = await req.json().catch(() => null);
        const allowOverage: unknown = body?.allowOverage;
        if (typeof allowOverage !== 'boolean') return NextResponse.json({ error: 'Invalid value for allowOverage' }, { status: 400 });
        if (!user.localBilling) return NextResponse.json({ error: 'An active paid plan is required before enabling Pay per usage.', code: 'usage_billing_not_ready' }, { status: 409 });
        const uid = user.authSubject;
        const db = await getMongoDb();
        if (allowOverage && user.localBilling.source === 'lifetime' && user.localBilling.terms.usageMeters && !lifetimeUsageCovers(user.localBilling)) {
            const url = new URL('/settings?tab=billing', getConfiguredPublicAppOrigin()).href;
            const setup = await startLifetimeMetering(db, uid, { success: url, cancel: url });
            return NextResponse.json({ success: true, ...setup }, { headers: { 'Cache-Control': 'private, no-store' } });
        }
        return await withBillingLease(db, uid, async (current, owner) => {
            const recovery = current.billingRecovery;
            const storageRecovery = recovery?.localReason === 'storage' && !recovery.purgingAt;
            if (!current.localBilling || allowOverage && (!localServiceCovers(current.localBilling) || hasBlockingBillingReview(current.billingReview)
                || (recovery && !storageRecovery))) {
                return NextResponse.json({ error: 'An active paid plan is required before enabling Pay per usage.', code: 'usage_billing_not_ready' }, { status: 409 });
            }
            if (!allowOverage && current.localBilling.lifetimeUsageCheckout) {
                return NextResponse.json({ error: 'Finish or close the pending Dodo setup first.', code: 'usage_billing_not_ready' }, { status: 409 });
            }
            const saved = await db.collection<User>(Collections.USERS).updateOne({
                ...billingFence(current, owner), localBilling: current.localBilling,
                disabled: { $ne: true }, teamInvitationPending: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
                ...(allowOverage ? { billingReview: current.billingReview ?? { $exists: false }, billingRecovery: recovery ?? { $exists: false } } : {}),
            }, {
                $set: { 'billingSettings.allowOverage': allowOverage, updatedAt: new Date() },
                ...(!allowOverage && current.localAutomaticTopup ? {
                    $unset: { 'localAutomaticTopup.demand': '' }, $inc: { 'localAutomaticTopup.revision': 1 },
                } : {}),
            });
            if (!saved.matchedCount) return NextResponse.json({ error: 'Billing changed while saving. Refresh and try again.', code: 'billing_changed' }, { status: 409 });
            return NextResponse.json({ success: true, allowOverage });
        });
    } catch (error) {
        return billingErrorResponse(error);
    }
}
