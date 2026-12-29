import { usageEnabled } from '@/lib/billing/usage-preferences';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { getMongoDb } from '@/lib/mongodb';
import { transcriptionPricing } from '@/lib/config';
import type { TranscriptionResult } from '@/services/transcription/types';
import { MANAGED_USAGE_POLICY_VERSION, assertManagedTranscriptionLimits, weightedBlocks, usagePricingTier, type UsagePricingTier } from '@/lib/billing/catalog';
import { currentLocalUsagePeriod, reserveLocalAudio } from '@/lib/billing/local-usage';
import { resolveFundingSource } from '@/lib/billing/funding-source';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { getTranscriptionAllowanceReserved, getTranscriptionAllowanceUsed, grantTranscriptionPeriod } from '@/lib/transcription/quota-policy';
import { buildPreflightExecutionLimits } from '@/lib/transcription/ai-work-plan';
import { getExecutionPolicy, prepareExecutionPolicy, closeExecutionPolicy, type ExecutionPolicySnapshot } from '@/lib/transcription/execution-policy';
import { AI_PROMPT_VERSION } from '@/services/ai/prompts';
import { CURRENT_AI_PLANNER_VERSION } from '@/lib/transcription/processing-policy';
import { assertProcessingAvailable } from '@/lib/processing-availability';
import { archivedCancelledAudioId, archivedIncludedAudioId, ledgerKey, money, mutateBillingAccount } from './account-ledger';
import { openLocalBillingPeriod } from './local-usage-ledger';
import { releaseLocalTranscription, settleCanonicalLocalTranscription } from './local-audio-settlement';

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

/** Included time and any overage for this batch member were already admitted together. */
export function heldTranscriptionSeconds(user: User, recordingId: string, attemptId: string) {
    const id = transcriptionReceiptId(user.authSubject, recordingId, attemptId), key = ledgerKey(id);
    const ledger = user.billingAccount;
    if (user.localBilling) {
        const hold = ledger?.localUsage?.audio[key];
        return hold?.id === id && hold.state === 'reserved' && hold.periodId === currentLocalUsagePeriod(ledger, user.localBilling)?.id
            ? hold.consumedSeconds : 0;
    }
    const hold = ledger?.includedAudio?.[key];
    const period = grantTranscriptionPeriod(user);
    return hold?.id === id && !hold.releasedAt && (!period || hold.acceptedAt >= period.start && hold.acceptedAt < period.end)
        ? hold.consumedSeconds : 0;
}

/** The dispatcher has fenced this attempt before it could reach the transcription provider. */
export async function cancelUnsubmittedAudio(subject: string, recordingId: string, attemptId: string, db: Db) {
    const id = transcriptionReceiptId(subject, recordingId, attemptId);
    await mutateBillingAccount(subject, account => {
        const key = ledgerKey(id);
        releaseLocalTranscription(account, id);
        const included = account.includedAudio?.[key];
        if (included) included.releasedAt ??= new Date();
        (account.cancelledAudioAdmissions ??= {})[key] ??= new Date();
    }, db);
}
/** Capture before provider submission. An enrichment retry keeps this original receipt, rate and attempt. */
export async function createTranscriptionReceipt(user: User, recordingId: string, attemptId: string, provider: string, model: string | undefined, duration: number, fileSize: number, db?: Db,
): Promise<TranscriptionReceipt> {
    const definition = assertManagedTranscriptionLimits(provider, model, duration, fileSize);
    const acceptedAt = new Date(), id = transcriptionReceiptId(user.authSubject, recordingId, attemptId);
    const roundedDuration = weightedBlocks(duration, 1) * 15;
    const database = db || await getMongoDb();
    const attempts = database.collection<ProviderAttempt>('billing_provider_attempts');
    const previous = await attempts.findOne({ _id: ledgerKey(id) });
    if (previous) {
        if (previous.authSubject !== user.authSubject || previous.recordingId !== recordingId || previous.provider !== provider
            || previous.receipt.model !== definition.model || previous.receipt.fileSize !== fileSize
            || previous.receipt.consumedSeconds !== weightedBlocks(duration, previous.receipt.multiplier) * 15) {
            throw new Error('Accepted transcription identity changed.');
        }
        return previous.receipt;
    }
    const configuredSeconds = () => weightedBlocks(duration, transcriptionPricing(true)[provider]) * 15;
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
    const matchesAudio = (frozen: ExecutionPolicySnapshot) => frozen.provider === provider && frozen.model === definition.model
        && frozen.audioDurationSeconds === roundedDuration && frozen.fileSize === fileSize;
    const reservation = local
        ? await mutateBillingAccount(user.authSubject, async (account, latest, db) => {
            const key = ledgerKey(id);
            let previous = account.localUsage?.audio[key];
            if (previous) {
                if (previous.state !== 'reserved' || !matchesAudio(previous.executionPolicy)) {
                    throw new Error('The interrupted acceptance requires its original receipt.');
                }
            } else {
                if (account.cancelledAudioAdmissions?.[key] || account.receipts[key] || await db.collection<{ _id: string }>('billing_usage_receipts').findOne({ _id: key })
                    || await db.collection<{ _id: string }>('billing_financial_archive').findOne({ _id: { $in: [ledgerKey(`${latest.authSubject}:local-audio:${id}`), archivedCancelledAudioId(latest.authSubject, key)] } })) {
                    throw new Error('The original transcription attempt has already settled or been released.');
                }
                if (!latest.localBilling || latest.localBilling.contractId !== user.localBilling?.contractId) throw new Error('Billing changed before provider submission. Retry with the current plan.');
                const period = openLocalBillingPeriod(account, latest, acceptedAt);
                previous = reserveLocalAudio(account, period, { id, consumedSeconds: configuredSeconds(), acceptedAt,
                    executionPolicy, allowOverage: usageEnabled(latest, 'transcription'), monthlyLimitMinor: latest.billingSettings.usage.monthlyLimitMinor });
            }
            const period = account.localUsage?.periods[previous.periodId];
            if (!period) throw new Error('The accepted local usage period is unavailable.');
            return {
                consumedSeconds: previous.consumedSeconds, allowanceSeconds: period.allowance.transcriptionSeconds,
                includedSeconds: previous.includedSeconds, executionPolicy: previous.executionPolicy,
                retailMicros: previous.heldMicros, tariffVersion: period.transcription.tariff.catalogVersion,
                usageTier: period.transcription.tariff.usageTier,
                localUsage: { authSubject: latest.authSubject, contractId: period.contractId, periodId: period.id },
            };
        }, database)
        : await mutateBillingAccount(user.authSubject, async (account, latest, db) => {
            const key = ledgerKey(id);
            let included = account.includedAudio?.[key];
            if (included) {
                if (included.releasedAt || !matchesAudio(included.executionPolicy)) {
                    throw new Error('The interrupted acceptance requires its original receipt.');
                }
            } else {
                if (account.cancelledAudioAdmissions?.[key] || account.receipts[key] || await db.collection<{ _id: string }>('billing_usage_receipts').findOne({ _id: key })
                    || await db.collection<{ _id: string }>('billing_financial_archive').findOne({ _id: { $in: [archivedIncludedAudioId(latest.authSubject, id), archivedCancelledAudioId(latest.authSubject, key)] } })) {
                    throw new Error('The original transcription attempt has already settled or been released.');
                }
                if (latest.localBilling || latest.disabled || latest.softDelete?.isDeleted || latest.teamInvitationPending
                    || latest.billingRecovery?.purgingAt || hasBlockingBillingReview(latest.billingReview) || resolveFundingSource(latest, true) !== fundingSource
                    || latest.billingEntitlement?.source === 'admin' && latest.billingEntitlement.grantedAt > acceptedAt
                    || fundingSource === 'trial' && (!latest.trialEndsAt || latest.trialEndsAt <= acceptedAt)) {
                    throw new Error('The entitlement changed before processing. Retry with the current plan.');
                }
                const seconds = configuredSeconds();
                const period = grantTranscriptionPeriod(latest, acceptedAt);
                if (period) {
                    if (latest.grantTranscriptionStart && latest.grantTranscriptionStart > period.start) {
                        throw new Error('The transcription allowance renewed. Retry in the current period.');
                    }
                    latest.transcriptionUsed = getTranscriptionAllowanceUsed(latest, acceptedAt);
                    latest.grantTranscriptionStart = period.start;
                }
                const pending = getTranscriptionAllowanceReserved({ ...latest, billingAccount: account }, acceptedAt);
                if (fundingSource !== 'internal' && latest.transcriptionUsed + pending + seconds > latest.transcriptionAllocation) {
                    throw new Error('Included transcription quota is exhausted.');
                }
                included = (account.includedAudio ??= {})[key] = {
                    id, consumedSeconds: seconds, allowanceSeconds: latest.transcriptionAllocation, executionPolicy, acceptedAt,
                };
            }
            return {
                consumedSeconds: included.consumedSeconds, allowanceSeconds: included.allowanceSeconds, includedSeconds: included.consumedSeconds,
                executionPolicy: included.executionPolicy, retailMicros: 0,
                tariffVersion: MANAGED_USAGE_POLICY_VERSION, usageTier: usagePricingTier(user),
            };
        }, database);
    // A hold records the weighted seconds and rounded audio duration before publishing the receipt.
    const multiplier = reservation.consumedSeconds / roundedDuration;
    weightedBlocks(duration, multiplier);
    const frozen = await prepareExecutionPolicy(user.authSubject, reservation.executionPolicy, database);
    const receipt: TranscriptionReceipt = { ...reservation, version: 2, id, authSubject: user.authSubject, sourceAttemptId: attemptId,
        provider, model: definition.model, multiplier, acceptedAt: new Date(frozen.acceptedAt), reservationId: id,
        currency: 'usd', fileSize, executionPolicy: frozen };
    await attempts.updateOne({ _id: ledgerKey(id) }, {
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

export interface ErasedUsageDelivery extends TranscriptionUsageDelivery {
    _id: string;
    subject: string;
    readyAt: Date;
    nextCheckAt: Date;
    settledAt?: Date;
}

export const erasedUsageDeliveries = (db: Db) => db.collection<ErasedUsageDelivery>('billing_local_erased_audio');

/** Reuse the first durable delivery proof for a deleted recording. */
export async function retainErasedUsageDelivery(db: Db, subject: string, receipt: TranscriptionUsageDelivery & { readyAt: Date }) {
    if (receipt.authSubject !== subject || receipt.reservationId !== receipt.id) throw new Error('Transcription billing owner mismatch.');
    const { authSubject, id, reservationId, localUsage, consumedSeconds, includedSeconds, acceptedAt, readyAt } = receipt;
    const _id = ledgerKey(id), rows = erasedUsageDeliveries(db);
    const proof = { subject, authSubject, id, reservationId, consumedSeconds, includedSeconds, acceptedAt };
    await rows.updateOne({ _id }, { $setOnInsert: { ...proof, readyAt, ...(localUsage ? { localUsage } : {}), nextCheckAt: new Date() } }, { upsert: true });
    const retained = await rows.findOne({ _id, ...proof, localUsage: localUsage ?? { $exists: false } });
    if (!retained) throw new Error('The saved transcription delivery does not match this receipt.');
    return retained;
}

/** Signed callbacks can settle accepted work after the owner erased the recording or account. No transcript is fetched or retained. */
export async function settleRemovedRecording(subject: string, recordingId: string, provider: string, attemptId: string, success: boolean, db?: Db): Promise<boolean> {
    const observedAt = new Date();
    const database = db || await getMongoDb();
    const attempt = await database.collection<ProviderAttempt>('billing_provider_attempts').findOne({ authSubject: subject, recordingId, provider, 'receipt.sourceAttemptId': attemptId });
    if (!attempt) return false;
    if (success) {
        const delivery = await retainErasedUsageDelivery(database, subject, { ...attempt.receipt, readyAt: attempt.receipt.readyAt ?? observedAt });
        if (!delivery.settledAt) {
            await settleCanonicalTranscription(subject, delivery, database);
            await erasedUsageDeliveries(database).updateOne({ _id: delivery._id, settledAt: { $exists: false } }, { $set: { settledAt: new Date() } });
        }
        await closeExecutionPolicy(subject, attempt.receipt.id, database);
    } else if (!await erasedUsageDeliveries(database).findOne({ _id: ledgerKey(attempt.receipt.id), subject })) {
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
        // A late callback still produces a receipt, without charging a later grant month or a paid allowance.
        const period = grantTranscriptionPeriod(user);
        if (!user.localBilling && (!period || receipt.acceptedAt >= period.start && receipt.acceptedAt < period.end)) {
            user.transcriptionUsed = money(user.transcriptionUsed + receipt.consumedSeconds);
        }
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
            releaseLocalTranscription(account, receipt.id);
        } else {
            const reservation = account.includedAudio?.[ledgerKey(receipt.id)];
            if (reservation) reservation.releasedAt ??= new Date();
        }
    }, db);
    await closeExecutionPolicy(subject, receipt.id, db);
}
