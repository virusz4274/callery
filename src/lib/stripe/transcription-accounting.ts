import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import type { FundingSource } from '@/lib/billing/funding-source';
import { effectiveBillingEntitlementSource, resolveFundingSource } from '@/lib/billing/funding-source';
import type { TranscriptionReceipt } from '@/lib/billing-runtime/transcription-receipt';
import { ledgerKey, mutateBillingAccount } from '@/lib/billing-runtime/account-ledger';
import { getHistoricalManagedCostPolicy } from './cost-schedule';
import { settleOperatorCost, releaseOperatorCost } from './legacy-operator-costs';
import { assertPublishedUsageMapping } from './catalog-publication';
import { assertUsageTariff, minimumBillableQuantity, quoteUsageQuantity, type UsageTariffSnapshot } from './usage-tariff';
import { ensurePeriod, mutateUsageBillingAccount, reserveRetailUsage, settleTranscription, settleIncludedTranscription } from './ledger';
import { settlePrepaidReservation, releasePrepaidReservation } from './ledger';
import { closeProcessingBudget } from './legacy-processing-budget';
import { closeExecutionPolicy } from './execution-policy';

export { ensurePaidBaseForNewWork } from './ledger';

/** Preserve accepted metered and pre-local account data through its original ledger. */
export async function reserveLegacyTranscriptionReceipt(user: User, receipt: TranscriptionReceipt, fundingSource: FundingSource, roundedDuration: number, database: Db) {
    const { id, provider, consumedSeconds: seconds, acceptedAt, fileSize, billing } = receipt;
    const source = effectiveBillingEntitlementSource(user);
    const expiresAt = new Date(acceptedAt.getTime() + 35 * 86400_000);
    let tariff: UsageTariffSnapshot | undefined;
    if (billing) {
        if (!receipt.priceIds) throw new Error('Verified immutable usage mapping is required before provider work.');
        const purchasedCatalog = await assertPublishedUsageMapping(user, database, receipt.priceIds);
        tariff = user.billingUsageTariffs?.transcription || purchasedCatalog.usageTariffs?.transcription;
        if (!tariff) throw new Error('Publish and synchronize the account usage tariff before provider work.');
        assertUsageTariff(tariff);
        if (tariff.kind !== 'transcription' || tariff.usageTier !== receipt.usageTier || tariff.priceId !== receipt.priceIds.transcription) throw new Error('The accepted usage tariff does not match the account.');
        receipt.tariff = tariff; receipt.tariffVersion = tariff.catalogVersion; receipt.planCatalogVersion = purchasedCatalog._id;
    }
    await mutateUsageBillingAccount(user.authSubject, (account, latest) => {
        if (latest.localBilling) throw new Error('Billing changed before provider submission. Retry with the current plan.');
        const existing = account.reservations[ledgerKey(id)];
        if (existing) {
            const frozen = existing.executionPolicy;
            if (existing.accountingMode !== 'retail_only' || !frozen || frozen.provider !== provider || frozen.model !== receipt.model
                || frozen.audioDurationSeconds !== roundedDuration || frozen.fileSize !== fileSize || frozen.fundingSource !== fundingSource) throw new Error('The interrupted acceptance requires its original receipt.');
            receipt.executionPolicy = frozen; receipt.acceptedAt = new Date(frozen.acceptedAt); receipt.retailMicros = existing.retailMicros;
            receipt.includedSeconds = existing.includedSeconds; receipt.meterQuantity = existing.meterQuantity;
            if (existing.tariff) { receipt.tariff = existing.tariff; receipt.tariffVersion = existing.tariff.catalogVersion;
                receipt.priceIds = { ...receipt.priceIds!, transcription: existing.tariff.priceId }; }
            if (receipt.billing) receipt.billing.acceptedAt = receipt.acceptedAt;
            return;
        }
        if (resolveFundingSource(latest, true) !== fundingSource) throw new Error('The entitlement changed before provider submission. Retry with the current plan.');
        const period = billing ? ensurePeriod(account, latest, acceptedAt) : undefined;
        if (billing && (latest.stripeCustomerId !== billing.customerId || latest.stripeSubscriptionId !== billing.subscriptionId
            || latest.billingUsageTariffs?.transcription.id !== tariff!.id)) throw new Error('Billing changed before provider submission. Retry with the current plan.');
        receipt.allowanceSeconds = latest.transcriptionAllocation;
        if (period) period.includedConsumedSeconds ??= Math.min(period.consumedSeconds, latest.transcriptionAllocation);
        const pending = Object.values(account.reservations).filter(row => row.state === 'reserved' && row.kind === 'transcription'
            && (billing ? row.periodId === period!.id : !row.periodId)).reduce((sum, row) => sum + (row.includedSeconds ?? row.consumedSeconds ?? 0), 0);
        const available = Math.max(0, receipt.allowanceSeconds - (period?.includedConsumedSeconds ?? latest.transcriptionUsed ?? 0) - pending);
        receipt.includedSeconds = fundingSource === 'internal' ? seconds : Math.min(seconds, available);
        const overage = seconds - receipt.includedSeconds;
        if (fundingSource !== 'internal' && source !== 'lifetime' && overage > 0 && (!billing || !latest.billingSettings.allowOverage)) throw new Error('Included transcription quota is exhausted. Enable prepaid overage to continue.');
        receipt.meterQuantity = tariff ? minimumBillableQuantity(tariff, Math.ceil(overage / 15)) : 0;
        receipt.retailMicros = tariff ? quoteUsageQuantity(tariff, receipt.meterQuantity).ceilingMicros : 0;
        reserveRetailUsage(account, latest, { id, tariff, kind: 'transcription', acceptedAt: receipt.acceptedAt, consumedSeconds: seconds, periodId: period?.id,
            retailMicros: receipt.retailMicros, includedSeconds: receipt.includedSeconds, meterQuantity: receipt.meterQuantity, usageTier: receipt.usageTier, executionPolicy: receipt.executionPolicy, expiresAt });
    }, database);
}

export async function settleLegacyTranscription(subject: string, receipt: TranscriptionReceipt, db?: Db) {
    if (!receipt.executionPolicy && receipt.operatorFundingKind !== 'internal' && (!receipt.costPolicyVersion || (await getHistoricalManagedCostPolicy(receipt.costPolicyVersion, db)).fingerprint !== receipt.costPolicyFingerprint)) throw new Error('The accepted historical cost schedule needs review before settlement.');
    if (receipt.operatorReservationId) return settleOperatorCost(subject, receipt.operatorReservationId, { actualCostMicros: historicalCost(receipt), outcome: 'completed', costBasis: receipt.unpriced ? 'unpriced' : 'committed_cap' }, db);
    if (receipt.executionPolicy && !receipt.billing) return mutateBillingAccount(subject, (account, user) => settleIncludedTranscription(account, user, { id: receipt.id, reservationId: receipt.reservationId!, consumedSeconds: receipt.consumedSeconds, acceptedAt: receipt.acceptedAt }), db);
    if (!receipt.billing) throw new Error('The managed transcription has no durable usage reservation.');
    if (!receipt.tariff || receipt.currency !== 'usd') throw new Error('The accepted tariff requires historical reconciliation before delivery.');
    assertUsageTariff(receipt.tariff);
    if (receipt.billing.authSubject !== subject) throw new Error('Transcription billing owner mismatch.');
    return mutateBillingAccount(subject, async (account, user, database) => {
        const archived = await database.collection<{ _id: string }>('billing_usage_receipts').findOne({ _id: ledgerKey(receipt.id) });
        if (archived) return;
        return settleTranscription(account, user, { id: receipt.id, consumedSeconds: receipt.consumedSeconds,
            acceptedAt: receipt.acceptedAt, allowanceSeconds: receipt.allowanceSeconds,
            customerId: receipt.billing!.customerId, subscriptionId: receipt.billing!.subscriptionId,
            reservationId: receipt.reservationId, actualCostMicros: receipt.executionPolicy ? undefined : historicalCost(receipt),
            meterPriceId: receipt.priceIds?.transcription, tariffVersion: receipt.tariffVersion, usageTier: receipt.usageTier, tariff: receipt.tariff });
    }, db);
}
function historicalCost(receipt: TranscriptionReceipt) {
    if (receipt.maximumCostMicros === undefined) throw new Error('The accepted historical expense reservation requires review.');
    return receipt.maximumCostMicros;
}

export async function settleFailedLegacyTranscription(subject: string, receipt: TranscriptionReceipt, db?: Db, outcome: 'failed' | 'unknown' = 'unknown') {
    if (receipt.executionPolicy) {
        // A lost response can still become successful audio. Its retail and
        // allowance claims remain until an authoritative outcome is known.
        if (outcome === 'failed') {
            if (receipt.reservationId) await releasePrepaidReservation(subject, receipt.reservationId, db);
            await closeExecutionPolicy(subject, receipt.id, db);
        }
        return;
    }
    if (!receipt.executionPolicy && receipt.operatorFundingKind !== 'internal' && (!receipt.costPolicyVersion || (await getHistoricalManagedCostPolicy(receipt.costPolicyVersion, db)).fingerprint !== receipt.costPolicyFingerprint)) throw new Error('The accepted historical cost schedule needs review before settlement.');
    if (receipt.operatorReservationId) await settleOperatorCost(subject, receipt.operatorReservationId, { actualCostMicros: historicalCost(receipt), outcome: 'unknown' }, db);
    else if (receipt.reservationId) await settlePrepaidReservation(subject, receipt.reservationId, { actualCostMicros: historicalCost(receipt), chargedMicros: 0, outcome: 'unknown' }, db);
    else throw new Error('Failed managed provider work has no retained cost reservation.');
    if (receipt.processingBudget) await closeProcessingBudget(subject, receipt.id, db);
}
export async function releaseLegacyTranscription(subject: string, receipt: TranscriptionReceipt, db?: Db) {
    if (receipt.operatorReservationId) await releaseOperatorCost(subject, receipt.operatorReservationId, db);
    if (receipt.reservationId) await releasePrepaidReservation(subject, receipt.reservationId, db);
    if (receipt.executionPolicy) await closeExecutionPolicy(subject, receipt.id, db);
    else if (receipt.processingBudget) await closeProcessingBudget(subject, receipt.id, db);
}
