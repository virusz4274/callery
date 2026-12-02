import type { Db } from 'mongodb';
import type { InitializationIndexGroup } from '@/lib/db/index-definitions';

const walletRefundDue = {
    key: { 'billingAccount.walletRefund.payment.provider': 1, 'billingAccount.walletRefund.payment.environment': 1,
        'billingAccount.walletRefund.payment.merchantAccount': 1, 'billingAccount.walletRefund.nextCheckAt': 1 },
    partialFilterExpression: { 'billingAccount.walletRefund.payment.id': { $type: 'string' } },
} as const;
const immediateUpgradeDue = {
    key: { 'billingImmediateUpgrade.terms.subscription.provider': 1, 'billingImmediateUpgrade.terms.subscription.environment': 1,
        'billingImmediateUpgrade.terms.subscription.merchantAccount': 1, 'billingImmediateUpgrade.nextCheckAt': 1, _id: 1 },
    partialFilterExpression: { 'billingImmediateUpgrade.nextCheckAt': { $type: 'date' } },
} as const;
const appliedUpgradePayment = {
    key: { 'billingImmediateUpgrade.payment.provider': 1, 'billingImmediateUpgrade.payment.environment': 1,
        'billingImmediateUpgrade.payment.merchantAccount': 1, 'billingImmediateUpgrade.payment.id': 1 },
    partialFilterExpression: { 'billingImmediateUpgrade.payment.id': { $type: 'string' } },
} as const;
const meteredUsagePending = {
    key: { 'billingAccount.meteredUsagePendingAt': 1, _id: 1 }, name: 'metered_usage_pending',
    partialFilterExpression: { 'billingAccount.meteredUsagePendingAt': { $type: 'date' } },
} as const;
const lifetimeCustomerScope = { 'localBilling.customer.provider': 1, 'localBilling.customer.merchantAccount': 1, 'localBilling.customer.environment': 1 } as const;
const lifetimeMeteringIndexes = [
    { key: { 'localBilling.lifetimeUsage.subscription.provider': 1, 'localBilling.lifetimeUsage.subscription.merchantAccount': 1,
        'localBilling.lifetimeUsage.subscription.environment': 1, 'localBilling.lifetimeUsage.subscription.id': 1 }, name: 'lifetime_usage_subscription',
        partialFilterExpression: { 'localBilling.lifetimeUsage.subscription.id': { $type: 'string' } } },
    { key: { ...lifetimeCustomerScope, 'localBilling.lifetimeUsageCheckout.nextCheckAt': 1, _id: 1 }, name: 'lifetime_usage_setup_due',
        partialFilterExpression: { 'localBilling.lifetimeUsageCheckout.nextCheckAt': { $type: 'date' } } },
    { key: { ...lifetimeCustomerScope, 'localBilling.lifetimeUsage.nextCheckAt': 1, _id: 1 }, name: 'lifetime_usage_provider_due',
        partialFilterExpression: { 'localBilling.lifetimeUsage.nextCheckAt': { $type: 'date' } } },
] as const;
const postpaidDue = {
    key: { 'billingAccount.postpaidUsage.customer.provider': 1, 'billingAccount.postpaidUsage.customer.merchantAccount': 1,
        'billingAccount.postpaidUsage.customer.environment': 1, 'billingAccount.postpaidUsage.nextCheckAt': 1, _id: 1 },
    name: 'postpaid_settlement_due', partialFilterExpression: { 'billingAccount.postpaidUsage.nextCheckAt': { $type: 'date' } },
} as const;

/** One manifest is shared by runtime constraints and read-only db:init inspection. */
export const BILLING_INDEX_GROUPS: InitializationIndexGroup[] = [
    { collection: 'billing_customer_alerts', indexes: [
        { key: { state: 1, observedAt: 1, _id: 1 }, partialFilterExpression: { state: 'pending' } },
        { key: { authSubject: 1 } },
    ] },
    { collection: 'billing_deleted_accounts', indexes: [
        { key: { authSubject: 1 }, unique: true },
        walletRefundDue, immediateUpgradeDue, appliedUpgradePayment, meteredUsagePending, postpaidDue, ...lifetimeMeteringIndexes,
        { key: { 'localAutomaticTopup.enrollment.operationId': 1 },
            partialFilterExpression: { 'localAutomaticTopup.enrollment.operationId': { $type: 'string' } } },
        { key: { 'localAutomaticTopup.charge.operationId': 1 },
            partialFilterExpression: { 'localAutomaticTopup.charge.operationId': { $type: 'string' } } },
        { key: { 'localAutomaticTopup.closedAccountCharge.operationId': 1 },
            partialFilterExpression: { 'localAutomaticTopup.closedAccountCharge.operationId': { $type: 'string' } } },
    ] },
    { collection: 'billing_settlements', indexes: [
        { key: { state: 1, nextCheckAt: 1, updatedAt: 1 } }, { key: { state: 1, settledAt: 1 } },
    ] },
    { collection: 'billing_local_erased_audio', indexes: [{ key: { settledAt: 1, nextCheckAt: 1, _id: 1 } }] },
    { collection: 'billing_immediate_upgrade_history', indexes: [
        { key: { subject: 1 } }, { key: { 'upgrade.payment.provider': 1, 'upgrade.payment.environment': 1,
            'upgrade.payment.merchantAccount': 1, 'upgrade.payment.id': 1 } },
    ] },
    { collection: 'billing_local_tariff_campaigns', indexes: [{ key: { discoveredAt: 1, requestedAt: 1 } }] },
    { collection: 'billing_local_tariff_notices', indexes: [{ key: { state: 1, nextCheckAt: 1 } }, { key: { subject: 1, contractId: 1 } }] },
    { collection: 'billing_provider_attempts', indexes: [
        { key: { authSubject: 1, recordingId: 1, provider: 1, 'receipt.sourceAttemptId': 1 } },
    ] },
    { collection: 'billing_financial_archive', indexes: [
        { key: { authSubject: 1, kind: 1 } },
        { key: { authSubject: 1, kind: 1, 'data.start': -1, _id: -1 }, partialFilterExpression: { kind: 'local-period' } },
        { key: { authSubject: 1, kind: 1, 'data.acceptedAt': -1, _id: -1 }, partialFilterExpression: { kind: 'local-audio', 'data.state': 'released' } },
    ] },
    { collection: 'billing_wallet_archive', indexes: [
        { key: { authSubject: 1, kind: 1, at: -1, key: -1 } },
    ] },
    { collection: 'billing_usage_receipts', indexes: [
        { key: { authSubject: 1, acceptedAt: 1 } },
        { key: { authSubject: 1, acceptedAt: -1, _id: -1 }, partialFilterExpression: { localContractId: { $type: 'string' }, chargedMicros: { $gt: 0 } } },
    ] },
    { collection: 'billing_metered_usage_events', indexes: [
        { key: { 'event.customer.provider': 1, 'event.customer.merchantAccount': 1, 'event.customer.environment': 1,
            nextAttemptAt: 1, _id: 1 }, name: 'metered_usage_due', partialFilterExpression: { state: { $in: ['pending', 'delivering'] } } },
        { key: { 'event.subject': 1, state: 1 }, name: 'metered_usage_owner_state' },
        { key: { 'event.subject': 1, 'event.contractId': 1, 'event.timestamp': 1 }, name: 'metered_usage_contract_window' },
    ] },
    { collection: 'billing_internal_storage_expenses', indexes: [
        { key: { subject: 1, month: 1 }, unique: true }, { key: { subject: 1, costBasis: 1, estimateStale: 1 } },
    ] },
    { collection: 'users', indexes: [
        { key: { 'localBilling.customer.provider': 1, 'localBilling.customer.environment': 1,
            'localBilling.customer.merchantAccount': 1, storagePeakPeriodEnd: 1, _id: 1 },
          name: 'metered_storage_window', partialFilterExpression: { 'localBilling.terms.usageMeters': { $exists: true } } },
        { key: { ...lifetimeCustomerScope, storagePeakPeriodEnd: 1, _id: 1 }, name: 'postpaid_storage_window',
            partialFilterExpression: { 'localBilling.terms.postpaid': true } },
        { key: { billingAlertsCheckedAt: 1, _id: 1 }, partialFilterExpression: {
            localBilling: { $exists: true },
        } },
        { key: { 'billingEntitlement.source': 1, billingRecoveryCheckedAt: 1 } },
        walletRefundDue, immediateUpgradeDue, appliedUpgradePayment, meteredUsagePending, postpaidDue, ...lifetimeMeteringIndexes,
        { key: { 'localBilling.customer.provider': 1, 'localBilling.customer.merchantAccount': 1,
            'localBilling.customer.environment': 1, 'localAutomaticTopup.checkedAt': 1 },
            partialFilterExpression: { 'localBilling.customer.provider': { $type: 'string' } } },
        { key: { 'localAutomaticTopup.enrollment.operationId': 1 },
            partialFilterExpression: { 'localAutomaticTopup.enrollment.operationId': { $type: 'string' } } },
        { key: { 'localAutomaticTopup.charge.operationId': 1 },
            partialFilterExpression: { 'localAutomaticTopup.charge.operationId': { $type: 'string' } } },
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
