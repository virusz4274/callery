'use server';

import { initialBillingSettings } from '@/lib/billing/usage-preferences';
import { logger } from '@/lib/logger';

import { logAdminAction } from '@/app/actions/audit-log';
import type { Plan, User } from '@/lib/db/types';
import { requireCurrentAdmin, parseObjectId } from '@/lib/admin-auth';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { revalidatePath } from 'next/cache';
import { billingFence, BillingBusyError, withBillingLease } from '@/lib/billing-runtime/account-lock';
import { hasUnresolvedProviderPurchase } from '@/lib/billing/purchases';
import { billingEnabled } from '@/lib/config';
import { isInternalPlanKey } from '@/lib/plans';

class PlanAssignmentError extends Error {}

export async function updateContactPlan(
    userId: string,
    planKey: string
): Promise<{ success: boolean; message?: string }> {
    const admin = await requireCurrentAdmin();
    if (typeof planKey !== 'string' || !planKey) return { success: false, message: 'Plan not found' };

    const db = await getMongoDb();
    const userObjectId = parseObjectId(userId, 'userId');

    const plan = await db.collection<Plan>(Collections.PLANS).findOne({ key: planKey });

    if (!plan || !plan.isActive) {
        logger.error(`Plan ${planKey} not found`);
        return { success: false, message: 'Plan not found' };
    }

    if (plan.interval === 'trial' && plan.key !== 'free-trial') {
        return { success: false, message: 'Only Free Trial supports a one-time trial. Correct the plan interval before assigning it.' };
    }

    const oldUser = await db.collection<User>(Collections.USERS).findOne({ _id: userObjectId });
    if (!oldUser) return { success: false, message: 'User not found' };

    try {
        await withBillingLease(db, oldUser.authSubject, async (current, owner) => {
            if (!current._id.equals(userObjectId) || current.disabled || current.softDelete?.isDeleted) throw new PlanAssignmentError('This account cannot receive a plan assignment.');
            if (current.localBilling || await hasUnresolvedProviderPurchase(db, current.authSubject)) {
                throw new PlanAssignmentError('Resolve this account’s paid contract or pending checkout before assigning another plan.');
            }
            if (current.billingRecovery?.purgingAt || current.billingRecovery?.purgedAt) throw new PlanAssignmentError('Archive cleanup has already started. Restore the account separately before assigning a plan.');
            if (plan.key === 'free-trial' && (current.planKey !== 'free-trial' || current.billingEntitlement?.source !== 'trial'
                || !(current.trialEndsAt instanceof Date) || current.trialEndsAt <= new Date())) {
                throw new PlanAssignmentError('The one-time Free Trial cannot be restarted through administrator plan assignment.');
            }
            const recurring = billingEnabled() && !isInternalPlanKey(plan.key) && (plan.interval === 'monthly' || plan.interval === 'yearly');
            const sameGrant = current.planKey === plan.key && current.billingEntitlement?.source === 'admin'
                && current.billingEntitlement.reference !== 'selfhost-default-plan';
            const now = new Date();
            // Saving an existing grant must not restart the month or erase consumption.
            const grantedAt = sameGrant ? current.billingEntitlement!.grantedAt : now;
            const updated = await db.collection<User>(Collections.USERS).updateOne(
                { ...billingFence(current, owner), localBilling: { $exists: false },
                    grantTranscriptionStart: current.grantTranscriptionStart ?? { $exists: false } },
                {
                    $set: {
                        planKey: plan.key,
                        storageAllocation: plan.limits.storage,
                        transcriptionAllocation: plan.limits.transcription,
                        billingEntitlement: plan.key === 'free-trial' ? current.billingEntitlement : { source: 'admin', reference: admin._id.toString(), grantedAt },
                        ...(recurring && !sameGrant ? { grantTranscriptionStart: grantedAt, transcriptionUsed: 0 } : {}),
                        ...(recurring && sameGrant && !current.grantTranscriptionStart ? { grantTranscriptionStart: grantedAt } : {}),
                        billingSettings: initialBillingSettings(),
                        updatedAt: now,
                    },
                    ...(plan.key !== 'free-trial' ? { $unset: { billingRecovery: '', ...(!recurring ? { grantTranscriptionStart: '' } : {}) } } : {}),
                }
            );
            if (!updated.matchedCount) throw new PlanAssignmentError('Billing changed during plan assignment. Retry shortly.');
        });

        await logAdminAction(
            admin._id.toString(),
            'USER_LIMITS_UPDATE',
            {
                action: 'PLAN_ASSIGNMENT',
                oldPlanKey: oldUser?.planKey,
                newPlanKey: plan.key,
                newLimits: {
                    storageAllocation: plan.limits.storage,
                    transcriptionAllocation: plan.limits.transcription,
                },
            },
            userId,
            'USER'
        );

        revalidatePath('/admin/users');
        revalidatePath(`/admin/users/${userId}`);

        return { success: true };
    } catch (error) {
        logger.error('Failed to update user plan', error);
        return { success: false, message: error instanceof PlanAssignmentError || error instanceof BillingBusyError ? error.message : 'Database update failed' };
    }
}
