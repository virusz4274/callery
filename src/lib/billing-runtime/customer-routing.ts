import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { isFreeTrialPlanKey } from '@/lib/plans';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { sameExternalReference, type LocalBillingOffer } from '@/lib/billing/local-account';
import { assertProviderReference, PaymentProviderError } from '@/lib/billing/providers/contract';
import { findActiveProviderPurchase, findLatestProviderPurchase, findMigrationPurchase, startProviderPurchase, type ProviderPurchaseStatus } from '@/lib/billing/purchases';
import { billingFence, BillingBusyError, withBillingLease } from './account-lock';
import { findPublishedOffer } from '@/lib/billing/offer-catalog';
import { loadConfiguredDodoRuntime } from './dodo-config';
import { hasLegacyBilling, newAccountCheckoutProvider } from './provider-selection';
import { paymentOperationUrl } from './local-wallet-checkout';

type CheckoutUrls = { success: string; cancel: string };

function unpaidAccount(user: User) {
    return !user.disabled && !user.softDelete?.isDeleted && !user.teamInvitationPending && !user.billingRecovery?.purgingAt
        && !hasBlockingBillingReview(user.billingReview) && !hasBlockingFinancialReview(user.billingAccount)
        && user.billingEntitlement?.source !== 'admin' && isFreeTrialPlanKey(user.planKey) && !hasLegacyBilling(user) && !user.localBilling;
}

/** Resume legacy enrollment only after a conclusive unpaid attempt. Uncertain or paid operations stay with their recorded provider. */
export async function releasePausedDodoSelection(db: Db, subject: string) {
    if (newAccountCheckoutProvider(subject) !== 'stripe') return false;
    return withBillingLease(db, subject, async (current, owner) => {
        if (!current.billingProviderSelection) return !current.localBilling;
        if (current.billingProviderSelection !== 'dodo' || !unpaidAccount(current)) return false;
        const active = await findActiveProviderPurchase(subject, 'base', db);
        const latest = await findLatestProviderPurchase(subject, 'base', db);
        if (active || (latest?.status !== 'failed' && latest?.status !== 'canceled')) return false;
        const released = await db.collection<User>(Collections.USERS).updateOne({
            ...billingFence(current, owner), billingProviderSelection: 'dodo',
            localBilling: { $exists: false }, pendingCheckout: { $exists: false }, stripeCustomerSync: { $exists: false },
        }, { $unset: { billingProviderSelection: '' } });
        return released.matchedCount === 1;
    });
}

export async function startDodoPlanCheckout(
    subject: string, planKey: string, catalogVersion: string, urls: CheckoutUrls, db: Db,
): Promise<ProviderPurchaseStatus> {
    return withBillingLease(db, subject, async (user, owner) => {
        if (user.billingProviderSelection && user.billingProviderSelection !== 'dodo') {
            throw new PaymentProviderError('unsupported', 'The saved payment connection changed. Reload Billing & Plans.');
        }
        const runtime = await loadConfiguredDodoRuntime(db);
        const prior = user.billingMigration?.state === 'authorized' ? user.billingMigration : undefined;
        const approved = prior?.destinationOffer;
        if (approved && (approved.planKey !== planKey || approved.catalogVersion !== catalogVersion)) {
            throw new PaymentProviderError('unsupported', 'Choose the approved migration offer from Billing & Plans.');
        }
        if (prior && approved && runtime && sameExternalReference(approved.offer, { ...runtime.scope, kind: 'offer', id: approved.offer.id })
            && !user.disabled && !user.softDelete?.isDeleted && !user.teamInvitationPending) {
            const resumable = await findMigrationPurchase(subject, approved, prior.authorizationId, prior.reviewId, db);
            if (resumable) {
                const { hasCurrentMigrationSource } = await import('./migration-handoff');
                return await hasCurrentMigrationSource(db, user, owner) ? resumable : { operationId: resumable.operationId, status: resumable.status };
            }
        }
        if (!runtime?.collectionEnabled || (!prior && newAccountCheckoutProvider(subject) !== 'dodo')) {
            const pending = prior ? null : await findActiveProviderPurchase(subject, 'base', db);
            if (pending && pending.status !== 'paid') return { operationId: pending.operationId, status: pending.status };
            throw new PaymentProviderError('unsupported', 'New purchases with Dodo are paused.');
        }
        const { adapter, publication } = runtime;
        let terms: LocalBillingOffer;
        if (publication) terms = findPublishedOffer(publication, planKey, catalogVersion);
        else {
            if (prior || adapter.scope.environment !== 'test') throw new PaymentProviderError('unsupported', 'Publish approved offers before checking out.');
            const selected = runtime.legacyTestOffers?.find(({ terms, view }) => view.isPurchasable
                && terms.planKey === planKey && terms.catalogVersion === catalogVersion);
            if (!selected) throw new PaymentProviderError('unsupported', 'Review and publish this test offer before checking out.');
            terms = selected.terms;
        }
        assertProviderReference(adapter.scope, 'offer', terms.offer);
        const migration = prior ? await (await import('./migration-handoff')).loadAuthorizedMigrationCheckout(db, user, owner, terms) : undefined;
        if (!migration && !unpaidAccount(user)) {
            throw new PaymentProviderError('unsupported', 'This account already has billing or needs review before changing plans.');
        }
        if (!migration) {
            const claimed = await db.collection<User>(Collections.USERS).updateOne({
                ...billingFence(user, owner), localBilling: { $exists: false }, billingMigration: { $exists: false },
                pendingCheckout: { $exists: false }, stripeCustomerSync: { $exists: false },
                billingProviderSelection: user.billingProviderSelection ?? { $exists: false },
                billingReview: user.billingReview ?? { $exists: false },
                'billingAccount.costReview': user.billingAccount?.costReview ?? { $exists: false },
            }, { $set: { billingProviderSelection: 'dodo' } });
            if (!claimed.matchedCount) throw new BillingBusyError();
        }
        const operationId = randomUUID();
        const interval = terms.interval === 'lifetime' ? undefined : terms.interval;
        return startProviderPurchase({ subject, offerVersion: terms.catalogVersion, terms: migration ? { ...terms, migration } : terms, request: {
            operationId, purpose: interval ? 'subscription' : 'lifetime', offer: terms.offer, price: terms.price, interval,
            customer: { email: user.email, name: user.name || undefined },
            returnUrl: paymentOperationUrl(urls.success, operationId), cancelUrl: paymentOperationUrl(urls.cancel, operationId),
        } }, { db, adapter });
    });
}
