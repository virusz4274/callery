import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MongoBulkWriteError, type AnyBulkWriteOperation, type Db } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';
import { assertWalletAmount, walletBalance } from '@/lib/billing/retail-wallet';
import { nonnegativeAtoms } from '@/lib/billing/usage-tariff';
import type { UsagePricingTier } from '@/lib/billing/catalog';
import type { LocalUsage } from '@/lib/billing/local-usage';
import type { ExecutionPolicySnapshot } from '@/lib/transcription/execution-policy';
import { providerPurchaseReceiptId } from '@/lib/billing/purchases';
import type { WalletRefundReceipt } from '@/lib/billing/wallet-refund';
// Accepted records retain historical metered tariff and expense snapshots.
import type { ProcessingBudgetSnapshot } from '@/lib/stripe/legacy-processing-budget';
import type { UsageAmountAccumulator, UsageTariffSnapshot } from '@/lib/stripe/usage-tariff';

/** All monetary values are integer USD microdollars (1 USD = 1,000,000 micros). */
interface FundingLotRecord {
    id: string;
    reference: string;
    source: string;
    amountMicros: number;
    creditedMicros: number;
    spentMicros?: number;
    revokedMicros?: number;
    refundHeldMicros?: number;
    reversalReceipts?: string[];
    archivedOperatorRefundedMicros?: number;
    protectedOperatingCostMicros?: number;
    processorFeeMicros?: number;
    processorFeeRecognizedMicros?: number;
    createdAt: Date;
}
export type FundingLot = FundingLotRecord & (
    { kind: 'prepaid'; costMicros?: number; reservedCostMicros?: number }
    | { kind: 'base' | 'lifetime'; costMicros: number; reservedCostMicros: number }
);
interface ReservationUsageFields {
    id: string; parentId?: string; kind: string; retailMicros: number; heldRetailMicros?: number;
    consumedSeconds?: number; includedSeconds?: number; meterQuantity?: number; periodId?: string;
    expiresAt: Date; createdAt: Date; state: 'reserved' | 'settled' | 'released';
    actualCostMicros?: number; chargedMicros?: number; outcome?: 'completed' | 'unknown';
    accountingRevision?: number; usageTier?: UsagePricingTier; tariff?: UsageTariffSnapshot;
}
interface LegacyExpenseFields {
    costPolicyVersion?: string; costPolicyFingerprint?: string;
    processorFeeBudgetMicros?: number; processorFeeCostMicros?: number;
    costBasis?: 'committed_cap' | 'provider_verified' | 'verified'; costEvidenceId?: string;
    costAllocations?: Record<string, number>; usageCostBudgetMicros?: number;
    fundingBasis?: 'earned_revenue'; unfundedCostMicros?: number; minimumMarginBps?: number;
    paymentFeeSchedule?: PaymentFeeSchedule; processingChildren?: Record<string, number>;
    processingBudget?: ProcessingBudgetSnapshot;
}
/** Existing retail records may have zero-valued compatibility fields. */
export type RetailUsageReservation = ReservationUsageFields & {
    accountingMode: 'retail_only'; executionPolicy?: ExecutionPolicySnapshot;
    maximumCostMicros?: 0; actualCostMicros?: 0; allocations?: Record<string, never>;
} & { [K in keyof LegacyExpenseFields]?: never };
/** Accepted historical expense evidence; only legacy recovery may manipulate it. */
export interface LegacyExpenseReservation extends ReservationUsageFields, LegacyExpenseFields {
    accountingMode?: undefined; executionPolicy?: never;
    maximumCostMicros: number; allocations: Record<string, number>;
}
export type CostReservation = RetailUsageReservation | LegacyExpenseReservation;

export interface StoragePricingSegment { tier: UsagePricingTier; meterPriceId?: string; chargeablePeakBytes: number; meterValue: number; chargedMicros: number; overheadCostMicros?: number; billingFeeCostMicros?: number; tariff: UsageTariffSnapshot }
export interface PaymentFeeSchedule { costPolicyVersion: string; costPolicyFingerprint: string; expiresAt: string; paymentFeeBasisPoints: number; paymentFixedMicros: number; minimumTopupMicros: number }
export interface UsagePeriod { id: string; start: Date; end: Date; consumedSeconds: number; includedConsumedSeconds?: number; storagePeakBytes: number; chargeablePeakBytes: number; storageCostMicros: number; storageBilledMilliGiB: number; storageChargedMicros: number; transcriptionChargedMicros?: number; storageRoundingMicros?: number; transcriptionRoundingMicros?: number; tariffVersion?: string; storageMeterPriceId?: string; transcriptionMeterPriceId?: string; storageSegments?: Record<string, StoragePricingSegment>; usageAmounts?: Record<string, UsageAmountAccumulator>; archiveHydrated?: boolean }
export interface LedgerOutbox { id: string; subject: string; customerId: string; subscriptionId: string; type: 'storage' | 'transcription'; value: number; timestamp: number; periodId: string; periodStart: Date; periodEnd: Date; revision: number; tariffVersion: string; meterPriceId?: string; usageTier?: UsagePricingTier; eventName?: string; unitAmountMicros?: number; tariff?: UsageTariffSnapshot }
export interface UsageSettlement { id: string; consumedSeconds: number; includedSeconds?: number; meterBlocks: number; chargedMicros: number; acceptedAt: Date; periodId: string; committedCostMicros?: number; usageTier?: UsagePricingTier; meterQuantity?: number; exactChargeAtoms?: string; tariff?: UsageTariffSnapshot; paymentFeeSchedule?: PaymentFeeSchedule; localContractId?: string }
export interface UsageFundingCohort { revenueMicros: number; costMicros: number; reservedCostMicros: number }
export interface BillingAccount {
    version: 2; revision: number; prepaidFundedMicros: number; prepaidSpentMicros: number; prepaidReservedMicros: number;
    recognizedRevenueMicros: number; recognizedCostMicros: number; reservedCostMicros: number;
    fundingLots: Record<string, FundingLot>; reservations: Record<string, CostReservation>; periods: Record<string, UsagePeriod>;
    currentPeriodId?: string; usageAnchorDay?: number; outbox: Record<string, LedgerOutbox>; receipts: Record<string, UsageSettlement>;
    planCreditReservations?: Record<string, { id: string; amountMicros: number; allocations: Record<string, number>; state: 'reserved' | 'applied' | 'released'; redeemedMicros?: number; redeemedAllocations?: Record<string, number>; redemptionReceipts?: Record<string, number> }>;
    entitlementOperatingReservations?: Record<string, { id: string; kind: 'base' | 'lifetime'; targetMicros: number; additionalMicros: number; allocations: Record<string, number>; createdAt: Date }>;
    costReview?: { reason: string; evidenceId: string; at: Date };
    retiredWalletReviews?: Record<string, import('@/lib/billing/financial-review').RetiredWalletReview>;
    retiredLifetimeReview?: import('@/lib/billing/financial-review').RetiredLifetimeReview;
    walletRefund?: import('@/lib/billing/wallet-refund').WalletRefundOperation;
    walletRefundReceipts?: Record<string, WalletRefundReceipt>;
    invoiceReconciliations?: Record<string, { invoiceId: string; lineId: string; deltaMicros: number; grantDebitsMinor: number; at: Date; exactAtoms?: string; attributedMicros?: number }>;
    usageFunding?: Record<UsagePricingTier, UsageFundingCohort>;
    localUsage?: LocalUsage;
}
export type LedgerUser = User & { billingAccount?: BillingAccount; billingOperation?: unknown };
export const ledgerKey = (id: string) => createHash('sha256').update(id).digest('hex');
export const money = assertWalletAmount;

export function getBillingAccount(user: Pick<LedgerUser, 'billingAccount'>): BillingAccount {
    return user.billingAccount ? structuredClone(user.billingAccount) : { version: 2, revision: 0,
        prepaidFundedMicros: 0, prepaidSpentMicros: 0, prepaidReservedMicros: 0, recognizedRevenueMicros: 0, recognizedCostMicros: 0, reservedCostMicros: 0,
        fundingLots: {}, reservations: {}, periods: {}, outbox: {}, receipts: {} };
}
export function getPrepaidState(user: Pick<LedgerUser, 'billingAccount'>) {
    return walletBalance(getBillingAccount(user));
}

interface WalletArchiveBase {
    _id: string;
    authSubject: string;
    key: string;
    at: Date;
    revision: number;
}
export type ArchivedWalletFunding = WalletArchiveBase & { kind: 'funding'; data: FundingLot };
export type ArchivedWalletRefund = WalletArchiveBase & { kind: 'refund'; data: WalletRefundReceipt };
export const BILLING_WALLET_ARCHIVE = 'billing_wallet_archive';
const archivedFundingId = (key: string) => `funding:${key}`;
const archivedRefundId = (subject: string, key: string) => `refund:${ledgerKey(subject)}:${key}`;

export async function readArchivedWalletFunding(db: Db, key: string, authSubject?: string) {
    return db.collection<ArchivedWalletFunding>(BILLING_WALLET_ARCHIVE).findOne({
        _id: archivedFundingId(key), kind: 'funding', ...(authSubject === undefined ? {} : { authSubject }),
    });
}

export async function readArchivedWalletRefund(db: Db, authSubject: string, key: string) {
    return (await db.collection<ArchivedWalletRefund>(BILLING_WALLET_ARCHIVE).findOne({
        _id: archivedRefundId(authSubject, key), kind: 'refund', authSubject,
    }))?.data;
}

/** Archive committed rows before the account CAS removes them. Hot copies always win. */
export async function compactSettledWalletHistory(account: BillingAccount, user: Pick<LedgerUser, 'authSubject' | 'billingAccount' | 'localBilling'
    | 'stripeCustomerId' | 'stripeSubscriptionId' | 'stripeMetering'>, db: Db) {
    const saved = user.billingAccount, contract = user.localBilling;
    if (!saved || !contract || user.stripeCustomerId || user.stripeSubscriptionId || user.stripeMetering) return;
    const authSubject = user.authSubject, cutoff = Date.now() - 60 * 60_000;
    const operations: AnyBulkWriteOperation<ArchivedWalletFunding | ArchivedWalletRefund>[] = [];
    const batchSize = 64;
    const archive = (entry: Omit<ArchivedWalletFunding, 'revision' | 'authSubject'> | Omit<ArchivedWalletRefund, 'revision' | 'authSubject'>) => {
        const { _id, kind, key, at, data } = entry;
        const revision = saved.revision;
        // A slower worker may have read an older hot snapshot. It must never
        // overwrite a later snapshot of the same deposit's reversal evidence.
        const preferSnapshot = { $lt: [{ $ifNull: ['$revision', -1] }, revision] };
        operations.push({ updateOne: { filter: { _id, authSubject, kind },
            update: [{ $set: { authSubject: { $literal: authSubject }, kind: { $literal: kind }, key: { $literal: key },
                at: { $cond: [preferSnapshot, { $literal: at }, '$at'] },
                data: { $cond: [preferSnapshot, { $literal: data }, '$data'] },
                revision: { $cond: [preferSnapshot, revision, '$revision'] } } }], upsert: true } });
    };

    for (const [key, receipt] of Object.entries(saved.walletRefundReceipts ?? {})) {
        if (operations.length >= batchSize) break;
        if (key !== ledgerKey(receipt.id) || receipt.finishedAt.getTime() >= cutoff
            || !isDeepStrictEqual(account.walletRefundReceipts?.[key], receipt)) continue;
        if (receipt.state === 'refunded') {
            const lot = account.fundingLots[ledgerKey(providerPurchaseReceiptId(receipt.payment, 'wallet_topup'))];
            if (!receipt.refund || !lot?.reversalReceipts?.includes(receipt.refund.id)) continue;
            const reported = money((lot.archivedOperatorRefundedMicros ?? 0) + receipt.principalMicros);
            if (reported > (lot.revokedMicros ?? 0)) throw new Error('Wallet refund history exceeds the original revoked principal.');
            lot.archivedOperatorRefundedMicros = reported;
        }
        archive({ _id: archivedRefundId(authSubject, key), kind: 'refund', key, at: receipt.finishedAt, data: receipt });
        delete account.walletRefundReceipts![key];
    }

    if (!saved.reservedCostMicros && !Object.keys(saved.outbox).length && !saved.walletRefund) {
        const receipts = new Set(Object.values(account.walletRefundReceipts ?? {}).map(receipt => providerPurchaseReceiptId(receipt.payment, 'wallet_topup')));
        for (const [key, lot] of Object.entries(saved.fundingLots)) {
            if (operations.length >= batchSize) break;
            const spent = lot.spentMicros ?? 0, revoked = lot.revokedMicros ?? 0;
            if (lot.kind !== 'prepaid' || lot.source !== contract.customer.provider || lot.createdAt.getTime() >= cutoff
                || lot.creditedMicros || lot.refundHeldMicros || lot.costMicros || lot.reservedCostMicros || lot.processorFeeMicros
                || lot.processorFeeRecognizedMicros || lot.protectedOperatingCostMicros || receipts.has(lot.id)
                || ![lot.amountMicros, spent, revoked].every(Number.isSafeInteger) || lot.amountMicros <= 0 || spent < 0 || revoked < 0
                || lot.amountMicros !== spent + revoked
                || providerPurchaseReceiptId({ ...contract.customer, kind: 'payment', id: lot.reference }, 'wallet_topup') !== lot.id
                || key !== ledgerKey(lot.id) || !isDeepStrictEqual(account.fundingLots[key], lot)) continue;
            archive({ _id: archivedFundingId(key), kind: 'funding', key, at: lot.createdAt, data: lot });
            delete account.fundingLots[key];
        }
    }
    if (operations.length) {
        const rows = db.collection<ArchivedWalletFunding | ArchivedWalletRefund>(BILLING_WALLET_ARCHIVE);
        try { await rows.bulkWrite(operations); }
        catch (error) {
            // Concurrent first writes can race on the archive key. Reapply
            // the whole batch; an ownership conflict still fails the CAS path.
            if (!(error instanceof MongoBulkWriteError) || error.code !== 11000) throw error;
            await rows.bulkWrite(operations);
        }
    }
}

/** One document CAS is compatible with standalone MongoDB; the callback must have no external side effects. */
export async function mutateBillingAccount<T>(subject: string, change: (account: BillingAccount, user: LedgerUser, db: Db) => T | Promise<T>, database?: Db): Promise<T> {
    const db = database || await getMongoDb();
    for (let attempt = 0; attempt < 24; attempt++) {
        const active = await db.collection<LedgerUser>(Collections.USERS).findOne({ authSubject: subject });
        const collection = active ? Collections.USERS : 'billing_deleted_accounts';
        const user = active || await db.collection<LedgerUser>(collection).findOne({ authSubject: subject });
        if (!user) throw new Error('Billing account unavailable.');
        const originalTranscriptionUsed = user.transcriptionUsed;
        const account = getBillingAccount(user);
        const originalPeriodId = account.currentPeriodId;
        const originalPeriodConsumed = originalPeriodId ? account.periods[originalPeriodId]?.consumedSeconds : undefined;
        const uploadFields = ['uploadReservations', 'uploadReceipts', 'storageUsed', 'storagePeakUsed', 'storagePeakPeriodEnd', 'totalRecordings', 'totalDuration'] as const;
        const previousUploadFields = uploadFields.map(field => structuredClone(user[field]));
        // Admission and lifecycle updates share this document, but lifecycle
        // writes do not necessarily increment the ledger revision. Recheck every
        // authority used by admission so a new hold, revocation or tariff wins.
        const authority = user as unknown as Record<string, unknown>;
        const admissionFence = Object.fromEntries(['storageUsed', 'billingOperation', 'stripeCustomerId', 'stripeCustomerGeneration',
            'stripeSubscriptionId', 'stripeSubscriptionStatus', 'stripeMetering', 'stripeCurrentPeriodStart', 'stripeCurrentPeriodEnd',
            'billingCatalogVersion', 'billingUsageCatalogVersion', 'billingUsageTariffs', 'billingEntitlement', 'billingGrantTransfer',
            'billingUsagePriceRollout', 'billingSchedule', 'billingPaidBasePeriod', 'billingReview', 'stripePaymentIssues', 'disabled', 'softDelete', 'billingSettings',
            'storageAllocation', 'transcriptionAllocation', 'transcriptionUsed', 'localBilling', 'billingMigration', 'billingMigrationActiveCutover',
            'billingProviderSelection', 'teamInvitationPending', 'billingRecovery',
            ...(user.localBilling || account.localUsage ? uploadFields : [])].map(field => [field, authority[field] === undefined ? { $exists: false } : structuredClone(authority[field])]));
        await compactSettledWalletHistory(account, user, db);
        await compactAccount(account, subject, db);
        const result = await change(account, user, db);
        const uploadUpdates = Object.fromEntries(uploadFields.flatMap((field, index) => isDeepStrictEqual(user[field], previousUploadFields[index]) ? [] : [[field, user[field]]]));
        const revision = account.revision;
        account.revision++;
        const updated = await db.collection<LedgerUser>(collection).updateOne({ _id: user._id,
            ...(user.billingAccount ? { 'billingAccount.revision': revision } : { billingAccount: { $exists: false } }),
            ...admissionFence,
        }, { $set: { billingAccount: account, updatedAt: new Date(), ...uploadUpdates,
            ...(user.localBilling && !isDeepStrictEqual(user.localBilling, admissionFence.localBilling) ? { localBilling: user.localBilling } : {}),
            ...(user.transcriptionUsed !== originalTranscriptionUsed ? { transcriptionUsed: user.transcriptionUsed }
                : !user.localBilling && account.currentPeriodId && account.periods[account.currentPeriodId]
                    && (account.currentPeriodId !== originalPeriodId || account.periods[account.currentPeriodId].consumedSeconds !== originalPeriodConsumed)
                    ? { transcriptionUsed: account.periods[account.currentPeriodId].consumedSeconds } : {}),
        } });
        if (updated.matchedCount) return result;
    }
    throw new Error('Billing account is busy. Retry this operation.');
}

/** Archive before removing hot-document receipts; permanent archive keys preserve replay safety. */
async function compactAccount(account: BillingAccount, subject: string, db: Db) {
    const cutoff = Date.now() - 40 * 86400_000, costCutoff = Date.now() - 3600_000;
    const local = account.localUsage;
    if (Object.keys(account.receipts).length + Object.keys(account.reservations).length + Object.keys(local?.audio || {}).length
        + Object.keys(local?.cancelledAudioAdmissions || {}).length >= 1000
        || Object.keys(local?.periods || {}).length >= 64) {
        type Archive = { _id: string; [key: string]: unknown };
        const quota: AnyBulkWriteOperation<Archive>[] = [], financial: AnyBulkWriteOperation<Archive>[] = [];
        for (const [key, receipt] of Object.entries(account.receipts)) {
            if (quota.length >= 250) break;
            if (receipt.acceptedAt.getTime() >= costCutoff || account.outbox[key]) continue;
            quota.push({ updateOne: { filter: { _id: key }, update: {
                $setOnInsert: { ...Object.fromEntries(Object.entries(receipt).filter(([field]) => field !== 'committedCostMicros')), authSubject: subject, archivedAt: new Date() },
                ...(receipt.committedCostMicros === undefined ? {} : { $max: { committedCostMicros: receipt.committedCostMicros } }),
            }, upsert: true } });
            delete account.receipts[key];
        }
        for (const [key, reservation] of Object.entries(account.reservations)) {
            if (financial.length >= 250) break;
            if (reservation.state === 'reserved' || reservation.createdAt.getTime() >= costCutoff) continue;
            const data = { authSubject: subject, kind: 'reservation', data: reservation, archivedAt: new Date() };
            financial.push({ updateOne: { filter: { _id: ledgerKey(`${subject}:reservation:${reservation.id}`) },
                update: reservation.accountingRevision || reservation.costBasis && reservation.costBasis !== 'committed_cap' ? { $set: data } : { $setOnInsert: data }, upsert: true } });
            delete account.reservations[key];
        }
        for (const [key, period] of Object.entries(account.periods)) {
            if (financial.length >= 250) break;
            if (period.end.getTime() >= cutoff || key === account.currentPeriodId || Object.values(account.outbox).some(row => row.periodId === key)) continue;
            if (period.archiveHydrated || Object.values(period.usageAmounts || {}).some(bucket => nonnegativeAtoms(bucket.settledExactAtoms) !== nonnegativeAtoms(bucket.invoicedExactAtoms) || bucket.roundingReservedMicros > 0)
                || Object.values(account.reservations).some(row => row.state === 'reserved' && row.periodId === key)) continue;
            financial.push({ updateOne: { filter: { _id: ledgerKey(`${subject}:period:${key}`) },
                update: { $setOnInsert: { authSubject: subject, kind: 'period', data: period, archivedAt: new Date() } }, upsert: true } });
            delete account.periods[key];
        }
        if (local) {
            for (const [key, reservation] of Object.entries(local.audio)) {
                if (financial.length >= 250) break;
                if (reservation.state === 'reserved' || reservation.acceptedAt.getTime() >= costCutoff) continue;
                financial.push({ updateOne: { filter: { _id: ledgerKey(`${subject}:local-audio:${reservation.id}`) },
                    update: { $setOnInsert: { authSubject: subject, kind: 'local-audio', data: reservation, archivedAt: new Date() } }, upsert: true } });
                delete local.audio[key];
            }
            for (const [key, cancelledAt] of Object.entries(local.cancelledAudioAdmissions || {})) {
                if (financial.length >= 250) break;
                if (cancelledAt.getTime() >= costCutoff) continue;
                financial.push({ updateOne: { filter: { _id: ledgerKey(`${subject}:local-audio-cancelled:${key}`) },
                    update: { $setOnInsert: { authSubject: subject, kind: 'local-audio-cancelled', data: { key, cancelledAt }, archivedAt: new Date() } }, upsert: true } });
                delete local.cancelledAudioAdmissions![key];
            }
            for (const [key, period] of Object.entries(local.periods)) {
                if (financial.length >= 250) break;
                if (period.end.getTime() >= cutoff || (key === local.storageHoldPeriodId && Object.keys(local.uploads).length)
                    || Object.values(local.audio).some(row => row.state === 'reserved' && row.periodId === key)
                    || Object.values(local.uploads).some(row => row.acceptedPeriodId === key)) continue;
                financial.push({ updateOne: { filter: { _id: ledgerKey(`${subject}:local-period:${key}`) },
                    update: { $setOnInsert: { authSubject: subject, kind: 'local-period', data: period, archivedAt: new Date() } }, upsert: true } });
                delete local.periods[key];
            }
        }
        // Each collection is idempotent before the user CAS. Partial archive success can be retried safely.
        if (quota.length) await db.collection<Archive>('billing_usage_receipts').bulkWrite(quota);
        if (financial.length) await db.collection<Archive>('billing_financial_archive').bulkWrite(financial);
    }
    if (JSON.stringify(account).length > 8 * 1024 * 1024) throw new Error('Financial history requires archival before more spending can be accepted.');
}
