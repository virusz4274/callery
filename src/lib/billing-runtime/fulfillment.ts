import 'server-only';
import { initialBillingSettings } from '@/lib/billing/usage-preferences';
import type { Db, Filter } from 'mongodb';
import { sameExternalReference, type LocalBillingAccount } from '@/lib/billing/local-account';
import { providerPurchaseReceiptId, type VerifiedProviderPurchase } from '@/lib/billing/purchases';
import { PaymentProviderError, type ExternalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { assertBillingQuantity } from '@/lib/billing/amounts';
import { initialCheckoutPrice } from '@/lib/billing/offer-catalog';
import { storageAllowance } from '@/lib/billing/storage-addon';
import { assertUsageTariff } from '@/lib/billing/usage-tariff';
import { createPostpaidUsage } from '@/lib/billing/postpaid-usage';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { getBillingAccount, ledgerKey } from './account-ledger';
import { billingFence, BillingBusyError, withBillingLease } from './account-lock';
import { reopenLocalAccountCloseout } from './local-account-closeout';
import { matchesReplacementSource, recordReplacedSubscriptionPayment, retainReplacedSubscription, verifyReplacementSource } from './replacement-subscription';

function accountFence(user: User): Filter<User> {
    return {
        _id: user._id,
        disabled: { $ne: true },
        'softDelete.isDeleted': { $ne: true },
        teamInvitationPending: { $ne: true },
        'billingRecovery.purgingAt': { $exists: false },
        localBilling: user.localBilling ?? { $exists: false },
        billingEntitlement: user.billingEntitlement ?? { $exists: false },
        billingReview: user.billingReview ?? { $exists: false },
        ...(user.billingAccount ? { 'billingAccount.revision': user.billingAccount.revision } : { billingAccount: { $exists: false } }),
    };
}

async function activatePurchase(user: User, proof: VerifiedProviderPurchase, db: Db, owner?: string,
    adapter?: PaymentProviderAdapter) {
    if (user.localBilling?.contractId === proof.operationId && sameExternalReference(user.localBilling.initialPayment, proof.payment)) return true;
    const replacement = proof.purpose === 'subscription' && proof.terms.replacement ? proof.terms.replacement : undefined;
    if (user.localBilling && !replacement) throw new Error('The account already has a different billing contract.');
    if (replacement && proof.purpose === 'subscription') {
        if (!owner || !adapter?.postpaid || !proof.authorization) throw new BillingBusyError();
        const prior = matchesReplacementSource(user, replacement, proof.customer);
        if (!prior || sameExternalReference(proof.authorization, prior.usage.authorization)
            || !(+proof.periodStart >= Date.parse(replacement.sourceCoverage.endsAt)) || !await verifyReplacementSource(adapter, prior)) {
            await adapter.postpaid.revokeAuthorization(proof.authorization);
            throw new PaymentProviderError('unsupported', 'The previous subscription changed after checkout. The new payment requires review.');
        }
        await retainReplacedSubscription(db, user.authSubject, prior, proof.operationId);
    }
    if (!replacement && user.billingEntitlement?.source !== 'trial') {
        if (proof.purpose === 'subscription') await adapter?.postpaid?.revokeAuthorization(proof.authorization);
        throw new Error('The account is no longer eligible to activate this purchase.');
    }
    const { planKey, displayName, catalogVersion, price, interval, tariffs, allowance, lifetimeUsageOffer, postpaid, initialStorageAddon } = proof.terms;
    if (proof.purpose === 'subscription' ? planKey !== 'standard' && planKey !== 'pro' : planKey !== 'lifetime') {
        throw new Error('This offer does not identify a supported billing plan.');
    }
    const tier = proof.purpose === 'lifetime' ? 'lifetime' : 'recurring';
    assertUsageTariff(tariffs.storage);
    assertUsageTariff(tariffs.transcription);
    if (!sameExternalReference(proof.terms.offer, proof.offer) || proof.offerVersion !== catalogVersion
        || initialCheckoutPrice(proof.terms).amountMinor !== proof.price.amountMinor || price.currency.toUpperCase() !== proof.price.currency.toUpperCase()
        || tariffs.storage.kind !== 'storage' || tariffs.transcription.kind !== 'transcription'
        || tariffs.storage.usageTier !== tier || tariffs.transcription.usageTier !== tier
        || (proof.purpose === 'lifetime') !== (interval === 'lifetime')) throw new Error('The paid plan terms need review.');
    assertBillingQuantity(allowance.storageBytes);
    assertBillingQuantity(allowance.transcriptionSeconds);
    if (proof.purpose === 'lifetime' && (allowance.storageBytes || allowance.transcriptionSeconds)) {
        throw new Error('Lifetime ownership does not include recurring resource allowances.');
    }
    const now = new Date();
    const postpaidUsage = proof.purpose === 'subscription' ? createPostpaidUsage({
        contractId: proof.operationId, customer: proof.customer, offer: proof.offer, authorization: proof.authorization,
        usagePlan: planKey === 'pro' ? 'pro' : 'standard',
        purchaseOperationId: proof.operationId, baseMinor: price.amountMinor, cycle: { start: proof.periodStart, end: proof.periodEnd },
    }) : undefined;

    const ledger = postpaidUsage ? getBillingAccount(user) : undefined;
    const localBilling: LocalBillingAccount = {
        version: 1, contractId: proof.operationId, source: proof.purpose, state: 'active',
        customer: proof.customer, offer: proof.offer, initialPayment: proof.payment,
        terms: { planKey, ...(displayName ? { displayName } : {}), catalogVersion, price, interval,
            postpaid }, tariffs, allowance,
        ...(lifetimeUsageOffer ? { lifetimeUsageOffer } : {}),
        activatedAt: proof.purpose === 'subscription' ? proof.periodStart : now,
        ...(proof.purpose === 'subscription' ? {
            paidThrough: { start: proof.periodStart, end: proof.periodEnd, payment: proof.payment,
                ...(initialStorageAddon && { storageAddon: initialStorageAddon }) }, cancelAtPeriodEnd: false,
        } : {}),
    };
    const activated = await db.collection<User>(Collections.USERS).updateOne({
        ...(owner ? billingFence(user, owner) : {}), ...accountFence(user), planKey: user.planKey,
        ...(replacement ? { billingRecovery: user.billingRecovery ?? { $exists: false } } : {}),
    }, {
        $set: { localBilling, planKey, storageAllocation: storageAllowance(localBilling),
            transcriptionAllocation: allowance.transcriptionSeconds,
            ...(ledger && postpaidUsage ? { billingAccount: { ...ledger, postpaidUsage, revision: ledger.revision + 1 } } : {}),
            billingEntitlement: { source: proof.purpose, reference: proof.operationId, grantedAt: now },
            transcriptionUsed: 0, storagePeakPeriodEnd: null, storagePeakUsed: user.storageUsed, billingSettings: initialBillingSettings(),
            updatedAt: now },
        $unset: { billingRecovery: '' },
    });
    return Boolean(activated.matchedCount);
}

/** Apply paid ownership once under the account lease. A late payment cannot restore erased access. */
export async function applyPurchasedBilling(proof: VerifiedProviderPurchase, db: Db, adapter?: PaymentProviderAdapter) {
    const users = db.collection<User>(Collections.USERS);
    const filter = { authSubject: proof.subject };
    const observed = await users.findOne(filter);
    if (!observed || observed.softDelete?.isDeleted) {
        const erased = await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne(filter);
        const retained = observed ?? erased;
        if (retained?.localBilling?.contractId === proof.operationId
            && sameExternalReference(retained.localBilling.initialPayment, proof.payment)) return;
        if (proof.purpose === 'subscription') await adapter?.postpaid?.revokeAuthorization(proof.authorization);
        throw new Error('Payment arrived after account deletion and requires financial review.');
    }
    await withBillingLease(db, proof.subject, async (user, owner) => {
        if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery?.purgingAt) {
            if (proof.purpose === 'subscription' && (!user.localBilling || proof.terms.replacement)) {
                await adapter?.postpaid?.revokeAuthorization(proof.authorization);
            }
            throw new Error('This payment needs review before it can be applied to an account.');
        }
        if (!await activatePurchase(user, proof, db, owner, adapter)) throw new BillingBusyError();
    });
}

function externalFilter(path: string, ref: ExternalReference): Filter<User> {
    return { [`${path}.provider`]: ref.provider, [`${path}.merchantAccount`]: ref.merchantAccount,
        [`${path}.environment`]: ref.environment, [`${path}.id`]: ref.id };
}

const REVERSAL_REVIEW = 'provider_payment_reversed';

export async function applyInitialPaymentReversal(db: Db, payment: PaymentSnapshot) {
    if (await recordReplacedSubscriptionPayment(db, payment)) return;
    const match = { ...externalFilter('localBilling.customer', payment.customer), ...externalFilter('localBilling.initialPayment', payment.payment) };
    const active = db.collection<User>(Collections.USERS), archive = db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS);
    const live = await active.findOne(match);
    if (live?.softDelete?.isDeleted) throw new BillingBusyError();
    const observed = live ?? await archive.findOne(match);
    if (!observed) return;
    const erased = !live;
    await withBillingLease(db, observed.authSubject, async (user, owner) => {
        const local = user.localBilling;
        if (!local || !sameExternalReference(local.initialPayment, payment.payment) || !sameExternalReference(local.customer, payment.customer)) {
            throw new BillingBusyError();
        }
        if (erased && await active.findOne({ authSubject: user.authSubject }, { projection: { _id: 1 } })) throw new BillingBusyError();
        const key = ledgerKey(providerPurchaseReceiptId(payment.payment));
        const reviews = { ...local.reversalReviews };
        const previous = reviews[key];
        const details = payment.reversalDetails ?? [];
        if (payment.reversals === 'none') {
            if (!previous?.references?.length || !previous.references.every(reference => details.some(detail =>
                detail.status === 'cleared' && sameExternalReference(detail.reference, reference)))) return;
            delete reviews[key];
        } else {
            const references = [...previous?.references ?? []];
            for (const { reference, status } of details) {
                if (status !== 'cleared' && !references.some(saved => sameExternalReference(saved, reference))) references.push(reference);
            }
            reviews[key] = { payment: payment.payment, reason: payment.reversals === 'pending' || payment.reversals === 'disputed'
                ? 'pending' : 'paid_service_reversed', references };
        }
        const hasReview = Object.keys(reviews).length > 0;
        const paused = !erased && (local.state === 'active' || local.reversalPausedAccess === true);
        const next = { ...local, reversalReviews: reviews };
        if (paused && hasReview) { next.state = 'review'; next.reversalPausedAccess = true; }
        else if (local.reversalPausedAccess && !hasReview) { next.state = 'active'; delete next.reversalPausedAccess; }
        const now = new Date();
        if (erased) await reopenLocalAccountCloseout(db, user.authSubject, now);
        const collection = erased ? archive : active;
        const saved = await collection.updateOne({ ...billingFence(user, owner), localBilling: local,
            billingReview: user.billingReview ?? { $exists: false } }, {
            $set: { localBilling: next, updatedAt: now,
                ...(hasReview && !user.billingReview ? { billingReview: { reason: REVERSAL_REVIEW, createdAt: now } } : {}) },
            ...(!hasReview && user.billingReview?.reason === REVERSAL_REVIEW ? { $unset: { billingReview: '' } } : {}),
        });
        if (!saved.matchedCount) throw new BillingBusyError();
    });
}
