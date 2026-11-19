import 'server-only';
import { isDeepStrictEqual } from 'node:util';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { immediateUpgradeInProgress } from '@/lib/billing/immediate-upgrade-state';
import { expectedRenewalTarget } from '@/lib/billing/renewal-boundary';
import {
    assertProviderReference, PaymentProviderError, type ExternalReference, type PaymentProviderAdapter,
    type ZeroCashRenewalInspection,
} from '@/lib/billing/providers/contract';

type LocalReviewReason = 'account_not_eligible' | 'account_changed' | 'boundary_unavailable' | 'provider_evidence_unavailable';
type RenewalReview = ZeroCashRenewalInspection
    | { state: 'needs_review'; reason: LocalReviewReason };

function requiresAccountReview(user: User) {
    const account = user.localBilling;
    return !account || account.state !== 'active' || account.source !== 'subscription'
        || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || account.cancelAtPeriodEnd
        || user.billingRecovery?.purgingAt || user.billingRecovery?.purgedAt || account.reversalPausedAccess
        || Object.keys(account.reversalReviews ?? {}).length > 0
        || account.planChange && !['applied', 'canceled'].includes(account.planChange.state)
        || account.lifetimeConversion && account.lifetimeConversion.state !== 'applied'
        || account.renewalRecovery && ['submitting', 'submitted'].includes(account.renewalRecovery.state)
        || immediateUpgradeInProgress(user.billingImmediateUpgrade)
        || hasBlockingBillingReview(user.billingReview) || hasBlockingFinancialReview(user.billingAccount);
}

export async function reviewZeroCashRenewal(db: Db, adapter: PaymentProviderAdapter, subject: string,
    invoice: ExternalReference<'invoice'>, now = new Date()): Promise<RenewalReview> {
    const inspect = adapter.recurring?.inspectZeroCashRenewal;
    if (adapter.scope.provider !== 'dodo' || !inspect) {
        throw new PaymentProviderError('unsupported', 'The selected connection cannot inspect this invoice.');
    }
    assertProviderReference(adapter.scope, 'invoice', invoice);
    const users = db.collection<User>(Collections.USERS);
    const user = await users.findOne({ authSubject: subject });
    if (!user?.localBilling || requiresAccountReview(user)) return { state: 'needs_review', reason: 'account_not_eligible' };
    const target = expectedRenewalTarget(user.localBilling);
    if (!target || !Number.isFinite(now.valueOf()) || Date.parse(target.startsAt) > now.valueOf() || Date.parse(target.endsAt) <= now.valueOf()) {
        return { state: 'needs_review', reason: 'boundary_unavailable' };
    }
    assertProviderReference(adapter.scope, 'customer', target.customer);
    assertProviderReference(adapter.scope, 'subscription', target.subscription);
    assertProviderReference(adapter.scope, 'offer', target.offer);
    let observation: ZeroCashRenewalInspection;
    try { observation = await inspect(target, invoice); }
    catch (error) {
        if (error instanceof PaymentProviderError && ['unavailable', 'invalid_response'].includes(error.code)) {
            return { state: 'needs_review', reason: 'provider_evidence_unavailable' };
        }
        throw error;
    }
    if (observation.state === 'needs_review') return observation;
    if (Date.parse(observation.finalizedAt) > now.valueOf()) return { state: 'needs_review', reason: 'invoice_not_finalized_paid' };
    const current = await users.findOne({ _id: user._id, authSubject: subject });
    if (!current || !isDeepStrictEqual(current.localBilling, user.localBilling) || requiresAccountReview(current)) {
        return { state: 'needs_review', reason: 'account_changed' };
    }
    return observation;
}
