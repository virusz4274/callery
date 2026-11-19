import 'server-only';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { sameExternalReference } from '@/lib/billing/local-account';
import { assertProviderReference, PaymentProviderError, type ExternalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { providerPurchaseReceiptId } from '@/lib/billing/purchases';
import { assertWalletAmount, walletBalance } from '@/lib/billing/retail-wallet';
import { confirmedTaxFreeWalletRefunds, type WalletRefundOperation, type WalletRefundReceipt } from '@/lib/billing/wallet-refund';
import { compactSettledWalletHistory, getBillingAccount, ledgerKey, readArchivedWalletRefund, type BillingAccount } from './account-ledger';
import { billingFence, BillingBusyError, withBillingLease } from './account-lock';

const busy = () => new BillingBusyError();
const unavailable = (message: string) => new PaymentProviderError('unsupported', message);
const recheckMs = 5 * 60_000;

export type WalletRefundRequest = { subject: string; payment: ExternalReference<'payment'>; operationId: string; grossMinor: number; partial?: true };

function refundProvider(adapter: PaymentProviderAdapter) {
    if (!adapter.refunds) throw unavailable('The wallet refund connection is unavailable.');
    return adapter.refunds;
}

async function refundOwner(db: Db, subject: string) {
    return await db.collection<User>(Collections.USERS).findOne({ authSubject: subject })
        ?? await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne({ authSubject: subject });
}

function lotFor(account: BillingAccount, payment: ExternalReference<'payment'>) {
    const lot = account.fundingLots[ledgerKey(providerPurchaseReceiptId(payment, 'wallet_topup'))];
    return lot?.kind === 'prepaid' && lot.source === payment.provider && lot.reference === payment.id ? lot : undefined;
}

function verifyOriginalPayment(user: User, ref: ExternalReference<'payment'>, payment: PaymentSnapshot) {
    return sameExternalReference(ref, payment.payment) && sameExternalReference(user.localBilling?.customer, payment.customer)
        && payment.status === 'succeeded' && ['one_time', 'on_demand'].includes(payment.kind)
        && payment.correlation?.purpose === 'wallet_topup' && payment.total.currency === 'USD'
        && Number.isSafeInteger(payment.netMinor) && payment.netMinor! > 0 && Number.isSafeInteger(payment.total.amountMinor)
        && payment.total.amountMinor >= payment.netMinor!;
}

function unusedPrincipal(lot: NonNullable<ReturnType<typeof lotFor>>) {
    return assertWalletAmount(lot.amountMicros - (lot.spentMicros ?? 0) - lot.creditedMicros - (lot.revokedMicros ?? 0));
}

async function quoteForUser(user: User, adapter: PaymentProviderAdapter, ref: ExternalReference<'payment'>,
    partialMinor?: number, existing?: WalletRefundOperation) {
    assertProviderReference(adapter.scope, 'payment', ref);
    // A return to the original payment does not grant access or admit new work.
    if (!user.localBilling) throw unavailable('This account does not have a local wallet.');
    const account = getBillingAccount(user), lot = lotFor(account, ref);
    const balance = walletBalance(account), existingHold = existing?.principalMicros ?? 0;
    if (partialMinor !== undefined && (!Number.isSafeInteger(partialMinor) || partialMinor <= 0 || !Number.isSafeInteger(partialMinor * 10_000))) {
        throw new PaymentProviderError('invalid_request', 'Provide a positive whole-cent USD partial refund amount.');
    }
    const availableMicros = balance.fundedMicros - balance.spentMicros - balance.reservedMicros + existingHold;
    if (!lot || (lot.refundHeldMicros ?? 0) !== existingHold) throw unavailable('The original unheld wallet deposit is unavailable.');
    const principalMicros = partialMinor === undefined ? lot.amountMicros : partialMinor * 10_000;
    if (partialMinor === undefined && (unusedPrincipal(lot) !== lot.amountMicros || availableMicros < principalMicros)) {
        throw unavailable('Only a whole unspent wallet deposit with enough unreserved credit can be returned.');
    }
    if (partialMinor !== undefined && (principalMicros > unusedPrincipal(lot) || principalMicros > availableMicros)) {
        throw unavailable('The partial return exceeds the unused and unreserved principal of this wallet deposit.');
    }
    const payment = await adapter.retrievePayment(ref);
    if (!verifyOriginalPayment(user, ref, payment) || lot.amountMicros !== payment.netMinor! * 10_000) {
        throw unavailable('The original wallet payment or its refundable value could not be verified.');
    }
    if (partialMinor === undefined) {
        if (payment.reversals !== 'none') throw unavailable('The original wallet payment or its refundable value could not be verified.');
        return { customer: payment.customer, principalMicros, grossMinor: payment.total.amountMinor };
    }
    const alreadyRefundedMinor = confirmedTaxFreeWalletRefunds(payment), capturedMinor = payment.total.amountMinor;
    const provider = refundProvider(adapter);
    if (alreadyRefundedMinor === undefined || alreadyRefundedMinor * 10_000 !== (lot.revokedMicros ?? 0) || !provider.quotePartial
        || alreadyRefundedMinor + partialMinor >= capturedMinor) {
        throw unavailable('Partial returns require an exact tax-free original payment and fully reconciled prior refunds.');
    }
    const { lineItemId } = await provider.quotePartial({ payment: ref, customer: payment.customer,
        amount: { amountMinor: partialMinor, currency: 'USD' }, capturedMinor, alreadyRefundedMinor });
    if (!lineItemId) throw unavailable('The provider did not confirm the original payment line.');
    return { customer: payment.customer, principalMicros, grossMinor: partialMinor, partial: { lineItemId, capturedMinor, alreadyRefundedMinor } };
}

export async function previewWalletRefund(db: Db, adapter: PaymentProviderAdapter, subject: string, payment: ExternalReference<'payment'>, partialMinor?: number) {
    refundProvider(adapter);
    const user = await refundOwner(db, subject);
    if (!user || user.billingAccount?.walletRefund) throw unavailable('The billing account is unavailable or already has a refund underway.');
    const { principalMicros, grossMinor } = await quoteForUser(user, adapter, payment, partialMinor);
    return { principalMicros, grossMinor, currency: 'USD' as const };
}

async function writeAccount(db: Db, user: User, owner: string, account: BillingAccount) {
    const users = db.collection<User>(Collections.USERS);
    const collection = await users.findOne({ _id: user._id }) ? users : db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS);
    await compactSettledWalletHistory(account, user, db);
    const written = await collection.updateOne({
        ...billingFence(user, owner), localBilling: user.localBilling,
        ...(user.billingAccount ? { 'billingAccount.revision': account.revision } : { billingAccount: { $exists: false } }),
    }, { $set: { billingAccount: { ...account, revision: account.revision + 1 }, updatedAt: new Date() } });
    if (!written.matchedCount) throw busy();
}

async function refundResult(db: Db, account: BillingAccount, request: WalletRefundRequest) {
    const key = ledgerKey(request.operationId);
    const existing = account.walletRefundReceipts?.[key] ?? await readArchivedWalletRefund(db, request.subject, key) ?? account.walletRefund;
    if (existing && (existing.id !== request.operationId || !sameExternalReference(existing.payment, request.payment)
        || existing.grossMinor !== request.grossMinor || Boolean(existing.partial) !== Boolean(request.partial))) {
        throw unavailable('A different wallet refund is already recorded.');
    }
    return existing;
}

export async function readWalletRefund(db: Db, request: WalletRefundRequest) {
    const user = await refundOwner(db, request.subject);
    return user ? refundResult(db, getBillingAccount(user), request) : undefined;
}

async function reserveRefund(db: Db, adapter: PaymentProviderAdapter, input: WalletRefundRequest, now: Date) {
    return withBillingLease(db, input.subject, async (user, owner) => {
        const account = getBillingAccount(user), existing = await refundResult(db, account, input);
        if (existing) return existing;
        const quote = await quoteForUser(user, adapter, input.payment, input.partial ? input.grossMinor : undefined);
        if (quote.grossMinor !== input.grossMinor) throw unavailable('The original payment amount changed. Review the refund again.');
        const lot = lotFor(account, input.payment)!;
        lot.refundHeldMicros = quote.principalMicros;
        account.prepaidReservedMicros = assertWalletAmount(account.prepaidReservedMicros + quote.principalMicros);
        const operation: WalletRefundOperation = { id: input.operationId, payment: input.payment, customer: quote.customer,
            principalMicros: quote.principalMicros, grossMinor: quote.grossMinor, startedAt: now, state: 'reserved', ...(quote.partial ? { partial: quote.partial } : {}) };
        account.walletRefund = operation;
        await writeAccount(db, user, owner, account);
        return operation;
    });
}

async function claimRefund(db: Db, adapter: PaymentProviderAdapter, input: WalletRefundRequest, now: Date) {
    return withBillingLease(db, input.subject, async (user, owner) => {
        const account = getBillingAccount(user), operation = await refundResult(db, account, input);
        if (operation?.state !== 'reserved') return { operation, claimed: false } as const;
        const quote = await quoteForUser(user, adapter, input.payment, input.partial ? input.grossMinor : undefined, operation);
        if (quote.grossMinor !== operation.grossMinor || quote.principalMicros !== operation.principalMicros
            || !sameExternalReference(quote.customer, operation.customer) || quote.partial?.lineItemId !== operation.partial?.lineItemId
            || quote.partial?.alreadyRefundedMinor !== operation.partial?.alreadyRefundedMinor
            || quote.partial?.capturedMinor !== operation.partial?.capturedMinor) throw unavailable('Refund details changed before submission.');
        const submitted: WalletRefundOperation = { ...operation, state: 'submitting', nextCheckAt: new Date(now.getTime() + recheckMs) };
        account.walletRefund = submitted;
        await writeAccount(db, user, owner, account);
        return { operation: submitted, claimed: true } as const;
    });
}

function settleRefund(account: BillingAccount, operation: WalletRefundOperation, state: WalletRefundReceipt['state'], now: Date, refund?: ExternalReference<'refund'>) {
    const lot = lotFor(account, operation.payment);
    if (!lot || lot.refundHeldMicros !== operation.principalMicros || account.prepaidReservedMicros < operation.principalMicros
        || (state === 'refunded' && (!refund || unusedPrincipal(lot) < operation.principalMicros
            || (lot.revokedMicros ?? 0) !== (operation.partial?.alreadyRefundedMinor ?? 0) * 10_000
            || (!operation.partial && unusedPrincipal(lot) !== lot.amountMicros)))) {
        throw new Error('The original wallet hold could not be safely reconciled.');
    }
    delete lot.refundHeldMicros;
    account.prepaidReservedMicros -= operation.principalMicros;
    if (state === 'refunded' && refund) {
        lot.revokedMicros = assertWalletAmount((lot.revokedMicros ?? 0) + operation.principalMicros);
        lot.reversalReceipts = [...new Set([...(lot.reversalReceipts ?? []), refund.id])];
        account.prepaidFundedMicros = assertWalletAmount(account.prepaidFundedMicros - operation.principalMicros);
    }
    const { nextCheckAt: _nextCheck, ...retained } = operation;
    const receipt: WalletRefundReceipt = { ...retained, state, finishedAt: now, ...(refund ? { refund } : {}) };
    (account.walletRefundReceipts ??= {})[ledgerKey(operation.id)] = receipt;
    delete account.walletRefund;
    return receipt;
}

export async function startWalletRefund(db: Db, adapter: PaymentProviderAdapter, input: WalletRefundRequest, now = new Date()) {
    const provider = refundProvider(adapter);
    if (input.partial ? !provider.createPartial : !provider.createFull) throw unavailable('New wallet refunds are unavailable for this payment connection.');
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.operationId) || !Number.isSafeInteger(input.grossMinor) || input.grossMinor <= 0) {
        throw new PaymentProviderError('invalid_request', 'Provide the refund operation ID and reviewed original payment amount.');
    }
    const reserved = await reserveRefund(db, adapter, input, now);
    if (reserved.state !== 'reserved') return reserved;
    const { operation, claimed } = await claimRefund(db, adapter, input, now);
    if (!claimed) return operation ?? reserved;
    let refund: ExternalReference<'refund'> | undefined;
    try {
        const request = { payment: operation.payment, customer: operation.customer, operationId: operation.id };
        refund = operation.partial ? await provider.createPartial!({ ...request, ...operation.partial,
            amount: { currency: 'USD', amountMinor: operation.grossMinor } }) : await provider.createFull!(request);
        assertProviderReference(adapter.scope, 'refund', refund);
    } catch (error) {
        if (error instanceof PaymentProviderError && error.code === 'preflight_failed') return await releaseRefundAtFence(db, input, 'submitting', now) ?? operation;
        return operation; /* An uncertain POST is never repeated. */
    }
    return withBillingLease(db, input.subject, async (user, owner) => {
        const account = getBillingAccount(user), existing = await refundResult(db, account, input);
        if (!existing || existing.state !== 'submitting') return existing ?? operation;
        const submitted: WalletRefundOperation = { ...existing, state: 'submitted', refund };
        account.walletRefund = submitted;
        await writeAccount(db, user, owner, account);
        return submitted;
    });
}

/** Only a request that never reached the submission fence can be abandoned locally. */
export async function releaseUnsubmittedWalletRefund(db: Db, input: WalletRefundRequest, now = new Date()) {
    return releaseRefundAtFence(db, input, 'reserved', now);
}

async function releaseRefundAtFence(db: Db, input: WalletRefundRequest, state: 'reserved' | 'submitting', now: Date) {
    return withBillingLease(db, input.subject, async (user, owner) => {
        const account = getBillingAccount(user), operation = await refundResult(db, account, input);
        if (!operation || operation.state === 'failed') return operation;
        if (operation.state !== state) throw unavailable('Only a refund known not to have been submitted can be released here.');
        const receipt = settleRefund(account, operation, 'failed', now);
        await writeAccount(db, user, owner, account);
        return receipt;
    });
}

async function matchingRemoteRefund(adapter: PaymentProviderAdapter, operation: WalletRefundOperation, payment: PaymentSnapshot) {
    const provider = refundProvider(adapter);
    if (!sameExternalReference(payment.payment, operation.payment) || !sameExternalReference(payment.customer, operation.customer)) {
        throw new Error('The original wallet payment owner changed.');
    }
    const candidates = operation.refund ? [operation.refund]
        : payment.reversalDetails?.flatMap(item => item.reference.kind === 'refund' ? [{ ...item.reference, kind: 'refund' as const }] : []) ?? [];
    if (!operation.refund && provider.listForPayment) candidates.push(...await provider.listForPayment({
        payment: operation.payment, customer: operation.customer, since: new Date(operation.startedAt.getTime() - recheckMs),
    }));
    const uniqueCandidates = new Map(candidates.map(candidate => [candidate.id, candidate]));
    if (uniqueCandidates.size > 10) throw new Error('The provider refund list needs review.');
    const matches = [];
    for (const candidate of uniqueCandidates.values()) {
        const observed = await provider.retrieve(candidate);
        if (sameExternalReference(observed.refund, candidate) && observed.operationId === operation.id
            && (operation.partial ? !observed.full && observed.lineItemId === operation.partial.lineItemId : observed.full)
            && sameExternalReference(observed.customer, operation.customer) && sameExternalReference(observed.payment, operation.payment)) matches.push(observed);
    }
    if (matches.length > 1) throw new Error('The original wallet payment has multiple refunds for this operation.');
    return matches[0];
}

function includesVerifiedPartialReturn(payment: PaymentSnapshot, operation: WalletRefundOperation, ref: ExternalReference<'refund'>) {
    const partial = operation.partial;
    if (!partial) return true;
    const returned = confirmedTaxFreeWalletRefunds(payment);
    return payment.total.amountMinor === partial.capturedMinor && returned !== undefined
        && returned >= partial.alreadyRefundedMinor + operation.grossMinor
        && Boolean(payment.reversalDetails?.some(item => sameExternalReference(item.reference, ref) && item.status === 'reversed'
            && !item.full && item.amount?.currency === 'USD' && item.amount.amountMinor === operation.grossMinor));
}

/** Resolve an approved refund only from its owned provider operation and amount. */
export async function reconcileWalletRefund(db: Db, adapter: PaymentProviderAdapter, subject: string, now = new Date(), snapshot?: PaymentSnapshot, operationId?: string) {
    return withBillingLease(db, subject, async (user, owner) => {
        const account = getBillingAccount(user), operation = account.walletRefund;
        if (!operation) return;
        if (operationId && operation.id !== operationId) throw unavailable('The wallet refund changed before reconciliation.');
        assertProviderReference(adapter.scope, 'payment', operation.payment);
        if (operation.state === 'reserved') {
            if (!snapshot || !sameExternalReference(snapshot.payment, operation.payment)
                || !sameExternalReference(snapshot.customer, operation.customer)) return operation;
            const unchanged = operation.partial ? confirmedTaxFreeWalletRefunds(snapshot) === operation.partial.alreadyRefundedMinor
                : snapshot.reversals === 'none';
            if (unchanged) return operation;
            const receipt = settleRefund(account, operation, 'failed', now);
            await writeAccount(db, user, owner, account);
            return receipt;
        }
        const payment = snapshot ?? await adapter.retrievePayment(operation.payment);
        const remote = await matchingRemoteRefund(adapter, operation, payment);
        const nextCheckAt = new Date(now.getTime() + recheckMs);
        if (remote?.status === 'cleared') {
            const receipt = settleRefund(account, operation, 'failed', now, remote.refund);
            await writeAccount(db, user, owner, account);
            return receipt;
        }
        if (remote?.status === 'reversed' && remote.amount?.currency === 'USD' && remote.amount.amountMinor === operation.grossMinor
            && includesVerifiedPartialReturn(payment, operation, remote.refund)) {
            const receipt = settleRefund(account, operation, 'refunded', now, remote.refund);
            await writeAccount(db, user, owner, account);
            return receipt;
        }
        account.walletRefund = { ...operation, ...(remote ? { refund: remote.refund, state: 'submitted' } : {}), nextCheckAt };
        await writeAccount(db, user, owner, account);
        return account.walletRefund;
    });
}

export async function reconcileWalletRefundForPayment(db: Db, adapter: PaymentProviderAdapter, payment: PaymentSnapshot) {
    if (!adapter.refunds || payment.correlation?.purpose !== 'wallet_topup') return false;
    const match = { 'billingAccount.walletRefund.payment.provider': payment.payment.provider,
        'billingAccount.walletRefund.payment.environment': payment.payment.environment,
        'billingAccount.walletRefund.payment.merchantAccount': payment.payment.merchantAccount,
        'billingAccount.walletRefund.payment.id': payment.payment.id, 'billingAccount.walletRefund.customer.id': payment.customer.id };
    const owner = await db.collection<User>(Collections.USERS).findOne(match, { projection: { authSubject: 1 } })
        ?? await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne(match, { projection: { authSubject: 1 } });
    if (!owner) return false;
    const result = await reconcileWalletRefund(db, adapter, owner.authSubject, new Date(), payment);
    return result?.state === 'reserved' || result?.state === 'submitting' || result?.state === 'submitted';
}

export async function reconcilePendingWalletRefunds(db: Db, adapter: PaymentProviderAdapter, applySeparateReversals?: (payment: PaymentSnapshot) => Promise<void>, now = new Date()) {
    const result = { checked: 0, failed: 0 };
    if (!adapter.refunds) return result;
    const match = {
        'billingAccount.walletRefund.payment.provider': adapter.scope.provider,
        'billingAccount.walletRefund.payment.environment': adapter.scope.environment,
        'billingAccount.walletRefund.payment.merchantAccount': adapter.scope.merchantAccount,
        'billingAccount.walletRefund.payment.id': { $type: 'string' },
        'billingAccount.walletRefund.nextCheckAt': { $lte: now },
    };
    for (const name of [Collections.USERS, Collections.BILLING_DELETED_ACCOUNTS]) {
        const users = db.collection<User>(name);
        for (const user of await users.find(match).sort({ 'billingAccount.walletRefund.nextCheckAt': 1 }).limit(6).toArray()) {
            const operation = user.billingAccount?.walletRefund;
            if (!operation) continue;
            result.checked++;
            try {
                const payment = await adapter.retrievePayment(operation.payment);
                const reconciled = await reconcileWalletRefund(db, adapter, user.authSubject, now, payment, operation.id);
                if ((reconciled?.state === 'failed' || reconciled?.state === 'refunded' && operation.partial) && payment.reversals !== 'none') {
                    await applySeparateReversals?.(payment);
                }
            }
            catch {
                result.failed++;
                // Back off inaccessible refunds so they cannot fill every worker batch.
                await withBillingLease(db, user.authSubject, async (current, owner) => {
                    const account = getBillingAccount(current), pending = account.walletRefund;
                    if (pending?.id !== operation.id || !pending.nextCheckAt || pending.nextCheckAt > now) return;
                    account.walletRefund = { ...pending, nextCheckAt: new Date(now.getTime() + recheckMs) };
                    await writeAccount(db, current, owner, account);
                }).catch(() => {});
            }
        }
    }
    return result;
}
