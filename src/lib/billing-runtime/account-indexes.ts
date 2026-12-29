import type { Db } from 'mongodb';
import type { InitializationIndexGroup } from '@/lib/db/index-definitions';

const customerScope = { 'localBilling.customer.provider': 1, 'localBilling.customer.merchantAccount': 1, 'localBilling.customer.environment': 1 } as const;
const lifetimeUsageSetupDue = {
    key: { ...customerScope, 'localBilling.lifetimeUsageCheckout.nextCheckAt': 1, _id: 1 }, name: 'lifetime_usage_setup_due',
    partialFilterExpression: { 'localBilling.lifetimeUsageCheckout.nextCheckAt': { $type: 'date' } },
} as const;
const founderSetupDue = {
    key: { 'localBilling.lifetimeUsageOffer.provider': 1, 'localBilling.lifetimeUsageOffer.merchantAccount': 1,
        'localBilling.lifetimeUsageOffer.environment': 1, 'localBilling.lifetimeUsageCheckout.nextCheckAt': 1, _id: 1 },
    name: 'founder_mandate_setup_due',
    partialFilterExpression: { 'localBilling.lifetimeUsageCheckout.nextCheckAt': { $type: 'date' } },
} as const;
const postpaidDue = {
    key: { 'billingAccount.postpaidUsage.customer.provider': 1, 'billingAccount.postpaidUsage.customer.merchantAccount': 1,
        'billingAccount.postpaidUsage.customer.environment': 1, 'billingAccount.postpaidUsage.nextCheckAt': 1, _id: 1 },
    name: 'postpaid_settlement_due', partialFilterExpression: { 'billingAccount.postpaidUsage.nextCheckAt': { $type: 'date' } },
} as const;

/** One manifest is shared by runtime constraints and read-only db:init inspection. */
export const BILLING_INDEX_GROUPS: InitializationIndexGroup[] = [
    { collection: 'billing_deleted_accounts', indexes: [{ key: { authSubject: 1 }, unique: true }, postpaidDue, lifetimeUsageSetupDue, founderSetupDue] },
    { collection: 'billing_retired_postpaid_contracts', indexes: [{ key: { subject: 1, archivedAt: -1 } }] },
    { collection: 'billing_retired_postpaid_payments', indexes: [{ key: { subject: 1, lastObservedAt: -1 } }] },
    { collection: 'billing_settlements', indexes: [
        { key: { state: 1, nextCheckAt: 1, updatedAt: 1 } }, { key: { state: 1, settledAt: 1 } },
    ] },
    { collection: 'billing_local_erased_audio', indexes: [{ key: { settledAt: 1, nextCheckAt: 1, _id: 1 } }] },
    { collection: 'billing_provider_attempts', indexes: [
        { key: { authSubject: 1, recordingId: 1, provider: 1, 'receipt.sourceAttemptId': 1 } },
    ] },
    { collection: 'billing_financial_archive', indexes: [
        { key: { authSubject: 1, kind: 1 } },
        { key: { authSubject: 1, kind: 1, 'data.start': -1, _id: -1 }, partialFilterExpression: { kind: 'local-period' } },
        { key: { authSubject: 1, kind: 1, 'data.acceptedAt': -1, _id: -1 }, partialFilterExpression: { kind: 'local-audio', 'data.state': 'released' } },
    ] },
    { collection: 'billing_usage_receipts', indexes: [
        { key: { authSubject: 1, acceptedAt: 1 } },
        { key: { authSubject: 1, acceptedAt: -1, _id: -1 }, partialFilterExpression: { localContractId: { $type: 'string' }, chargedMicros: { $gt: 0 } } },
    ] },
    { collection: 'billing_internal_storage_expenses', indexes: [
        { key: { subject: 1, month: 1 }, unique: true },
    ] },
    { collection: 'users', indexes: [
        { key: { 'localBilling.offer.provider': 1, 'localBilling.offer.merchantAccount': 1,
            'localBilling.offer.environment': 1, storageRecoveryCheckedAt: 1, _id: 1 },
            name: 'postpaid_storage_recovery', partialFilterExpression: { 'localBilling.terms.postpaid': true } },
        { key: { 'localBilling.offer.provider': 1, 'localBilling.offer.merchantAccount': 1,
            'localBilling.offer.environment': 1, 'storageRecovery.lastAttemptAt': 1, _id: 1 },
            name: 'postpaid_storage_cleanup', partialFilterExpression: { 'storageRecovery.protectedHash': { $exists: true } } },
        { key: { ...customerScope, storagePeakPeriodEnd: 1, _id: 1 }, name: 'postpaid_storage_window',
            partialFilterExpression: { 'localBilling.terms.postpaid': true } },
        { key: { 'billingEntitlement.source': 1, billingRecoveryCheckedAt: 1 } },
        postpaidDue, lifetimeUsageSetupDue, founderSetupDue,
    ] },
    // Money, unresolved debt, and pending usage require explicit settlement
    // proof and its retention deadline. No TTL belongs on these collections.
];

const initialized = new WeakMap<Db, Promise<void>>();

async function awaitInitialization(db: Db, pending: Promise<void>): Promise<void> {
    try { await pending; }
    catch (error) {
        if (initialized.get(db) === pending) initialized.delete(db);
        throw error;
    }
}

/** Explicit initialization rechecks the manifest and refreshes runtime proof. */
export async function initializeBillingIndexes(db: Db): Promise<void> {
    const pending = (async () => {
        for (const group of BILLING_INDEX_GROUPS) await db.collection(group.collection).createIndexes(group.indexes);
    })();
    initialized.set(db, pending);
    await awaitInitialization(db, pending);
}

/** Required financial constraints are installed before managed mutations. */
export async function ensureBillingIndexes(db: Db): Promise<void> {
    const pending = initialized.get(db);
    if (!pending) return initializeBillingIndexes(db);
    await awaitInitialization(db, pending);
}
