import 'server-only';
import { ObjectId, type Db, type Filter } from 'mongodb';
import { canFundAutomaticTopupDemand, demandAuthorized, type AutomaticTopupDemand, type AutomaticTopupDemandIntent } from '@/lib/billing/automatic-topup';
import { localServiceCovers } from '@/lib/billing/local-account';
import { localUsageWindow, quoteLocalAudioHold } from '@/lib/billing/local-usage';
import { PrepaidFundingRequiredError } from '@/lib/billing/local-usage-errors';
import { assertWalletAmount, walletBalance } from '@/lib/billing/retail-wallet';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import type { Recording, User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { processingAvailability } from '@/lib/processing-availability';
import { getBillingAccount } from './account-ledger';
import { openLocalBillingPeriod, quoteUnacceptedLocalUpload } from './local-usage-ledger';
import { IntegrationCollections } from '@/lib/integrations/database';
import type { IngestionJob } from '@/lib/integrations/jobs';
import type { TranscriptionBatch } from '@/lib/transcription/batch-types';
import { getTeamSettings } from '@/lib/team-settings';
import { activeIntegration } from '@/lib/integrations/tokens';
import { MAX_FILE_BYTES, simpleUploadLimit } from '@/lib/integrations/contracts';
import { directUploadLengthsVerified } from '@/lib/integrations/upload-policy';
import type { UploadSession } from '@/lib/integrations/uploads';
import { billingEnabled } from '@/lib/config';

const DEMAND_TTL_MS = 60 * 60_000;
const users = (db: Db) => db.collection<User>(Collections.USERS);

/** Snapshot all admission inputs that can change independently of the wallet revision. */
export function automaticTopupDemandFence(user: User): Filter<User> {
    return {
        _id: user._id,
        'localAutomaticTopup.revision': user.localAutomaticTopup?.revision ?? { $exists: false },
        'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false },
        localBilling: user.localBilling ?? { $exists: false },
        storageUsed: user.storageUsed,
        'billingSettings.allowOverage': user.billingSettings.allowOverage,
        disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true }, teamInvitationPending: { $ne: true },
        billingRecovery: user.billingRecovery ?? { $exists: false }, billingReview: user.billingReview ?? { $exists: false },
    };
}

type AudioDemand = Exclude<AutomaticTopupDemandIntent, { kind: 'storage_upload' }>;
type StorageDemand = Extract<AutomaticTopupDemandIntent, { kind: 'storage_upload' }>;
type DispatchJob = Pick<IngestionJob, '_id' | 'owner' | 'recordingId' | 'attemptId' | 'batchId' | 'automatic' | 'retranscribe'>;

async function ownedDispatchJob(db: Db, owner: string, demand: AudioDemand) {
    const dispatch = demand.dispatch;
    return dispatch && db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({
        _id: dispatch.jobId, owner, recordingId: demand.recordingId, kind: { $nin: ['search_index', 'enrichment'] },
        $or: [{ attemptId: dispatch.attemptId }, { 'fundingWait.resumedAt': { $exists: true }, 'fundingWait.operationId': demand.operationId }],
    });
}

async function dispatchBatchAllowsWork(db: Db, job: DispatchJob) {
    return !job.batchId || Boolean(await db.collection<TranscriptionBatch>('transcription_batches').findOne({
        _id: job.batchId, owner: job.owner, status: 'running', recordingIds: job.recordingId,
    }, { projection: { _id: 1 } }));
}

async function automaticDispatchAuthorized(db: Db, user: User, job: DispatchJob) {
    if (!job.automatic) return true;
    const team = await getTeamSettings(db);
    return team.enabled ? team.transcriptionMode === 'automatic' : user.transcriptionSettings?.autoTranscribe === true;
}

function canAwaitFunding(user: User, demand: AutomaticTopupDemandIntent, now: Date) {
    const contract = user.localBilling;
    return Boolean(contract?.contractId === demand.contractId && localServiceCovers(contract, now)
        && localUsageWindow(contract, now)?.id === demand.periodId && user.billingSettings.allowOverage
        && !user.disabled && !user.softDelete?.isDeleted && !user.teamInvitationPending && !user.billingRecovery
        && !hasBlockingBillingReview(user.billingReview) && !hasBlockingFinancialReview(user.billingAccount));
}

async function recordingStillEligible(db: Db, user: User, demand: AudioDemand, job?: DispatchJob) {
    return ObjectId.isValid(demand.recordingId) && Boolean(await db.collection<Recording>(Collections.RECORDINGS).findOne({
        _id: new ObjectId(demand.recordingId), authSubject: user.authSubject, duration: demand.duration, fileSize: demand.fileSize,
        r2Key: { $exists: true, $ne: '' }, transcriptionEnrichmentPending: { $ne: true },
        transcriptionStatus: { $nin: job && !job.retranscribe ? ['processing', 'completed'] : ['processing'] },
        ...(job?.automatic ? { bulkImportId: { $exists: false } } : {}),
    }, { projection: { _id: 1 } }));
}

/** Reprice the weighted request against current allowance and already accepted reservations. */
function quoteFunding(user: User, demand: AutomaticTopupDemandIntent, now: Date) {
    if (demand.kind === 'storage_upload') return quoteUnacceptedLocalUpload(user, demand.uploadId, demand.bytes, now);
    const account = getBillingAccount(user);
    if (Object.values(account.localUsage?.audio ?? {}).some(row =>
        row.state === 'reserved' && row.executionPolicy.recordingId === demand.recordingId)) return;
    const balance = walletBalance(account);
    let period;
    try { period = openLocalBillingPeriod(account, { ...user }, now); }
    catch (error) {
        // A retained-storage shortage has its own recovery lifecycle.
        if (error instanceof PrepaidFundingRequiredError) return;
        throw error;
    }
    const { heldMicros } = quoteLocalAudioHold(account.localUsage!, period, demand.weightedSeconds);
    const requiredAvailableMicros = assertWalletAmount(Math.max(0, heldMicros + balance.availableMicros - walletBalance(account).availableMicros));
    return { ...balance, requiredAvailableMicros };
}

async function eligibleStorageSession(db: Db, user: User, demand: StorageDemand, now: Date) {
    if (!billingEnabled() || !Number.isSafeInteger(demand.bytes) || demand.bytes <= 0 || demand.bytes > MAX_FILE_BYTES) return;
    const session = await db.collection<UploadSession>(IntegrationCollections.uploads).findOne({
        _id: demand.uploadId, owner: user.authSubject, integrationId: demand.integrationId, fingerprint: demand.fingerprint,
        'input.fileSize': demand.bytes, expiresAt: { $gt: now }, state: { $in: ['initializing', 'waiting_for_funding'] },
        mode: { $in: ['direct', 'simple', 'browser'] },
    });
    if (!session || session.mode === 'direct' && !directUploadLengthsVerified() || session.mode === 'simple' && demand.bytes > simpleUploadLimit()) return;
    if (session.mode === 'browser') {
        if (session.integrationId !== 'browser' || user.accessRevokedAt && session.createdAt <= user.accessRevokedAt) return;
        if (session.bulkImportId && !await db.collection<{ _id: string; owner: string }>('transcription_imports').findOne({ _id: session.bulkImportId, owner: user.authSubject })) return;
    } else if (!await activeIntegration(user.authSubject, session.integrationId, db)) return;
    return session;
}

async function demandStillOwnsSlot(db: Db, user: User, prior: AutomaticTopupDemand, now: Date) {
    if (prior.kind === 'storage_upload') return Boolean(await eligibleStorageSession(db, user, prior, now));
    if (!prior.dispatch) return await recordingStillEligible(db, user, prior);
    const job = await ownedDispatchJob(db, user.authSubject, prior);
    return Boolean(job && ['running', 'pending', 'waiting_for_funding'].includes(job.state));
}

export async function rememberAutomaticTopupDemand(db: Db, subject: string, input: AutomaticTopupDemandIntent, now: Date, uploadLease?: string) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const user = await users(db).findOne({ authSubject: subject });
        const state = user?.localAutomaticTopup;
        if (!user || !state?.enabled || !demandAuthorized(state, input) || !state.authorization || state.issue || state.enrollment
            || !canAwaitFunding(user, input, now)) return;
        let deadline = now.valueOf() + DEMAND_TTL_MS;
        if (input.kind === 'storage_upload') {
            const session = await eligibleStorageSession(db, user, input, now);
            if (!session || session.state !== 'initializing' || session.storageUploadId || !uploadLease || session.leaseOwner !== uploadLease) return;
            deadline = Math.min(deadline, session.expiresAt.valueOf());
        } else {
            const job = await ownedDispatchJob(db, subject, input);
            if (input.dispatch && (job?.state !== 'running' || job.fundingWait?.resumedAt || !await dispatchBatchAllowsWork(db, job)
                || !await automaticDispatchAuthorized(db, user, job))) return;
            if (!await recordingStillEligible(db, user, input, job ?? undefined)) return;
        }
        const prior = state.demand;
        if (prior && demandAuthorized(state, prior) && prior.expiresAt > now && canAwaitFunding(user, prior, now)) {
            // Preserve the original target and deadline across repeated clicks and concurrent jobs.
            if (prior.operationId === input.operationId || prior.kind !== 'storage_upload' && input.kind !== 'storage_upload'
                && !prior.dispatch && !input.dispatch && prior.recordingId === input.recordingId && prior.weightedSeconds === input.weightedSeconds) return prior.operationId;
            if (await demandStillOwnsSlot(db, user, prior, now)) return;
        }
        const quote = quoteFunding(user, input, now);
        if (!quote || quote.requiredAvailableMicros <= quote.availableMicros
            || !canFundAutomaticTopupDemand(state, quote.availableMicros, quote.requiredAvailableMicros, now)) return;
        const window = localUsageWindow(user.localBilling!, now)!;
        const demand: AutomaticTopupDemand = {
            ...input, requiredAvailableMicros: quote.requiredAvailableMicros,
            fundedThroughMicros: assertWalletAmount(quote.fundedMicros + quote.requiredAvailableMicros - quote.availableMicros),
            expiresAt: new Date(Math.min(deadline, window.end.valueOf())),
        };
        const saved = await users(db).updateOne(automaticTopupDemandFence(user), {
            $set: { 'localAutomaticTopup.demand': demand }, $inc: { 'localAutomaticTopup.revision': 1 },
        });
        if (saved.matchedCount) return demand.operationId;
    }
}

/** Clear the demand for a recording as soon as its regular admission is durably reserved. */
export async function clearAcceptedAutomaticTopupDemand(db: Db, subject: string, recordingId: string) {
    await users(db).updateOne({ authSubject: subject, 'localAutomaticTopup.demand.recordingId': recordingId }, {
        $unset: { 'localAutomaticTopup.demand': '' }, $inc: { 'localAutomaticTopup.revision': 1 },
    });
}

export async function clearStorageFundingDemand(db: Db, session: UploadSession) {
    await users(db).updateOne({ authSubject: session.owner, 'localAutomaticTopup.demand.kind': 'storage_upload',
        'localAutomaticTopup.demand.uploadId': session._id, 'localAutomaticTopup.demand.fingerprint': session.fingerprint }, {
        $unset: { 'localAutomaticTopup.demand': '' }, $inc: { 'localAutomaticTopup.revision': 1 },
    });
}

export async function checkAutomaticTopupDemand(db: Db, user: User, demand: AutomaticTopupDemand, now: Date) {
    const state = user.localAutomaticTopup;
    if (!state || !demandAuthorized(state, demand) || demand.expiresAt <= now || !canAwaitFunding(user, demand, now)) return null;
    if (demand.kind === 'storage_upload') {
        const session = await eligibleStorageSession(db, user, demand, now);
        if (!session) return null;
        if (session.state === 'initializing') return { shortage: 0 };
        if (session.storageUploadId || session.fundingWait?.operationId !== demand.operationId) return null;
    } else {
        const job = await ownedDispatchJob(db, user.authSubject, demand);
        if (!await recordingStillEligible(db, user, demand, job ?? undefined)) return null;
        if (demand.dispatch) {
            if (!job || !await automaticDispatchAuthorized(db, user, job)) return null;
            if (job.state === 'running' || job.state === 'pending' && job.fundingWait?.resumedAt) return { shortage: 0 };
            if (job.state !== 'waiting_for_funding' || job.fundingWait?.operationId !== demand.operationId) return null;
            if (!await dispatchBatchAllowsWork(db, job)) return { shortage: 0 };
        }
        if (!(await processingAvailability(db)).ready) return { shortage: 0 };
    }
    const quote = quoteFunding(user, demand, now);
    if (!quote) return null;
    const shortage = quote.requiredAvailableMicros - quote.availableMicros;
    const collectionLeft = demand.fundedThroughMicros - quote.fundedMicros;
    if (shortage <= 0 || collectionLeft <= 0) return demand.kind === 'storage_upload' || demand.dispatch ? { shortage: 0 } : null;
    const blockMicros = state.amountMinor * 10_000;
    // Never chase a moving balance by purchasing beyond the original number of blocks.
    if (Math.ceil(shortage / blockMicros) > Math.ceil(collectionLeft / blockMicros)) return { shortage: 0 };
    return { shortage };
}

export async function findDispatchFundingDemand(db: Db, job: DispatchJob, operationId?: string) {
    const user = await users(db).findOne({ authSubject: job.owner });
    const demand = user?.localAutomaticTopup?.demand;
    return user && demand?.kind !== 'storage_upload' && demand?.dispatch?.jobId === job._id && demand.dispatch.attemptId === job.attemptId
        && demand.recordingId === job.recordingId && (!operationId || demand.operationId === operationId) ? { user, demand } : undefined;
}

/** A paid event alone cannot wake a job. Reprice the owned operation against spendable wallet credit. */
export async function dispatchFundingReadiness(db: Db, job: DispatchJob, operationId: string, now: Date): Promise<'waiting' | 'ready' | 'unavailable'> {
    const found = await findDispatchFundingDemand(db, job, operationId);
    if (!found) return 'unavailable';
    const { user, demand } = found;
    const state = user.localAutomaticTopup!;
    if (!state.enabled || !demandAuthorized(state, demand) || demand.expiresAt <= now
        || !canAwaitFunding(user, demand, now) || !await recordingStillEligible(db, user, demand, job)
        || !await automaticDispatchAuthorized(db, user, job)) return 'unavailable';
    if (!await dispatchBatchAllowsWork(db, job) || !(await processingAvailability(db)).ready) return 'waiting';
    return fundingReadiness(user, demand, now);
}

export async function findStorageFundingDemand(db: Db, session: UploadSession) {
    const user = await users(db).findOne({ authSubject: session.owner });
    const demand = user?.localAutomaticTopup?.demand;
    return user && demand?.kind === 'storage_upload' && demand.uploadId === session._id && demand.integrationId === session.integrationId
        && demand.fingerprint === session.fingerprint && demand.bytes === session.input.fileSize ? { user, demand } : undefined;
}

export async function storageFundingReadiness(db: Db, session: UploadSession, now: Date) {
    const found = await findStorageFundingDemand(db, session);
    if (!found) return 'unavailable';
    const { user, demand } = found;
    const state = user.localAutomaticTopup!;
    if (!state.enabled || !demandAuthorized(state, demand) || demand.expiresAt <= now || !canAwaitFunding(user, demand, now)
        || !await eligibleStorageSession(db, user, demand, now)
        || session.fundingWait && session.fundingWait.operationId !== demand.operationId) return 'unavailable';
    if (session.state === 'initializing' && user.uploadReservations?.[session._id] === demand.bytes
        && user.billingAccount?.localUsage?.uploads[session._id]?.bytes === demand.bytes) return 'ready';
    return fundingReadiness(user, demand, now);
}

function fundingReadiness(user: User, demand: AutomaticTopupDemand, now: Date): 'waiting' | 'ready' | 'unavailable' {
    if (user.billingAccount?.walletRefund) return 'waiting';
    const state = user.localAutomaticTopup!;
    const quote = quoteFunding(user, demand, now);
    if (!quote) return 'unavailable';
    if (quote.availableMicros >= quote.requiredAvailableMicros) return 'ready';
    if (!state.charge && (state.issue || !state.authorization || quote.fundedMicros >= demand.fundedThroughMicros
        || !canFundAutomaticTopupDemand(state, quote.availableMicros, quote.requiredAvailableMicros, now))) return 'unavailable';
    return 'waiting';
}
