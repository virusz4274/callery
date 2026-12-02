import 'server-only';
import { isDeepStrictEqual } from 'node:util';
import type { Db, Filter } from 'mongodb';
import { sameExternalReference, type LocalBillingAccount, type LocalPendingRenewal } from '@/lib/billing/local-account';
import { providerPurchaseReceiptId, type VerifiedProviderPurchase } from '@/lib/billing/purchases';
import { PaymentProviderError, type ExternalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { assertWalletAmount, reconcileRefundedPrincipal } from '@/lib/billing/retail-wallet';
import { assertUsageTariff } from '@/lib/billing/usage-tariff';
import { localUsageWindow } from '@/lib/billing/local-usage';
import { expectedRenewalTarget } from '@/lib/billing/renewal-boundary';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { compactSettledWalletHistory, getBillingAccount, ledgerKey, readArchivedWalletFunding, type FundingLot } from './account-ledger';
import { billingFence, BillingBusyError, withBillingLease } from './account-lock';
import { isPendingLocalPlanChange, resolvePaidChange } from './scheduled-plan-change';
import { localContractClosureState, retainLocalContractClosure } from './contract-closures';
import { reconcileWalletRefundForPayment } from './wallet-refunds';
import { reopenLocalAccountCloseout } from './local-account-closeout';
import { recordLifetimeConversionPayment, recordPendingConversionReversal } from './lifetime-conversion';
import { appliedImmediateUpgradeOwner } from './immediate-upgrade';
import { matchesReplacementSource, recordReplacedSubscriptionPayment, retainReplacedSubscription, verifyReplacementSource } from './replacement-subscription';
import { isFullyRefundedPayment } from './subscription-closure-proof';
import { verifyLocalMeteredCycle } from './metered-renewal';
import { createPostpaidUsage } from '@/lib/billing/postpaid-usage';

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

async function postWalletPurchase(user: User, proof: Extract<VerifiedProviderPurchase, { purpose: 'wallet_topup' }>, db: Db) {
    if (!user.localBilling || !sameExternalReference(user.localBilling.customer, proof.customer)) {
        throw new Error('The wallet purchase has no matching local billing account.');
    }
    const automatic = proof.automaticTopup ? user.localAutomaticTopup : undefined;
    const charge = automatic?.charge;
    // An independently verified return can remove the slot before a stale success
    // observation reaches the wallet. The deposit and that removal share a CAS.
    if (proof.automaticTopup && (!charge || charge.submission === 'reserved' || charge.operationId !== proof.operationId
        || charge.amountMinor * 10_000 !== proof.amountMicros || !sameExternalReference(charge.customer, proof.customer)
        || !sameExternalReference(charge.payment, proof.payment))) throw new BillingBusyError();
    const account = getBillingAccount(user);
    const key = ledgerKey(proof.receiptId);
    const previous = account.fundingLots[key] ?? (await readArchivedWalletFunding(db, key, user.authSubject))?.data;
    if (previous) {
        if (previous.kind !== 'prepaid' || previous.id !== proof.receiptId || previous.amountMicros !== proof.amountMicros
            || previous.reference !== proof.payment.id || previous.source !== proof.scope.provider) {
            throw new Error('The usage-credit receipt does not match the recorded deposit.');
        }
        return true;
    }

    const deposit: FundingLot = {
        id: proof.receiptId, reference: proof.payment.id, source: proof.scope.provider,
        kind: 'prepaid', amountMicros: assertWalletAmount(proof.amountMicros), creditedMicros: 0, createdAt: new Date(),
    };
    await compactSettledWalletHistory(account, user, db);
    // The same totals, lot and revision as metered usage keep all accepted work fenced.
    const credited = await db.collection<User>(Collections.USERS).updateOne({ ...accountFence(user),
        ...(automatic ? { 'localAutomaticTopup.revision': automatic.revision } : {}),
    }, {
        $set: { billingAccount: { ...account, revision: account.revision + 1,
            prepaidFundedMicros: assertWalletAmount(account.prepaidFundedMicros + deposit.amountMicros),
            fundingLots: { ...account.fundingLots, [key]: deposit },
        }, updatedAt: deposit.createdAt },
    });
    return Boolean(credited.matchedCount);
}

async function activatePurchase(user: User, proof: Exclude<VerifiedProviderPurchase, { purpose: 'wallet_topup' }>, db: Db, owner?: string,
    adapter?: PaymentProviderAdapter) {
    if (user.localBilling?.contractId === proof.operationId && sameExternalReference(user.localBilling.initialPayment, proof.payment)) return true;
    const replacement = proof.purpose === 'subscription' && proof.terms.replacement ? proof.terms.replacement : undefined;
    let cancelAtPeriodEnd = proof.purpose === 'subscription' && proof.cancelAtPeriodEnd;
    if (user.localBilling && !replacement) throw new Error('The account already has a different billing contract.');
    if (replacement && proof.purpose === 'subscription' && proof.subscription) {
        if (!owner || !adapter?.recurring) throw new BillingBusyError();
        const prior = user.localBilling;
        if (await localContractClosureState(db, proof.subscription, proof.customer)) {
            throw new PaymentProviderError('unsupported', 'The replacement contract is already being closed. Review the new payment.');
        }
        if (!prior || !matchesReplacementSource(user, replacement, proof.customer)
            || sameExternalReference(proof.subscription, replacement.sourceSubscription)
            || !(+proof.periodStart >= Date.parse(replacement.sourceCoverage.endsAt))
            || !await verifyReplacementSource(adapter, prior)) {
            await retainLocalContractClosure(db, proof.subscription, proof.customer);
            throw new PaymentProviderError('unsupported', 'The previous subscription changed after checkout. The new payment requires review.');
        }
        const remote = await adapter.recurring.retrieve(proof.subscription);
        if (!sameExternalReference(remote.subscription, proof.subscription) || !sameExternalReference(remote.customer, proof.customer)
            || !sameExternalReference(remote.offer, proof.offer) || remote.status !== 'active'
            || remote.scheduledChange || remote.interval !== proof.terms.interval || Date.parse(remote.nextBillingAt) !== +proof.periodEnd) {
            throw new PaymentProviderError('invalid_response', 'The replacement subscription has not confirmed the paid period and offer.');
        }
        cancelAtPeriodEnd = remote.cancelAtPeriodEnd;
        await retainReplacedSubscription(db, user.authSubject, prior, proof.operationId);
    }
    if (!replacement && user.billingEntitlement?.source !== 'trial') {
        if (proof.purpose === 'subscription' && proof.subscription) await retainLocalContractClosure(db, proof.subscription, proof.customer);
        throw new Error('The account is no longer eligible to activate this purchase.');
    }
    const { planKey, displayName, catalogVersion, price, interval, tariffs, allowance, usageMeters, lifetimeUsageOffer, postpaid } = proof.terms;
    const tier = proof.purpose === 'lifetime' ? 'lifetime' : 'recurring';
    assertUsageTariff(tariffs.storage);
    assertUsageTariff(tariffs.transcription);
    if (!sameExternalReference(proof.terms.offer, proof.offer) || proof.offerVersion !== catalogVersion
        || price.amountMinor !== proof.price.amountMinor || price.currency.toUpperCase() !== proof.price.currency.toUpperCase()
        || tariffs.storage.kind !== 'storage' || tariffs.transcription.kind !== 'transcription'
        || tariffs.storage.usageTier !== tier || tariffs.transcription.usageTier !== tier
        || (proof.purpose === 'lifetime') !== (interval === 'lifetime')) throw new Error('The paid plan terms need review.');
    assertWalletAmount(allowance.storageBytes);
    assertWalletAmount(allowance.transcriptionSeconds);
    if (proof.purpose === 'lifetime' && (allowance.storageBytes || allowance.transcriptionSeconds)) {
        throw new Error('Lifetime ownership does not include recurring resource allowances.');
    }
    if (proof.purpose === 'subscription' && usageMeters) {
        if (!proof.subscription) throw new Error('An on-demand authorization cannot collect native metering.');
        if (interval === 'lifetime' || !await adapter?.recurring?.verifyMeteredSubscription?.({
            customer: proof.customer, subscription: proof.subscription, offer: proof.offer, interval, principal: price, usageMeters,
        })) throw new Error('The customer’s subscription meters could not be verified.');
    }

    const now = new Date();
    const postpaidUsage = proof.purpose === 'subscription' && proof.authorization ? createPostpaidUsage({
        contractId: proof.operationId, customer: proof.customer, offer: proof.offer, authorization: proof.authorization,
        purchaseOperationId: proof.operationId, baseMinor: price.amountMinor, cycle: { start: proof.periodStart, end: proof.periodEnd },
    }) : undefined;
    if (proof.purpose === 'subscription' && Boolean(postpaid) !== Boolean(postpaidUsage)) throw new Error('The payment setup differs from the accepted collection terms.');
    const ledger = postpaidUsage ? getBillingAccount(user) : undefined;
    const localBilling: LocalBillingAccount = {
        version: 1, contractId: proof.operationId, source: proof.purpose, state: 'active',
        customer: proof.customer, offer: proof.offer, initialPayment: proof.payment,
        terms: { planKey, ...(displayName ? { displayName } : {}), catalogVersion, price, interval,
            ...(usageMeters ? { usageMeters } : {}), ...(postpaid ? { postpaid } : {}) }, tariffs, allowance,
        ...(lifetimeUsageOffer ? { lifetimeUsageOffer } : {}),
        activatedAt: proof.purpose === 'subscription' ? proof.periodStart : now,
        ...(proof.purpose === 'subscription' ? {
            ...(proof.subscription ? { subscription: proof.subscription } : {}),
            paidThrough: { start: proof.periodStart, end: proof.periodEnd, payment: proof.payment }, cancelAtPeriodEnd,
        } : {}),
    };
    const activated = await db.collection<User>(Collections.USERS).updateOne({
        ...(owner ? billingFence(user, owner) : {}), ...accountFence(user), planKey: user.planKey,
        ...(replacement ? { billingRecovery: user.billingRecovery ?? { $exists: false },
            localAutomaticTopup: user.localAutomaticTopup ?? { $exists: false }, billingImmediateUpgrade: user.billingImmediateUpgrade ?? { $exists: false },
        } : {}),
    }, {
        $set: { localBilling, planKey, storageAllocation: allowance.storageBytes,
            transcriptionAllocation: allowance.transcriptionSeconds,
            ...(ledger && postpaidUsage ? { billingAccount: { ...ledger, postpaidUsage, revision: ledger.revision + 1 } } : {}),
            billingEntitlement: { source: proof.purpose, reference: proof.operationId, grantedAt: now },
            ...(!replacement ? { transcriptionUsed: 0, 'billingSettings.allowOverage': false } : {}),
            ...(replacement && !isDeepStrictEqual(user.localBilling?.terms.usageMeters, usageMeters) ? { 'billingSettings.allowOverage': false } : {}),
            ...(replacement && user.localAutomaticTopup ? { 'localAutomaticTopup.enabled': false } : {}), updatedAt: now },
        $unset: { billingRecovery: '', ...(replacement && user.localAutomaticTopup ? { 'localAutomaticTopup.demand': '' } : {}) },
        ...(replacement && user.localAutomaticTopup ? { $inc: { 'localAutomaticTopup.revision': 1 } } : {}),
    });
    return Boolean(activated.matchedCount);
}

/** Applied after fetching authoritative payment evidence. Retries fence balances and paid access in the user document. */
export async function applyPurchasedBilling(proof: VerifiedProviderPurchase, db: Db, adapter?: PaymentProviderAdapter): Promise<void> {
    if (proof.purpose === 'wallet_topup') return applyWithAccountFence(proof, db);
    const user = await db.collection<User>(Collections.USERS).findOne({ authSubject: proof.subject });
    if (!user || user.softDelete?.isDeleted) return applyWithAccountFence(proof, db);
    // Initial fulfillment, checkout and administrator grants share the account lease.
    return withBillingLease(db, proof.subject, (_user, owner) => applyWithAccountFence(proof, db, owner, adapter));
}

async function applyWithAccountFence(proof: VerifiedProviderPurchase, db: Db, owner?: string, adapter?: PaymentProviderAdapter): Promise<void> {
    for (let attempt = 0; attempt < 12; attempt++) {
        const user = await db.collection<User>(Collections.USERS).findOne({ authSubject: proof.subject });
        if (!user || user.softDelete?.isDeleted) {
            const retained = user ?? await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne({ authSubject: proof.subject });
            if (retained?.localBilling && sameExternalReference(retained.localBilling.customer, proof.customer)) {
                const lotKey = ledgerKey(proof.receiptId);
                const lot = proof.purpose === 'wallet_topup' ? retained.billingAccount?.fundingLots[lotKey]
                    ?? (await readArchivedWalletFunding(db, lotKey, proof.subject))?.data : undefined;
                const posted = proof.purpose === 'wallet_topup'
                    ? lot?.id === proof.receiptId && lot.kind === 'prepaid' && lot.reference === proof.payment.id
                        && lot.source === proof.scope.provider && lot.amountMicros === proof.amountMicros
                    : proof.purpose === 'lifetime' && proof.terms.conversion
                        ? retained.localBilling.lifetimeConversion?.operationId === proof.operationId
                            && sameExternalReference(retained.localBilling.lifetimeConversion.payment, proof.payment)
                        : retained.localBilling.contractId === proof.operationId && retained.localBilling.source === proof.purpose
                            && sameExternalReference(retained.localBilling.initialPayment, proof.payment);
                if (posted) return;
            }
            // A delayed paid checkout after erasure must not recreate the user's profile or renew indefinitely.
            if (proof.purpose === 'subscription') {
                if (proof.subscription) await retainLocalContractClosure(db, proof.subscription, proof.customer);
                else await adapter?.postpaid?.revokeAuthorization(proof.authorization);
            }
            throw new Error('Payment arrived after account deletion and requires financial review.');
        }
        if (user.disabled || user.teamInvitationPending || user.billingRecovery?.purgingAt) {
            if (proof.purpose === 'subscription' && (!user.localBilling || proof.terms.replacement)) {
                if (proof.subscription) await retainLocalContractClosure(db, proof.subscription, proof.customer);
                else await adapter?.postpaid?.revokeAuthorization(proof.authorization);
            }
            throw new Error('This payment needs review before it can be applied to an account.');
        }
        if (proof.purpose === 'lifetime' && proof.terms.conversion) {
            if (!owner) throw new BillingBusyError();
            if (await recordLifetimeConversionPayment(db, user, owner, proof)) return;
            continue;
        }
        if (proof.purpose === 'wallet_topup' ? await postWalletPurchase(user, proof, db) : await activatePurchase(user, proof, db, owner, adapter)) return;
    }
    throw new Error('The billing account is busy. Retry payment reconciliation.');
}

function externalFilter(path: string, ref: ExternalReference): Filter<User> {
    return { [`${path}.provider`]: ref.provider, [`${path}.merchantAccount`]: ref.merchantAccount,
        [`${path}.environment`]: ref.environment, [`${path}.id`]: ref.id };
}

const REVERSAL_REVIEW = 'provider_payment_reversed';

type ReversalReview = NonNullable<LocalBillingAccount['reversalReviews']>[string];

function reconcileWalletReversal(account: ReturnType<typeof getBillingAccount>, lot: FundingLot, payment: PaymentSnapshot) {
    const reversals = payment.reversalDetails ?? [];
    const refunded = new Map(reversals.filter(reversal => reversal.status === 'reversed')
        .map(reversal => [reversal.reference.id, reversal]));
    const isRefund = payment.reversals === 'full' || payment.reversals === 'partial';
    if (!isRefund && refunded.size === 0) {
        if (payment.reversals === 'unknown') return { reason: 'unverified' as const };
        return payment.reversals === 'pending' || payment.reversals === 'disputed' ? { reason: 'pending' as const } : undefined;
    }
    const fullPrincipal = payment.reversals === 'full' && payment.total.currency.toUpperCase() === 'USD'
        && payment.netMinor !== undefined && payment.netMinor * 10_000 === lot.amountMicros;
    if (refunded.size === 0 || Array.from(refunded.values()).some(item => item.reference.kind !== 'refund'
        || (!fullPrincipal && (item.amount?.currency.toUpperCase() !== 'USD'
            || !Number.isSafeInteger(item.amount.amountMinor) || item.amount.amountMinor < 0)))) {
        return { reason: 'unverified' as const };
    }
    const refundedMicros = fullPrincipal ? lot.amountMicros
        : [...refunded.values()].reduce((total, item) => total + item.amount!.amountMinor * 10_000, 0);
    if (!Number.isSafeInteger(refundedMicros) || refundedMicros > lot.amountMicros
        || (payment.reversals === 'full' && refundedMicros !== lot.amountMicros)) return { reason: 'unverified' as const };
    const { consumedMicros, reservedMicros } = reconcileRefundedPrincipal(account, lot, refundedMicros);
    lot.reversalReceipts = [...new Set([...(lot.reversalReceipts ?? []), ...refunded.keys()])];
    if (consumedMicros) return { reason: 'consumed_wallet_value' as const, debtMicros: consumedMicros };
    if (reservedMicros) return { reason: 'reserved_wallet_value' as const };
    if (reversals.some(item => item.status === 'pending') || payment.reversals === 'disputed') return { reason: 'pending' as const };
    if (reversals.some(item => item.status === 'unknown')) return { reason: 'unverified' as const };
}

async function recordAdversePayment(db: Db, payment: PaymentSnapshot, walletReceiptId: string, now: Date) {
    const walletKey = ledgerKey(walletReceiptId);
    const users = db.collection<User>(Collections.USERS);
    const period = ['renewal', 'plan_change'].includes(payment.kind) && payment.servicePeriods.length === 1 ? payment.servicePeriods[0] : undefined;
    const upgradeSubject = await appliedImmediateUpgradeOwner(db, payment);
    const match = {
        ...externalFilter('localBilling.customer', payment.customer),
        $or: [externalFilter('localBilling.initialPayment', payment.payment),
            externalFilter('localBilling.paidThrough.payment', payment.payment),
            externalFilter('localBilling.pendingRenewal.payment', payment.payment),
            externalFilter(`localBilling.refundedEarlyRenewals.${providerPurchaseReceiptId(payment.payment, 'subscription')}.payment`, payment.payment),
            { [`billingAccount.fundingLots.${walletKey}.reference`]: payment.payment.id },
            ...(upgradeSubject ? [{ authSubject: upgradeSubject }] : []),
            ...(period ? [externalFilter('localBilling.subscription', period.subscription)] : [])],
    };
    const erased = db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS);
    let candidate = await users.findOne(match);
    let archived = candidate ? [] : await erased.find(match, { projection: { authSubject: 1 } }).limit(2).toArray();
    if (!candidate && !archived.length) {
        // Archive writes precede deletion of hot rows. Read them after a hot
        // miss so a deposit moving during this request stays discoverable.
        const savedFunding = await readArchivedWalletFunding(db, walletKey);
        if (savedFunding?.data.kind === 'prepaid' && savedFunding.data.id === walletReceiptId
            && savedFunding.data.reference === payment.payment.id && savedFunding.data.source === payment.payment.provider) {
            match.$or.push({ authSubject: savedFunding.authSubject });
            candidate = await users.findOne(match);
            if (!candidate) archived = await erased.find(match, { projection: { authSubject: 1 } }).limit(2).toArray();
        }
    }
    if (candidate?.softDelete?.isDeleted) throw new BillingBusyError();
    if (candidate) {
        if (!candidate.disabled) {
            if (await recordPendingRenewalAdverse(db, candidate, payment, now)) return;
            await applyAdversePayment(db, candidate, payment, walletReceiptId);
        }
        return;
    }
    if (archived.length > 1) throw new Error('The provider payment matches multiple erased accounts.');
    if (archived.length) await withBillingLease(db, archived[0].authSubject, async (owner, lease) => {
        if (await users.findOne({ authSubject: owner.authSubject }) || !await erased.findOne({ ...match, _id: owner._id })) throw new BillingBusyError();
        if (isReturnedEarlyRenewal(owner.localBilling, payment.payment)) return;
        await applyAdversePayment(db, owner, payment, walletReceiptId, lease);
    });
    else await recordReplacedSubscriptionPayment(db, payment);
}

function isReturnedEarlyRenewal(account: LocalBillingAccount | undefined, payment: ExternalReference<'payment'>) {
    const key = providerPurchaseReceiptId(payment, 'subscription');
    return sameExternalReference(account?.refundedEarlyRenewals?.[key]?.payment, payment);
}

function sameRenewal(saved: LocalPendingRenewal | undefined, candidate: LocalPendingRenewal) {
    return saved && sameExternalReference(saved.payment, candidate.payment) && +saved.start === +candidate.start && +saved.end === +candidate.end;
}

function matchesRegularRenewalPeriod(account: LocalBillingAccount, payment: PaymentSnapshot) {
    const target = expectedRenewalTarget(account);
    const [period] = payment.servicePeriods;
    return Boolean(target && period && payment.kind === 'renewal' && !payment.planChangeOperationId
        && sameExternalReference(period.subscription, target.subscription)
        && (!payment.subscription || sameExternalReference(payment.subscription, target.subscription))
        && Date.parse(period.startsAt) === Date.parse(target.startsAt) && Date.parse(period.endsAt) === Date.parse(target.endsAt)
        && (period.prorationFactor === undefined || /^1(?:\.0+)?$/.test(period.prorationFactor))
        && (!payment.products.length || payment.products.length === 1 && payment.products[0].quantity === 1
            && sameExternalReference(payment.products[0].offer, target.offer)));
}

/** A reversal of unapplied future service may block that renewal, while the old period retains its own paid proof. */
async function recordPendingRenewalAdverse(db: Db, user: User, payment: PaymentSnapshot, now: Date) {
    const account = user.localBilling;
    if (!account?.paidThrough || !account.subscription) return false;
    if (sameExternalReference(account.paidThrough.payment, payment.payment) || sameExternalReference(account.initialPayment, payment.payment)) return false;
    const refundKey = providerPurchaseReceiptId(payment.payment, 'subscription');
    if (isReturnedEarlyRenewal(account, payment.payment)) return true;
    const staged = account.pendingRenewal;
    let renewal = sameExternalReference(staged?.payment, payment.payment) ? staged : undefined;
    if (!renewal) {
        const [period] = payment.servicePeriods;
        const end = Date.parse(period?.endsAt ?? '');
        if (payment.kind !== 'renewal' || payment.planChangeOperationId || payment.status !== 'succeeded'
            || payment.servicePeriods.length !== 1 || !sameExternalReference(account.subscription, period.subscription)
            || !sameExternalReference(account.customer, payment.customer) || +account.paidThrough.end <= +now
            || Date.parse(period.startsAt) !== +account.paidThrough.end || !(end > +account.paidThrough.end)) return false;
        if (staged || !matchesRegularRenewalPeriod(account, payment)) return true;
        renewal = { start: account.paidThrough.end, end: new Date(end), payment: payment.payment };
    }
    if (payment.reversals === 'none' || renewal.adverse === 'refunded') return true;
    const adverse = isFullyRefundedPayment(payment) ? 'refunded' : 'review';
    if (staged?.adverse === adverse) return true;
    const updated = await db.collection<User>(Collections.USERS).updateOne(accountFence(user), {
        $set: { 'localBilling.pendingRenewal': { ...renewal, adverse }, updatedAt: now,
            ...(adverse === 'refunded' ? { [`localBilling.refundedEarlyRenewals.${refundKey}`]:
                { start: renewal.start, end: renewal.end, payment: renewal.payment } } : {}) },
    });
    if (!updated.matchedCount) throw new BillingBusyError();
    return true;
}

async function applyAdversePayment(db: Db, candidate: User, payment: PaymentSnapshot, walletReceiptId: string, erasedLease?: string) {
    const local = candidate.localBilling;
    if (!local) return;
    const walletKey = ledgerKey(walletReceiptId);
    const reviews = { ...local.reversalReviews };
    if (payment.reversals === 'none' && !reviews[walletKey]) return;
    const account = getBillingAccount(candidate);
    const archived = !account.fundingLots[walletKey] && (await readArchivedWalletFunding(db, walletKey, candidate.authSubject))?.data;
    const lot = account.fundingLots[walletKey] ?? (archived ? structuredClone(archived) : undefined);
    const isOwnedWalletLot = lot?.kind === 'prepaid' && lot.id === walletReceiptId
        && lot.reference === payment.payment.id && lot.source === payment.payment.provider;
    const walletApplied = isOwnedWalletLot ? reconcileWalletReversal(account, lot, payment) : undefined;
    if (isOwnedWalletLot && archived && !isDeepStrictEqual(lot, archived)) account.fundingLots[walletKey] = lot;
    const finding: Omit<ReversalReview, 'payment'> | undefined = walletApplied ?? (isOwnedWalletLot || payment.reversals === 'none' ? undefined
        : { reason: payment.reversals === 'pending' || payment.reversals === 'disputed' ? 'pending' : 'paid_service_reversed' });
    if (finding) reviews[walletKey] = { payment: payment.payment, ...finding };
    else delete reviews[walletKey];
    const hasReview = Object.keys(reviews).length > 0;
    const ownsReview = candidate.billingReview?.reason === REVERSAL_REVIEW && Object.keys(local.reversalReviews ?? {}).length > 0;
    const clearsReview = !hasReview && ownsReview;
    const pausesAccess = !erasedLease && hasReview && (local.state === 'active' || local.reversalPausedAccess === true);
    const nextState = erasedLease ? local.state : pausesAccess && local.state === 'active' ? 'review'
        : !hasReview && local.reversalPausedAccess && local.state === 'review' ? 'active' : local.state;
    const nextLocal: LocalBillingAccount = { ...local, state: nextState, reversalReviews: reviews };
    if (pausesAccess) nextLocal.reversalPausedAccess = true;
    else delete nextLocal.reversalPausedAccess;
    const before = getBillingAccount(candidate), localChanged = !isDeepStrictEqual(local, nextLocal);
    const walletChanged = isOwnedWalletLot && !isDeepStrictEqual(account, before);
    if (isOwnedWalletLot) await compactSettledWalletHistory(account, candidate, db);
    const writesWallet = isOwnedWalletLot && !isDeepStrictEqual(account, before);
    if (!localChanged && !writesWallet) return;
    const updatedAt = new Date();
    if (erasedLease && (localChanged || walletChanged)) await reopenLocalAccountCloseout(db, candidate.authSubject, updatedAt);
    const collection = db.collection<User>(erasedLease ? Collections.BILLING_DELETED_ACCOUNTS : Collections.USERS);
    const fence = erasedLease ? { ...billingFence(candidate, erasedLease), localBilling: local,
        'billingAccount.revision': candidate.billingAccount?.revision ?? { $exists: false } } : accountFence(candidate);
    const marked = await collection.updateOne(fence, {
        $set: {
            localBilling: nextLocal,
            ...(hasReview && !candidate.billingReview ? { billingReview: { reason: REVERSAL_REVIEW, createdAt: updatedAt } } : {}),
            ...(writesWallet ? { billingAccount: { ...account, revision: account.revision + 1 } } : {}),
            updatedAt,
        },
        ...(clearsReview ? { $unset: { billingReview: '' } } : {}),
    });
    if (!marked.matchedCount) throw new BillingBusyError();
}

/** Extend service only from a paid, contiguous renewal on an already owned contract. */
export async function applyLocalPaymentChange(db: Db, adapter: PaymentProviderAdapter, payment: PaymentSnapshot, walletReceiptId: string, now = new Date()) {
    if (await recordReplacedSubscriptionPayment(db, payment)) return;
    const conversion = await recordPendingConversionReversal(db, payment);
    if (conversion?.state === 'erased') await reopenLocalAccountCloseout(db, conversion.subject, now);
    if (conversion) return;
    if (payment.status === 'succeeded' && ['renewal', 'plan_change'].includes(payment.kind) && payment.servicePeriods.length === 1) {
        const period = payment.servicePeriods[0];
        const match = { ...externalFilter('localBilling.customer', payment.customer), ...externalFilter('localBilling.subscription', period.subscription),
            'localBilling.paidThrough.end': { $lt: new Date(period.endsAt) } };
        const erased = await db.collection<User>(Collections.USERS).findOne({ ...match, 'softDelete.isDeleted': true }, { projection: { authSubject: 1 } })
            ?? await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne(match, { projection: { authSubject: 1 } });
        if (erased) {
            await reopenLocalAccountCloseout(db, erased.authSubject, now, payment.reversals === 'full' ? undefined : 'renewal_payment_after_closure');
            return;
        }
    }
    if ((payment.reversals !== 'none' || payment.reversalDetails?.length) && await reconcileWalletRefundForPayment(db, adapter, payment)) return;
    if (payment.reversals !== 'none') {
        return recordAdversePayment(db, payment, walletReceiptId, now);
    }
    if (payment.reversalDetails?.some(reversal => reversal.status === 'cleared')) await recordAdversePayment(db, payment, walletReceiptId, now);
    if (payment.kind === 'plan_change' && payment.status === 'succeeded' && payment.planChangeOperationId) {
        const unpaidQuote = await db.collection<User>(Collections.USERS).findOne({
            ...externalFilter('localBilling.customer', payment.customer),
            'localBilling.planChange.id': payment.planChangeOperationId,
            'localBilling.planChange.immediateQuote': { $exists: true },
        });
        if (unpaidQuote) throw new Error('The provider returned a payment for an unsubmitted immediate preview. Review payment ownership and terms.');
    }
    if (!['renewal', 'plan_change'].includes(payment.kind) || payment.status !== 'succeeded' || payment.servicePeriods.length !== 1) return;
    const [period] = payment.servicePeriods;
    const users = db.collection<User>(Collections.USERS);
    const user = await users.findOne({
        ...externalFilter('localBilling.customer', payment.customer),
        ...externalFilter('localBilling.subscription', period.subscription),
        disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
    });
    const account = user?.localBilling;
    if (!user || !account) { await recordReplacedSubscriptionPayment(db, payment); return; }
    if (account.source !== 'subscription' || account.state !== 'active' || !account.paidThrough) return;
    const start = new Date(period.startsAt), end = new Date(period.endsAt);
    if (!Number.isFinite(start.valueOf()) || !Number.isFinite(end.valueOf()) || end <= start) throw new Error('The paid renewal period is invalid.');
    if (end <= account.paidThrough.end) return;
    if (start.valueOf() !== account.paidThrough.end.valueOf()) throw new Error('A prior paid period must be reconciled first.');
    if (!adapter.recurring) throw new Error('The provider cannot verify the renewal contract.');
    const subscription = await adapter.recurring.retrieve(period.subscription);
    if (!sameExternalReference(subscription.subscription, account.subscription) || !sameExternalReference(subscription.customer, account.customer)) {
        throw new Error('The provider renewal does not match the owned contract.');
    }
    const change = resolvePaidChange(account, subscription.offer, start);
    if ((!change && !sameExternalReference(subscription.offer, account.offer)) || (payment.kind === 'plan_change' && !change)) {
        throw new Error('The paid renewal does not match the approved offer.');
    }
    if (change && (payment.planChangeOperationId ? payment.planChangeOperationId !== change.id : !change.remoteChangeId)) {
        throw new Error('The plan-change payment has no matching scheduled operation.');
    }
    const fullRenewal = change && (account.terms.interval === 'year' || change.target.interval === 'year');
    if (change) {
        if (start > now) throw new Error('The paid plan change is waiting for its renewal boundary.');
        if (localUsageWindow(account, start)?.start.valueOf() !== start.valueOf()) {
            throw new Error('The plan-change service period does not start at the saved monthly boundary.');
        }
        if (fullRenewal) {
            const interval = change.target.interval;
            const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
            const nextProviderBill = Date.parse(subscription.nextBillingAt);
            const atTargetBoundary = localUsageWindow({ ...account, usageAnchorAt: start }, end)?.start.valueOf() === end.valueOf();
            if (adapter.scope.environment !== 'test' || (interval !== 'month' && interval !== 'year')
                || subscription.interval !== interval || subscription.status !== 'active'
                || !Number.isFinite(nextProviderBill) || nextProviderBill < end.valueOf()
                || !atTargetBoundary || months !== (interval === 'year' ? 12 : 1)
                || !/^1(?:\.0+)?$/.test(period.prorationFactor ?? '') || payment.planChangeOperationId !== change.id) {
                throw new Error('The provider has not verified a full paid plan change at the saved renewal boundary.');
            }
        } else if (localUsageWindow(account, start)?.end.valueOf() !== end.valueOf()) {
            throw new Error('The plan-change service period does not match the saved monthly boundary.');
        }
    }
    const recovery = account.renewalRecovery;
    if (recovery && recovery.state !== 'quoted' && Date.parse(recovery.target.startsAt) === start.valueOf()
        && (payment.invoiceReference !== recovery.quote.invoice.id || Date.parse(recovery.target.endsAt) !== end.valueOf()
            || payment.total.currency !== recovery.quote.due.currency || payment.total.amountMinor !== recovery.quote.due.amountMinor)) {
        throw new Error('The renewal payment does not match the confirmed overdue invoice.');
    }
    const offer = change?.target.offer ?? account.offer;
    const price = change?.target.price ?? account.terms.price;
    if (payment.total.currency.toUpperCase() !== price.currency.toUpperCase()
        || payment.netMinor === undefined || payment.total.amountMinor < payment.netMinor
        || (payment.products.length > 0 && (payment.products.length !== 1 || payment.products[0].quantity !== 1
            || !sameExternalReference(offer, payment.products[0].offer)))) throw new Error('The renewal amount or offer requires review.');
    const pending = account.planChange;
    const usageMeters = account.terms.usageMeters;
    if (usageMeters) {
        const interval = account.terms.interval;
        if (change || interval === 'lifetime' || !account.subscription || !matchesRegularRenewalPeriod(account, payment)) {
            throw new Error('The Dodo metered renewal does not match the saved billing window.');
        }
        const verified = await adapter.recurring.verifyMeteredRenewal?.({
            customer: account.customer, subscription: account.subscription, offer, startsAt: start.toISOString(), endsAt: end.toISOString(),
            interval, principal: price, usageMeters, usageStartsAt: account.paidThrough.start.toISOString(), usageEndsAt: start.toISOString(),
        }, payment);
        if (!verified || !await verifyLocalMeteredCycle(db, user, account.paidThrough.start, start, verified.quantities)) {
            throw new Error('The Dodo metered renewal does not match settled usage.');
        }
    } else if (payment.netMinor !== price.amountMinor || payment.includesUsage) {
        const interval = account.terms.interval;
        const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
        if (change || payment.kind !== 'renewal' || payment.planChangeOperationId || isPendingLocalPlanChange(pending)
            || (recovery && recovery.state !== 'quoted') || account.lifetimeConversion || !account.subscription
            || interval === 'lifetime' || payment.includesUsage || payment.netMinor < 0 || payment.netMinor > price.amountMinor
            || months !== (interval === 'year' ? 12 : 1) || localUsageWindow(account, start)?.start.valueOf() !== start.valueOf()
            || localUsageWindow(account, end)?.start.valueOf() !== end.valueOf()
            || !await adapter.recurring.verifyDiscountedRenewal?.({
                customer: account.customer, subscription: account.subscription, offer,
                startsAt: start.toISOString(), endsAt: end.toISOString(), interval, principal: price,
            }, payment)) throw new Error('The renewal amount or offer requires review.');
    }
    if (!change && isPendingLocalPlanChange(pending) && pending!.effectiveAt <= start && subscription.scheduledChange) {
        throw new Error('The scheduled plan change and source renewal require reconciliation.');
    }
    const renewal = { start, end, payment: payment.payment };
    const staged = account.pendingRenewal;
    const matchingStage = sameExternalReference(staged?.payment, payment.payment);
    if (!change && (payment.netMinor === price.amountMinor || start > now || matchingStage) && (!matchesRegularRenewalPeriod(account, payment)
        || subscription.interval !== undefined && subscription.interval !== account.terms.interval)) {
        throw new Error('The renewal does not match the expected billing window.');
    }
    if (isReturnedEarlyRenewal(account, payment.payment)) {
        throw new Error('The saved renewal payment conflicts with the current evidence.');
    }
    if (staged) {
        if (!matchingStage) {
            if (staged.adverse !== 'refunded') throw new Error('A different payment already covers the next renewal and requires reconciliation.');
        } else {
            if (!sameRenewal(staged, renewal) || staged.adverse === 'refunded') throw new Error('The saved renewal payment conflicts with the current evidence.');
            if (staged.adverse === 'review' && !isDeepStrictEqual(await adapter.retrievePayment(staged.payment), payment)) {
                throw new Error('The saved renewal reversal still requires reconciliation.');
            }
        }
    }
    if (start > now) {
        if (sameRenewal(staged, renewal) && !staged?.adverse) return;
        const saved = await users.updateOne(accountFence(user), { $set: { 'localBilling.pendingRenewal': renewal, updatedAt: now } });
        if (saved.matchedCount) return;
        const latest = (await users.findOne({ _id: user._id }))?.localBilling;
        if (sameRenewal(latest?.pendingRenewal, renewal) || sameRenewal(latest?.paidThrough, renewal)) return;
        throw new BillingBusyError();
    }
    const nextAccount: LocalBillingAccount = { ...account, paidThrough: renewal };
    delete nextAccount.pendingRenewal;
    if (change) {
        const { allowance, tariffs, catalogVersion, planKey, displayName, interval } = change.target;
        nextAccount.offer = offer;
        nextAccount.terms = { catalogVersion, planKey, ...(displayName ? { displayName } : {}), price, interval };
        if (fullRenewal) nextAccount.usageAnchorAt = start;
        nextAccount.tariffs = tariffs;
        delete nextAccount.usageTariffRollout;
        nextAccount.allowance = allowance;
        nextAccount.planChange = { ...change, state: 'applied', appliedPayment: payment.payment };
    } else if (pending && pending.effectiveAt <= start && pending.state !== 'applied') {
        nextAccount.planChange = { ...pending, state: 'canceled' };
    }
    const extended = await users.updateOne(accountFence(user), {
        $set: {
            localBilling: nextAccount,
            ...(change ? { planKey: change.target.planKey,
                storageAllocation: change.target.allowance.storageBytes, transcriptionAllocation: change.target.allowance.transcriptionSeconds } : {}),
            updatedAt: new Date(),
        },
    });
    if (!extended.matchedCount && !sameRenewal((await users.findOne({ _id: user._id }))?.localBilling?.paidThrough, renewal)) {
        throw new Error('The account changed during renewal. Retry reconciliation.');
    }
}
