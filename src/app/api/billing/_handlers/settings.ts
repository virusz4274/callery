import { parseUsagePreferences } from '@/lib/billing/usage-preferences';
import { NextRequest, NextResponse } from 'next/server';
import type { User } from '@/lib/db/types';
import { getMongoDb, Collections } from '@/lib/mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { localServiceCovers } from '@/lib/billing/local-account';
import { billingFence, withBillingLease } from '@/lib/billing-runtime/account-lock';
import { billingErrorResponse, requireBillingUser } from '@/lib/billing-runtime/http';
import { startPostpaidLifetimeSetup } from '@/lib/billing-runtime/postpaid-lifetime';
import { retryPostpaidCollection } from '@/lib/billing-runtime/postpaid-collections';
import { enableLocalOverage } from '@/lib/billing-runtime/local-usage-ledger';
import { resolveLocalPaymentConnection } from '@/lib/billing-runtime/local-payment-connection';
import { getConfiguredPublicAppOrigin } from '@/lib/public-url';

export async function PATCH(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const body = await req.json().catch(() => null);
        const db = await getMongoDb();
        if (body?.postpaidRetry !== undefined) {
            const { operationId, amountMinor } = body.postpaidRetry ?? {};
            if (!user.localBilling?.customer || typeof operationId !== 'string' || !/^[\w-]{1,200}$/.test(operationId)
                || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
                return NextResponse.json({ error: 'Invalid postpaid payment confirmation' }, { status: 400 });
            }
            const { adapter, collectionEnabled } = await resolveLocalPaymentConnection(db, user.localBilling.customer);
            if (!collectionEnabled) return NextResponse.json({ error: 'New billing attempts are paused' }, { status: 409 });
            return NextResponse.json(await retryPostpaidCollection(db, adapter, user.authSubject, operationId, amountMinor),
                { headers: { 'Cache-Control': 'private, no-store' } });
        }
        const usage = parseUsagePreferences(body?.usage);
        if (!usage) return NextResponse.json({ error: 'Select the usage types and enter a valid monthly spending limit.' }, { status: 400 });
        const needsAuthorization = usage.transcription || usage.storage;
        if (!user.localBilling) return NextResponse.json({ error: 'An active paid plan is required before enabling Pay per usage.', code: 'usage_billing_not_ready' }, { status: 409 });
        const uid = user.authSubject;
        if (needsAuthorization && user.localBilling.source === 'lifetime' && !user.billingAccount?.postpaidUsage) {
            const url = new URL('/settings?tab=billing', getConfiguredPublicAppOrigin()).href;
            const setup = await startPostpaidLifetimeSetup(db, uid, { success: url, cancel: url }, usage, undefined, body.storageQuoteId);
            return NextResponse.json({ success: true, ...setup }, { headers: { 'Cache-Control': 'private, no-store' } });
        }
        return await withBillingLease(db, uid, async (current, owner) => {
            const recovery = current.billingRecovery;
            if (!current.localBilling || needsAuthorization && (!localServiceCovers(current.localBilling) || hasBlockingBillingReview(current.billingReview)
                || recovery)) {
                return NextResponse.json({ error: 'An active paid plan is required before enabling Pay per usage.', code: 'usage_billing_not_ready' }, { status: 409 });
            }
            if (needsAuthorization && (!current.billingAccount?.postpaidUsage || current.billingAccount.postpaidUsage.closedAt)) {
                return NextResponse.json({ error: 'Confirm a payment method before enabling postpaid overages.' }, { status: 409 });
            }
            if (!needsAuthorization && current.localBilling.lifetimeUsageCheckout) {
                return NextResponse.json({ error: 'Finish or close the pending Dodo setup first.', code: 'usage_billing_not_ready' }, { status: 409 });
            }
            if (needsAuthorization) {
                await enableLocalOverage(db, uid, current.localBilling.contractId, owner, new Date(), usage, body.storageQuoteId);
                return NextResponse.json({ success: true, usage });
            }
            const saved = await db.collection<User>(Collections.USERS).updateOne({
                ...billingFence(current, owner), localBilling: current.localBilling,
                disabled: { $ne: true }, teamInvitationPending: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
            }, {
                $set: { billingSettings: { usage }, updatedAt: new Date() },
            });
            if (!saved.matchedCount) return NextResponse.json({ error: 'Billing changed while saving. Refresh and try again.', code: 'billing_changed' }, { status: 409 });
            return NextResponse.json({ success: true, usage });
        });
    } catch (error) {
        return billingErrorResponse(error);
    }
}
