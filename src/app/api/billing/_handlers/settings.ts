import { logger } from '@/lib/logger';

import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth-utils';
import { findUserByAuthSubject, setStoragePeakUsed } from '@/lib/db/users';
import { env } from '@/lib/env';
import { getMongoDb, Collections } from '@/lib/mongodb';
import { User } from '@/lib/db/types';
import { reportHistoricalUsage } from '@/lib/billing-runtime/historical-usage';
import { isFreeTrialPlanKey } from '@/lib/plans';
import { canUseMeteredOverage } from '@/lib/access-control-common';
import { isOriginAllowed } from '@/lib/rate-limit';
import { localServiceCovers } from '@/lib/billing/local-account';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { BillingBusyError, billingFence, withBillingLease } from '@/lib/billing-runtime/account-lock';

async function updateSettings(req: NextRequest, legacy: boolean) {
    // Check for Self-Hosted Mode (Billing Disabled)
    if (!env.NEXT_PUBLIC_ENABLE_BILLING) {
        return NextResponse.json({ error: 'Billing is disabled on this instance.' }, { status: 403 });
    }

    try {
        const origin = req.headers.get('origin');
        if (!legacy && (!origin || !isOriginAllowed(origin, new URL(env.NEXT_PUBLIC_APP_URL).origin))) {
            return NextResponse.json({ error: 'Invalid request origin.' }, { status: 403 });
        }
        const uid = await getUserFromRequest(req);
        if (!uid) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        const body = await req.json().catch(() => null);
        const allowOverage: unknown = body?.allowOverage;

        if (typeof allowOverage !== 'boolean') {
            return NextResponse.json({ error: 'Invalid value for allowOverage' }, { status: 400 });
        }

        const user = await findUserByAuthSubject(uid);
        if (!user) {
            return NextResponse.json({ error: 'User not found' }, { status: 404 });
        }
        if (user.billingProviderSelection || user.localBilling) {
            const db = await getMongoDb();
            return await withBillingLease(db, uid, async (current, owner) => {
                const recovery = current.billingRecovery;
                const storageRecovery = recovery?.localReason === 'storage' && !recovery.purgingAt;
                if (legacy || !current.localBilling || allowOverage && (!localServiceCovers(current.localBilling) || hasBlockingBillingReview(current.billingReview)
                    || hasBlockingFinancialReview(current.billingAccount) || (recovery && !storageRecovery))) {
                    return NextResponse.json({ error: 'An active paid plan is required before enabling prepaid usage.', code: 'usage_billing_not_ready' }, { status: 409 });
                }
                const saved = await db.collection<User>(Collections.USERS).updateOne({
                    ...billingFence(current, owner), localBilling: current.localBilling,
                    disabled: { $ne: true }, teamInvitationPending: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
                    ...(allowOverage ? { billingReview: current.billingReview ?? { $exists: false }, billingRecovery: recovery ?? { $exists: false },
                        'billingAccount.costReview': current.billingAccount?.costReview ?? { $exists: false } } : {}),
                }, {
                    $set: { 'billingSettings.allowOverage': allowOverage, updatedAt: new Date() },
                    ...(!allowOverage && current.localAutomaticTopup ? {
                        $unset: { 'localAutomaticTopup.demand': '' }, $inc: { 'localAutomaticTopup.revision': 1 },
                    } : {}),
                });
                if (!saved.matchedCount) return NextResponse.json({ error: 'Billing changed while saving. Refresh and try again.', code: 'billing_changed' }, { status: 409 });
                return NextResponse.json({ success: true, allowOverage });
            });
        }

        // Trial users cannot enable overage
        if (isFreeTrialPlanKey(user.planKey)) {
            return NextResponse.json({ error: 'Pay Per Usage cannot be enabled on Free Trial.' }, { status: 403 });
        }
        if (!allowOverage && user.billingEntitlement?.source === 'lifetime') {
            return NextResponse.json({ error: 'Lifetime access includes separately billed usage. Manage or cancel usage billing through the billing portal.', code: 'lifetime_usage_required' }, { status: 409 });
        }

        if (allowOverage && !canUseMeteredOverage({ ...user, billingSettings: { allowOverage: true } })) {
            return NextResponse.json({ error: 'An active subscription with verified usage billing is required before enabling Pay Per Usage.', code: 'usage_billing_not_ready' }, { status: 409 });
        }

        // Use direct update since our generic `updateUser` might not deep merge 'billingSettings' if it's new
        const db = await getMongoDb();
        const updated = await db.collection<User>(Collections.USERS).updateOne(
            { authSubject: uid, ...(allowOverage ? {
                stripeSubscriptionStatus: 'active',
                stripeSubscriptionId: user.stripeSubscriptionId,
                stripeMetering: user.stripeMetering,
                billingEntitlement: user.billingEntitlement,
                billingReview: user.billingReview ?? { $exists: false },
                'billingAccount.costReview': user.billingAccount?.costReview ?? { $exists: false },
                stripePaymentIssues: user.stripePaymentIssues ?? { $exists: false },
            } : {}) },
            {
                $set: {
                    'billingSettings.allowOverage': allowOverage,
                    updatedAt: new Date(),
                }
            }
        );
        if (!updated.matchedCount) return NextResponse.json({ error: 'Billing changed while saving. Refresh and try again.', code: 'billing_changed' }, { status: 409 });

        // If overage is enabled, send a baseline storage event so Stripe has usage for this period.
        if (allowOverage) {
            const refreshedUser = await findUserByAuthSubject(uid);
            if (refreshedUser && !refreshedUser.localBilling) {
                const periodEnd = refreshedUser.stripeCurrentPeriodEnd
                    ? new Date(refreshedUser.stripeCurrentPeriodEnd)
                    : undefined;
                await setStoragePeakUsed(uid, refreshedUser.storageUsed, periodEnd);
                await reportHistoricalUsage(uid, 'storage', refreshedUser.storageUsed, {
                    identifier: `storage:${uid}:overage-enabled:${periodEnd?.toISOString() ?? 'none'}:${refreshedUser.storageUsed}`,
                });
            }
        }

        return NextResponse.json({ success: true, allowOverage });

    } catch (error) {
        if (error instanceof BillingBusyError) return NextResponse.json({ error: error.message, code: 'billing_changed' }, { status: 409 });
        logger.error('Error updating billing settings:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}

export const PATCH = (req: NextRequest) => updateSettings(req, false);
export const legacyPATCH = (req: NextRequest) => updateSettings(req, true);
