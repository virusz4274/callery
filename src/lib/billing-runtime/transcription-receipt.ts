import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { getMongoDb } from '@/lib/mongodb';
import type { TranscriptionResult } from '@/services/transcription/types';
import { MANAGED_USAGE_POLICY_VERSION, assertManagedTranscriptionLimits, weightedBlocks, usagePricingTier, type UsagePricingTier } from '@/lib/billing/catalog';
import { localUsageWindow, releaseLocalAudio, reserveLocalAudio } from '@/lib/billing/local-usage';
import { PrepaidFundingRequiredError } from '@/lib/billing/local-usage-errors';
import { resolveFundingSource } from '@/lib/billing/funding-source';
import { buildPreflightExecutionLimits } from '@/lib/transcription/ai-work-plan';
import { getExecutionPolicy, prepareExecutionPolicy, closeExecutionPolicy, type ExecutionPolicySnapshot } from '@/lib/transcription/execution-policy';
import { AI_PROMPT_VERSION } from '@/services/ai/prompts';
import { CURRENT_AI_PLANNER_VERSION } from '@/lib/transcription/processing-policy';
import { assertProcessingAvailable } from '@/lib/processing-availability';
import { logger } from '@/lib/logger';
import { archivedCancelledAudioId, archivedIncludedAudioId, ledgerKey, money, mutateBillingAccount } from './account-ledger';
import { openLocalBillingPeriod } from './local-usage-ledger';
import { clearAcceptedAutomaticTopupDemand, rememberAutomaticTopupDemand } from './automatic-topup-demand';
import { settleCanonicalLocalTranscription } from './local-audio-settlement';

export interface TranscriptionReceipt {
    version: 2;
    id: string;
    authSubject: string;
    sourceAttemptId: string;
    provider: string;
    model: string;
    multiplier: number;
    consumedSeconds: number;
    allowanceSeconds: number;
    includedSeconds: number;
    acceptedAt: Date;
    reservationId: string;
    readyAt?: Date;
    queuedAt?: Date;
    tariffVersion: string;
    currency: 'usd';
    fileSize: number;
    usageTier: UsagePricingTier;
    retailMicros: number;
    executionPolicy: ExecutionPolicySnapshot;
    localUsage?: { authSubject: string; contractId: string; periodId: string };
}
interface ProviderAttempt { _id: string; authSubject: string; recordingId: string; provider: string; receipt: TranscriptionReceipt; externalIds?: string[]; createdAt: Date; providerUsage?: TranscriptionResult['usage']; providerUsageCapturedAt?: Date; costVerificationStatus?: string }
function transcriptionReceiptId(subject: string, recordingId: string, attemptId: string) {
    return `transcription-v2:${subject}:${recordingId}:${attemptId}`;
}

/** The dispatcher has fenced this attempt before it could reach the transcription provider. */
export async function cancelUnsubmittedAudio(subject: string, recordingId: string, attemptId: string, db: Db) {
    const id = transcriptionReceiptId(subject, recordingId, attemptId);
    await mutateBillingAccount(subject, account => {
        const key = ledgerKey(id);
        releaseLocalAudio(account, id);
        const included = account.includedAudio?.[key];
        if (included) included.releasedAt ??= new Date();
        (account.cancelledAudioAdmissions ??= {})[key] ??= new Date();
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
    const local = Boolean(user.billingAccount?.localUsage?.audio[ledgerKey(id)]
        || user.localBilling && !user.billingAccount?.includedAudio?.[ledgerKey(id)]);
    const fundingSource = local ? 'customer' : resolveFundingSource(user, true);
    if (!fundingSource || fundingSource === 'selfhost' || fundingSource === 'customer' && !local) {
        throw new Error('Verified paid access or an operator-funded entitlement is required before processing.');
    }
    await assertProcessingAvailable(database);
    const recoveredPolicy = await getExecutionPolicy(user.authSubject, id, database);
    const workflow = recoveredPolicy || buildPreflightExecutionLimits({ fundingSource, provider, model: definition.model, durationSeconds: roundedDuration, fileSize });
    const executionPolicy = recoveredPolicy || { version: 1 as const, id, parentReceiptId: id, fundingSource, provider, model: definition.model,
        aiModels: workflow.aiModels, transcriptEnvelope: workflow.transcriptEnvelope, promptVersion: AI_PROMPT_VERSION, maximumAttempts: 2 as const,
        acceptedAt: acceptedAt.toISOString(), audioDurationSeconds: roundedDuration, fileSize, recordingId, plannerVersion: CURRENT_AI_PLANNER_VERSION };
    const receipt: TranscriptionReceipt = { version: 2, id, authSubject: user.authSubject, sourceAttemptId: attemptId,
        provider, model: definition.model, multiplier: definition.multiplier, consumedSeconds: seconds,
        allowanceSeconds: user.transcriptionAllocation, includedSeconds: seconds, acceptedAt, reservationId: id,
        tariffVersion: MANAGED_USAGE_POLICY_VERSION, currency: 'usd', fileSize, usageTier: usagePricingTier(user),
        retailMicros: 0, executionPolicy };
    if (!local) {
        const reservation = await mutateBillingAccount(user.authSubject, async (account, latest, db) => {
            const key = ledgerKey(id), previous = account.includedAudio?.[key];
            if (previous) {
                const frozen = previous.executionPolicy;
                if (previous.releasedAt || previous.consumedSeconds !== seconds || frozen.provider !== provider
                    || frozen.model !== definition.model || frozen.fileSize !== fileSize) {
                    throw new Error('The interrupted acceptance requires its original receipt.');
                }
                return previous;
            }
            if (account.cancelledAudioAdmissions?.[key] || account.receipts[key] || await db.collection<{ _id: string }>('billing_usage_receipts').findOne({ _id: key })
                || await db.collection<{ _id: string }>('billing_financial_archive').findOne({ _id: { $in: [archivedIncludedAudioId(latest.authSubject, id), archivedCancelledAudioId(latest.authSubject, key)] } })) {
                throw new Error('The original transcription attempt has already settled or been released.');
            }
            if (latest.localBilling || latest.disabled || latest.softDelete?.isDeleted || latest.teamInvitationPending
                || latest.billingRecovery?.purgingAt || resolveFundingSource(latest, true) !== fundingSource
                || fundingSource === 'trial' && (!latest.trialEndsAt || latest.trialEndsAt <= acceptedAt)) {
                throw new Error('The entitlement changed before processing. Retry with the current plan.');
            }
            const pending = Object.values(account.includedAudio ?? {}).reduce((total, row) => total + (row.releasedAt ? 0 : row.consumedSeconds), 0);
            if (fundingSource !== 'internal' && latest.transcriptionUsed + pending + seconds > latest.transcriptionAllocation) {
                throw new Error('Included transcription quota is exhausted.');
            }
            return (account.includedAudio ??= {})[key] = {
                id, consumedSeconds: seconds, allowanceSeconds: latest.transcriptionAllocation, executionPolicy, acceptedAt,
            };
        }, database);
        receipt.allowanceSeconds = reservation.allowanceSeconds;
        receipt.executionPolicy = reservation.executionPolicy;
        receipt.acceptedAt = reservation.acceptedAt;
    } else await mutateBillingAccount(user.authSubject, async (account, latest, db) => {
        let reservation = account.localUsage?.audio[ledgerKey(id)];
        if (reservation) {
            const frozen = reservation.executionPolicy;
            if (reservation.state !== 'reserved' || reservation.consumedSeconds !== seconds || frozen.provider !== provider
                || frozen.model !== definition.model || frozen.audioDurationSeconds !== roundedDuration || frozen.fileSize !== fileSize) {
                throw new Error('The interrupted acceptance requires its original receipt.');
            }
        } else {
            if (account.cancelledAudioAdmissions?.[ledgerKey(id)] || account.receipts[ledgerKey(id)] || await db.collection<{ _id: string }>('billing_usage_receipts').findOne({ _id: ledgerKey(id) })
                || await db.collection<{ _id: string }>('billing_financial_archive').findOne({ _id: { $in: [ledgerKey(`${latest.authSubject}:local-audio:${id}`), archivedCancelledAudioId(latest.authSubject, ledgerKey(id))] } })) {
                throw new Error('The original transcription attempt has already settled or been released.');
            }
            if (!latest.localBilling || latest.localBilling.contractId !== user.localBilling?.contractId) throw new Error('Billing changed before provider submission. Retry with the current plan.');
            const period = openLocalBillingPeriod(account, latest, acceptedAt);
            reservation = reserveLocalAudio(account, period, { id, consumedSeconds: seconds, acceptedAt,
                executionPolicy: receipt.executionPolicy, allowOverage: latest.billingSettings.allowOverage });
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
        if (contract && !contract.terms.usageMeters && !contract.terms.postpaid && period && !dispatch?.fundingResumption && error instanceof PrepaidFundingRequiredError) {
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
    receipt.executionPolicy = await prepareExecutionPolicy(user.authSubject, receipt.executionPolicy, database);
    receipt.acceptedAt = new Date(receipt.executionPolicy.acceptedAt);
    await database.collection<ProviderAttempt>('billing_provider_attempts').updateOne({ _id: ledgerKey(id) }, {
        $setOnInsert: { authSubject: user.authSubject, recordingId, provider, receipt, createdAt: new Date() },
    }, { upsert: true });
    return receipt;
}
export async function rememberProviderReference(receipt: TranscriptionReceipt, externalId: string, db?: Db) {
    await (db || await getMongoDb()).collection<ProviderAttempt>('billing_provider_attempts').updateOne({ _id: ledgerKey(receipt.id) }, { $addToSet: { externalIds: externalId } });
}
/** Preserve raw provider token/model evidence without claiming an estimated duration cap is an actual invoice. */
export async function rememberProviderUsage(receipt: TranscriptionReceipt, usage: TranscriptionResult['usage'], db?: Db) {
    if (!usage) return;
    await (db || await getMongoDb()).collection<ProviderAttempt>('billing_provider_attempts').updateOne({ _id: ledgerKey(receipt.id) }, {
        $set: { providerUsage: usage, providerUsageCapturedAt: new Date(), costVerificationStatus: 'operational_usage' },
    });
}
/** Signed callbacks can settle accepted work after the owner erased the recording or account. No transcript is fetched or retained. */
export async function settleRemovedRecording(subject: string, recordingId: string, provider: string, attemptId: string, success: boolean, db?: Db): Promise<boolean> {
    const database = db || await getMongoDb();
    const attempt = await database.collection<ProviderAttempt>('billing_provider_attempts').findOne({ authSubject: subject, recordingId, provider, 'receipt.sourceAttemptId': attemptId });
    if (!attempt) return false;
    if (success) {
        await settleCanonicalTranscription(subject, attempt.receipt, database);
        await closeExecutionPolicy(subject, attempt.receipt.id, database);
    } else {
        await settleFailedTranscription(subject, attempt.receipt, database, 'failed');
    }
    return true;
}

export type TranscriptionUsageDelivery = Pick<TranscriptionReceipt,
    'authSubject' | 'id' | 'reservationId' | 'consumedSeconds' | 'includedSeconds' | 'acceptedAt' | 'readyAt' | 'localUsage'>;

export async function settleCanonicalTranscription(subject: string, receipt: TranscriptionUsageDelivery, db?: Db) {
    if (receipt.authSubject !== subject || receipt.reservationId !== receipt.id) throw new Error('Transcription billing owner mismatch.');
    if (receipt.localUsage) return settleCanonicalLocalTranscription(subject, { ...receipt, localUsage: receipt.localUsage }, db);
    return mutateBillingAccount(subject, async (account, user, database) => {
        const key = ledgerKey(receipt.id), previous = account.receipts[key];
        if (previous) return previous;
        if (await database.collection<{ _id: string }>('billing_usage_receipts').findOne({ _id: key })) return;
        const reserved = account.includedAudio?.[key];
        if (!reserved || reserved.releasedAt || reserved.consumedSeconds !== receipt.consumedSeconds
            || reserved.acceptedAt.getTime() !== receipt.acceptedAt.getTime()) {
            throw new Error('The included transcription reservation is unavailable.');
        }
        delete account.includedAudio![key];
        // Trial work accepted before purchase does not consume the new paid allowance.
        if (!user.localBilling) user.transcriptionUsed = money(user.transcriptionUsed + receipt.consumedSeconds);
        return account.receipts[key] = { id: receipt.id, consumedSeconds: receipt.consumedSeconds,
            includedSeconds: receipt.consumedSeconds, chargedMicros: 0, acceptedAt: receipt.acceptedAt, periodId: `included:${subject}` };
    }, db);
}

export async function settleFailedTranscription(subject: string, receipt: TranscriptionReceipt, db?: Db, outcome: 'failed' | 'unknown' = 'unknown') {
    if (outcome === 'failed') await releaseTranscriptionReservation(subject, receipt, db);
}

export async function releaseTranscriptionReservation(subject: string, receipt: TranscriptionReceipt, db?: Db) {
    if (receipt.authSubject !== subject || receipt.reservationId !== receipt.id) throw new Error('Transcription billing owner mismatch.');
    await mutateBillingAccount(subject, account => {
        if (receipt.localUsage) {
            releaseLocalAudio(account, receipt.id);
        } else {
            const reservation = account.includedAudio?.[ledgerKey(receipt.id)];
            if (reservation) reservation.releasedAt ??= new Date();
        }
    }, db);
    await closeExecutionPolicy(subject, receipt.id, db);
}

export const managedCatalogVersion = MANAGED_USAGE_POLICY_VERSION;
