import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { getMongoDb } from '@/lib/mongodb';
import type { TranscriptionResult } from '@/services/transcription/types';
import { MANAGED_USAGE_POLICY_VERSION, assertManagedTranscriptionLimits, weightedBlocks, usagePricingTier, type UsagePricingTier } from '@/lib/billing/catalog';
import { localUsageWindow, releaseLocalAudio, reserveLocalAudio } from '@/lib/billing/local-usage';
import { PrepaidFundingRequiredError } from '@/lib/billing/local-usage-errors';
import { resolveFundingSource } from '@/lib/billing/funding-source';
import { hasVerifiedMetering } from '@/lib/billing/legacy-metering-status';
import { billingEnabled } from '@/lib/config';
import { buildPreflightExecutionLimits } from '@/lib/transcription/ai-work-plan';
import { getExecutionPolicy, prepareExecutionPolicy, closeExecutionPolicy, type ExecutionPolicySnapshot } from '@/lib/transcription/execution-policy';
import { AI_PROMPT_VERSION } from '@/services/ai/prompts';
import { CURRENT_AI_PLANNER_VERSION } from '@/lib/transcription/processing-policy';
import { assertProcessingAvailable } from '@/lib/processing-availability';
import { logger } from '@/lib/logger';
import type { UsageTariffSnapshot } from '@/lib/stripe/usage-tariff';
import type { ProcessingBudgetSnapshot } from '@/lib/stripe/legacy-processing-budget';
import { ledgerKey, mutateBillingAccount, type PaymentFeeSchedule } from './account-ledger';
import { openLocalBillingPeriod } from './local-usage-ledger';
import { clearAcceptedAutomaticTopupDemand, rememberAutomaticTopupDemand } from './automatic-topup-demand';
import { settleCanonicalLocalTranscription } from './local-audio-settlement';
import { drainHistoricalMeterOutbox } from './historical-usage';

export interface TranscriptionBillingContext {
    authSubject: string;
    customerId: string;
    subscriptionId: string;
    source: 'subscription' | 'lifetime';
    acceptedAt: Date;
}

/** Read an immutable historical meter owner without contacting the payment provider. */
export function captureTranscriptionBilling(user: User, acceptedAt = new Date()): TranscriptionBillingContext | undefined {
    if (user.localBilling) return;
    const source = user.billingEntitlement?.source;
    if (!user.stripeCustomerId || !user.stripeSubscriptionId || !hasVerifiedMetering(user) || (source !== 'subscription' && source !== 'lifetime')) return;
    return { authSubject: user.authSubject, customerId: user.stripeCustomerId, subscriptionId: user.stripeSubscriptionId, source, acceptedAt };
}

export interface TranscriptionReceipt {
    version: 2; id: string; sourceAttemptId: string; provider: string; model: string; multiplier: number;
    consumedSeconds: number; allowanceSeconds: number; includedSeconds?: number; meterQuantity?: number; acceptedAt: Date; billing: TranscriptionBillingContext | null;
    reservationId?: string; operatorReservationId?: string; operatorFundingKind?: 'trial' | 'grant' | 'internal'; maximumCostMicros?: number; readyAt?: Date; queuedAt?: Date;
    tariffVersion: string; currency: 'usd'; priceIds?: { storage: string; transcription: string }; planCatalogVersion?: string; costPolicyVersion?: string; costPolicyFingerprint?: string; infrastructureCostMicros?: number; fileSize?: number;
    usageTier?: UsagePricingTier; retailMicros?: number;
    /** @deprecated Historical receipt evidence only; never an admission rule. */
    minimumMarginBps?: number;
    tariff?: UsageTariffSnapshot; paymentFeeSchedule?: PaymentFeeSchedule; aiBudgetMicros?: number; overheadCostMicros?: number;
    /** @deprecated Accepted historical expense evidence only. */
    processingBudget?: ProcessingBudgetSnapshot; unpriced?: boolean;
    accountingMode?: 'retail_only'; executionPolicy?: ExecutionPolicySnapshot;
    localUsage?: { authSubject: string; contractId: string; periodId: string };
}
interface ProviderAttempt { _id: string; authSubject: string; recordingId: string; provider: string; receipt: TranscriptionReceipt; externalIds?: string[]; createdAt: Date; providerUsage?: TranscriptionResult['usage']; providerUsageCapturedAt?: Date; costVerificationStatus?: string }
function transcriptionReceiptId(subject: string, recordingId: string, attemptId: string) {
    return `transcription-v2:${subject}:${recordingId}:${attemptId}`;
}

/** The dispatcher has fenced this attempt before it could reach the transcription provider. */
export async function cancelUnsubmittedLocalAudio(subject: string, recordingId: string, attemptId: string, db: Db) {
    const id = transcriptionReceiptId(subject, recordingId, attemptId);
    await mutateBillingAccount(subject, (account, user) => {
        if (!account.localUsage && !user.localBilling) return;
        const local = account.localUsage ??= { periods: {}, audio: {}, uploads: {}, storageHeldMicros: 0 };
        const key = ledgerKey(id);
        if (local.audio[key]) releaseLocalAudio(account, id);
        // Fence a worker interrupted just before its account CAS as well as a saved hold.
        else (local.cancelledAudioAdmissions ??= {})[key] ??= new Date();
    }, db);
}
/** Capture before provider submission. An enrichment retry keeps this original receipt, rate and attempt. */
export async function createTranscriptionReceipt(user: User, recordingId: string, attemptId: string, provider: string, model: string | undefined, duration: number, fileSize: number, db?: Db,
    dispatch?: { jobId: string; fundingResumption?: boolean },
): Promise<TranscriptionReceipt> {
    const definition = assertManagedTranscriptionLimits(provider, model, duration, fileSize);
    const acceptedAt = new Date(), id = transcriptionReceiptId(user.authSubject, recordingId, attemptId);
    const database = db || await getMongoDb();
    const previous = await database.collection<ProviderAttempt>('billing_provider_attempts').findOne({ _id: ledgerKey(id) });
    if (previous) {
        if (previous.authSubject !== user.authSubject || previous.recordingId !== recordingId || previous.provider !== provider
            || previous.receipt.model !== definition.model || previous.receipt.fileSize !== fileSize
            || previous.receipt.consumedSeconds !== weightedBlocks(duration, definition.multiplier) * 15) throw new Error('Accepted transcription identity changed.');
        return previous.receipt;
    }
    const seconds = weightedBlocks(duration, definition.multiplier) * 15, roundedDuration = Math.ceil(duration / 15) * 15;
    const local = Boolean(user.localBilling || user.billingAccount?.localUsage?.audio[ledgerKey(id)]);
    const fundingSource = local ? 'customer' : resolveFundingSource(user, true);
    const billing = local ? null : captureTranscriptionBilling(user, acceptedAt) ?? null;
    const receipt: TranscriptionReceipt = { version: 2, id, sourceAttemptId: attemptId, provider, model: definition.model, multiplier: definition.multiplier,
        consumedSeconds: seconds, allowanceSeconds: user.transcriptionAllocation, acceptedAt, billing,
        tariffVersion: MANAGED_USAGE_POLICY_VERSION, currency: 'usd', fileSize, usageTier: usagePricingTier(user),
        ...(!local && user.stripeMetering ? { priceIds: { storage: user.stripeMetering.storagePriceId, transcription: user.stripeMetering.transcriptionPriceId } } : {}) };
    if (!fundingSource || fundingSource === 'customer' && !billing && !local) throw new Error('Verified customer billing or an explicit operator-funded entitlement is required before provider work.');
    const historical = local ? undefined : await import('@/lib/stripe/transcription-accounting');
    if (historical) await historical.ensurePaidBaseForNewWork(user, database);
    await assertProcessingAvailable(database);
    receipt.accountingMode = 'retail_only';
    const recoveredPolicy = await getExecutionPolicy(user.authSubject, id, database);
    const workflow = recoveredPolicy || buildPreflightExecutionLimits({ fundingSource, provider, model: definition.model, durationSeconds: roundedDuration, fileSize });
    receipt.executionPolicy = recoveredPolicy || { version: 1, id, parentReceiptId: id, fundingSource, provider, model: definition.model,
        aiModels: workflow.aiModels, transcriptEnvelope: workflow.transcriptEnvelope, promptVersion: AI_PROMPT_VERSION, maximumAttempts: 2,
        acceptedAt: acceptedAt.toISOString(), audioDurationSeconds: roundedDuration, fileSize, recordingId, plannerVersion: CURRENT_AI_PLANNER_VERSION };
    receipt.reservationId = id;
    if (historical) {
        await historical.reserveLegacyTranscriptionReceipt(user, receipt, fundingSource, roundedDuration, database);
    } else await mutateBillingAccount(user.authSubject, async (account, latest, db) => {
        let reservation = account.localUsage?.audio[ledgerKey(id)];
        if (reservation) {
            const frozen = reservation.executionPolicy;
            if (reservation.state !== 'reserved' || reservation.consumedSeconds !== seconds || frozen.provider !== provider
                || frozen.model !== definition.model || frozen.audioDurationSeconds !== roundedDuration || frozen.fileSize !== fileSize) {
                throw new Error('The interrupted acceptance requires its original receipt.');
            }
        } else {
            if (account.receipts[ledgerKey(id)] || await db.collection<{ _id: string }>('billing_usage_receipts').findOne({ _id: ledgerKey(id) })
                || await db.collection<{ _id: string }>('billing_financial_archive').findOne({ _id: { $in: [ledgerKey(`${latest.authSubject}:local-audio:${id}`), ledgerKey(`${latest.authSubject}:local-audio-cancelled:${ledgerKey(id)}`)] } })) {
                throw new Error('The original transcription attempt has already settled or been released.');
            }
            if (!latest.localBilling || latest.localBilling.contractId !== user.localBilling?.contractId) throw new Error('Billing changed before provider submission. Retry with the current plan.');
            const period = openLocalBillingPeriod(account, latest, acceptedAt);
            reservation = reserveLocalAudio(account, period, { id, consumedSeconds: seconds, acceptedAt,
                executionPolicy: receipt.executionPolicy!, allowOverage: latest.billingSettings.allowOverage });
        }
        const period = account.localUsage?.periods[reservation.periodId];
        if (!period) throw new Error('The accepted local usage period is unavailable.');
        receipt.executionPolicy = reservation.executionPolicy;
        receipt.acceptedAt = reservation.acceptedAt;
        receipt.allowanceSeconds = period.allowance.transcriptionSeconds;
        receipt.includedSeconds = reservation.includedSeconds;
        receipt.retailMicros = reservation.heldMicros;
        receipt.tariffVersion = period.transcription.tariff.catalogVersion;
        receipt.usageTier = period.transcription.tariff.usageTier;
        receipt.localUsage = { authSubject: latest.authSubject, contractId: period.contractId, periodId: period.id };
    }, database).catch(async error => {
        const contract = user.localBilling;
        const period = contract && localUsageWindow(contract, acceptedAt);
        if (contract && period && !dispatch?.fundingResumption && error instanceof PrepaidFundingRequiredError) {
            const operationId = await rememberAutomaticTopupDemand(database, user.authSubject, {
                operationId: ledgerKey(id), contractId: contract.contractId, periodId: period.id, recordingId,
                duration, fileSize, weightedSeconds: seconds,
                ...(dispatch ? { dispatch: { jobId: dispatch.jobId, attemptId } } : {}),
            }, acceptedAt).catch(() => { logger.warn('Could not save the automatic top-up demand.'); });
            if (operationId) throw new PrepaidFundingRequiredError(dispatch
                ? 'Waiting for confirmed automatic top-ups before restarting transcription.'
                : 'Waiting for confirmed automatic top-ups. Retry when the wallet is funded.', operationId);
        }
        throw error;
    });
    if (receipt.localUsage) await clearAcceptedAutomaticTopupDemand(database, user.authSubject, recordingId)
        .catch(() => { logger.warn('Could not clear the funded automatic top-up demand.'); });
    receipt.executionPolicy = await prepareExecutionPolicy(user.authSubject, receipt.executionPolicy!, database);
    receipt.acceptedAt = new Date(receipt.executionPolicy.acceptedAt);
    if (receipt.billing) receipt.billing.acceptedAt = receipt.acceptedAt;
    await database.collection<ProviderAttempt>('billing_provider_attempts').updateOne({ _id: ledgerKey(id) }, {
        $setOnInsert: { authSubject: user.authSubject, recordingId, provider, receipt, createdAt: new Date() },
    }, { upsert: true });
    return receipt;
}
export async function rememberProviderReference(receipt: TranscriptionReceipt, externalId: string, db?: Db) {
    if (!receipt.billing && !receipt.operatorReservationId && !receipt.executionPolicy) return;
    await (db || await getMongoDb()).collection<ProviderAttempt>('billing_provider_attempts').updateOne({ _id: ledgerKey(receipt.id) }, { $addToSet: { externalIds: externalId } });
}
/** Preserve raw provider token/model evidence without claiming an estimated duration cap is an actual invoice. */
export async function rememberProviderUsage(receipt: TranscriptionReceipt, usage: TranscriptionResult['usage'], db?: Db) {
    if ((!receipt.billing && !receipt.operatorReservationId && !receipt.executionPolicy) || !usage) return;
    await (db || await getMongoDb()).collection<ProviderAttempt>('billing_provider_attempts').updateOne({ _id: ledgerKey(receipt.id) }, {
        $set: { providerUsage: usage, providerUsageCapturedAt: new Date(), costVerificationStatus: receipt.executionPolicy ? 'operational_usage' : 'pending_audited_provider_cost' },
    });
}
/** Signed callbacks can settle accepted work after the owner erased the recording or account. No transcript is fetched or retained. */
export async function settleRemovedRecording(subject: string, recordingId: string, provider: string, externalIds: string[], attemptId: string | undefined, success: boolean, db?: Db): Promise<boolean> {
    const database = db || await getMongoDb();
    const attempt = await database.collection<ProviderAttempt>('billing_provider_attempts').findOne({ authSubject: subject, recordingId, provider,
        ...(attemptId ? { 'receipt.sourceAttemptId': attemptId } : { externalIds: { $in: externalIds } }) });
    if (!attempt?.receipt.billing && !attempt?.receipt.operatorReservationId && !attempt?.receipt.executionPolicy) return false;
    if (success) {
        await settleCanonicalTranscription(subject, attempt.receipt, database);
        // Deleted content has no enrichment work to perform. Closing still
        // refuses any already accepted/unknown child calls before releasing.
        if (attempt.receipt.executionPolicy) await closeExecutionPolicy(subject, attempt.receipt.id, database);
        else if (attempt.receipt.processingBudget) {
            const { closeProcessingBudget } = await import('@/lib/stripe/legacy-processing-budget');
            await closeProcessingBudget(subject, attempt.receipt.id, database);
        }
        if (attempt.receipt.billing) await drainHistoricalMeterOutbox(database, subject);
    }
    else await settleFailedTranscription(subject, attempt.receipt, database, 'failed');
    return true;
}
export async function settleCanonicalTranscription(subject: string, receipt: TranscriptionReceipt, db?: Db) {
    if (!billingEnabled()) return;
    if (receipt.localUsage) return settleCanonicalLocalTranscription(subject, { ...receipt, localUsage: receipt.localUsage }, db);
    const { settleLegacyTranscription } = await import('@/lib/stripe/transcription-accounting');
    return settleLegacyTranscription(subject, receipt, db);
}

async function releaseLocalTranscription(subject: string, receipt: TranscriptionReceipt, db?: Db) {
    if (receipt.localUsage?.authSubject !== subject || receipt.reservationId && receipt.reservationId !== receipt.id) {
        throw new Error('Transcription billing owner mismatch.');
    }
    if (receipt.reservationId) await mutateBillingAccount(subject, account => releaseLocalAudio(account, receipt.id), db);
    if (receipt.executionPolicy) await closeExecutionPolicy(subject, receipt.id, db);
}

export async function settleFailedTranscription(subject: string, receipt: TranscriptionReceipt, db?: Db, outcome: 'failed' | 'unknown' = 'unknown') {
    if (receipt.localUsage && receipt.executionPolicy) {
        if (outcome === 'failed') await releaseLocalTranscription(subject, receipt, db);
        return;
    }
    const { settleFailedLegacyTranscription } = await import('@/lib/stripe/transcription-accounting');
    return settleFailedLegacyTranscription(subject, receipt, db, outcome);
}

export async function releaseTranscriptionReservation(subject: string, receipt: TranscriptionReceipt, db?: Db) {
    if (receipt.localUsage && receipt.executionPolicy) return releaseLocalTranscription(subject, receipt, db);
    const { releaseLegacyTranscription } = await import('@/lib/stripe/transcription-accounting');
    return releaseLegacyTranscription(subject, receipt, db);
}

export const managedCatalogVersion = MANAGED_USAGE_POLICY_VERSION;
