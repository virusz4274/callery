import { processingProgress } from '@/lib/transcription/progress';
import { enrichmentNeedsResume } from '@/lib/transcription/processing-errors';
/**
 * @fileoverview Database document to API response converters.
 * 
 * These functions transform MongoDB documents (with ObjectId and Date objects)
 * into API response objects suitable for JSON serialization.
 * 
 * @module lib/db/converters
 */

import type { Recording, RecordingResponse, Contact, ContactResponse, User, UserResponse } from './types';
import { hasStoredGoogleRefreshToken } from '@/services/google/refresh-token-crypto';
import { hasBillingIssue, isBillingEnabled, isTrialExpired } from '@/lib/access-control-common';
import { storageAllowance } from '@/lib/billing/storage-addon';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { getTranscriptionAllowanceReserved, getTranscriptionAllowanceUsed, grantTranscriptionPeriod } from '@/lib/transcription/quota-policy';
import { hasUnlimitedInternalAccess } from '@/lib/billing/funding-source';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { readerTranscript } from '@/lib/transcript-content';

// ============================================================================
// Recording Converters
// ============================================================================

/**
 * Convert a Recording MongoDB document to API response format.
 * 
 * Transforms:
 * - `_id` (ObjectId) → `id` (string)
 * - `contactId` (ObjectId | null) → string | null
 * - Date fields → ISO string format
 * 
 * @param recording - The MongoDB Recording document
 * @param playbackUrl - Optional signed URL for audio playback
 * @returns RecordingResponse suitable for JSON serialization
 * 
 * @example
 * ```typescript
 * const recording = await getRecordingById(id, uid);
 * const response = toRecordingResponse(recording, await getSignedUrl(recording.r2Key));
 * ```
 */
export type RecordingListRow = Omit<Recording, 'fullTranscript'> & { hasTranscript?: boolean; transcriptExcerpt?: string };

export function toRecordingResponse(recording: Recording, playbackUrl?: string): RecordingResponse {
    return {
        ...toRecordingListResponse(recording),
        fullTranscript: readerTranscript(recording.fullTranscript),
        transcriptRevision: recording.fullTranscript ? transcriptRevision(recording.fullTranscript) : recording.searchIndex?.transcriptRevision,
        playbackUrl,
    };
}

export function toRecordingListResponse(recording: RecordingListRow): RecordingResponse {
    return {
        ...toRecordingStatusResponse(recording),
        authSubject: recording.authSubject,
        contactId: recording.contactId?.toString() || null,
        contactName: recording.contactName,
        phoneNumber: recording.phoneNumber,
        r2Key: recording.r2Key,
        fileName: recording.fileName,
        standardizedDisplayName: recording.standardizedDisplayName,
        fileSize: recording.fileSize,
        mimeType: recording.mimeType,
        duration: recording.duration,
        recordedAt: recording.recordedAt.toISOString(),
        bulkImportId: recording.bulkImportId,
        transcriptionBatchId: recording.transcriptionBatchId,
        recordingDateKey: recording.recordingDateKey,
        createdAt: recording.createdAt.toISOString(),
        tags: recording.tags,
        isStarred: recording.isStarred,
        isArchived: recording.isArchived,
    };
}

export function toRecordingStatusResponse(recording: RecordingListRow) {
    const queued = recording.transcriptionQueuedJobId && recording.transcriptionStatus !== 'processing';
    const processingStatus: RecordingResponse['processingStatus'] = queued ? {
        stage: recording.transcriptionEnrichmentPending ? 'summary' : 'transcription', state: 'running', code: recording.transcriptionEnrichmentPending ? 'enrichment_queued' : 'queued', providerOutcome: 'not_started',
    } : recording.processingStatus;
    return {
        id: recording._id.toString(),
        updatedAt: recording.updatedAt.toISOString(),
        canResumeTranscriptRefresh: Boolean(recording.transcriptRefresh?.id && recording.transcriptionEnrichmentPending &&
            recording.transcriptionStatus === 'failed' && !queued && enrichmentNeedsResume(recording.processingStatus)),
        transcriptionStatus: recording.transcriptionStatus,
        processingStatus,
        processingProgress: processingProgress({ ...recording, processingStatus }),
        transcriptExcerpt: recording.transcriptExcerpt,
        speakerNames: recording.speakerNames,
        transcriptEditVersion: recording.transcriptEdit?.version ?? 0,
        transcriptEditedAt: recording.transcriptEdit?.updatedAt.toISOString(),
        derivedContentStale: recording.derivedContentStale,
        languageCode: recording.languageCode,
        transcriptionProvider: recording.transcriptionProvider,
        transcriptionModel: recording.transcriptionModel,
        transcriptionCostMultiplier: recording.transcriptionCostMultiplier,
        summary: recording.summary,
        searchIndex: recording.searchIndex,
        transcriptRevision: recording.searchIndex?.transcriptRevision,
    };
}

// ============================================================================
// Contact Converters
// ============================================================================

/**
 * Convert a Contact MongoDB document to API response format.
 * 
 * @param contact - The MongoDB Contact document
 * @returns ContactResponse suitable for JSON serialization
 */
export function toContactResponse(contact: Contact): ContactResponse {
    return {
        id: contact._id.toString(),
        authSubject: contact.authSubject,
        googleContactId: contact.googleContactId,
        name: contact.name,
        phoneNumbers: contact.phoneNumbers,
        email: contact.email,
        firstName: contact.firstName,
        lastName: contact.lastName,
        jobTitle: contact.jobTitle,
        company: contact.company,
        createdAt: contact.createdAt.toISOString(),
        updatedAt: contact.updatedAt.toISOString(),
        totalRecordings: contact.totalRecordings,
        lastRecordingAt: contact.lastRecordingAt?.toISOString() || null,
    };
}

// ============================================================================
// User Converters
// ============================================================================

/**
 * Convert a User MongoDB document to API response format.
 * 
 * @param user - The MongoDB User document
 * @returns UserResponse suitable for JSON serialization
 */
export function toUserResponse(user: User, planName: string): UserResponse {
    const entitlement = user.billingEntitlement?.source;
    const local = user.localBilling;
    const now = new Date();
    const managed = isBillingEnabled();
    const unlimited = hasUnlimitedInternalAccess(user, managed);
    const grantPeriod = managed ? grantTranscriptionPeriod(user, now) : undefined;
    const used = managed ? getTranscriptionAllowanceUsed(user, now) : user.transcriptionUsed;
    return {
        id: user._id.toString(),
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        name: user.name,
        phoneNumber: user.phoneNumber,
        photoURL: user.photoURL,
        role: user.role,
        planKey: user.planKey,
        planName: local?.terms.displayName ?? planName,
        disabled: user.disabled,
        timezone: user.timezone,
        createdAt: user.createdAt.toISOString(),
        notificationSettings: { activityDigest: user.notificationSettings.activityDigest },
        storageSettings: user.storageSettings,
        storageUsed: user.storageUsed,
        storageAllocation: local ? storageAllowance(local) : user.storageAllocation,
        storageUnlimited: unlimited,
        transcriptionUsed: grantPeriod ? used : user.transcriptionUsed,
        grantTranscriptionRenewsAt: grantPeriod?.end.toISOString(),
        transcriptionAllowanceUsed: used,
        transcriptionAllowanceReserved: getTranscriptionAllowanceReserved(user, now),
        transcriptionAllocation: local?.allowance.transcriptionSeconds ?? user.transcriptionAllocation,
        transcriptionUnlimited: unlimited,
        transcriptionSettings: user.transcriptionSettings,
        billingSettings: user.billingSettings,
        billingStatus: {
            recoveryDeadline: user.billingRecovery?.purgeAt.toISOString(),
            attentionSince: (user.billingAccount?.postpaidUsage?.pending?.startedAt ?? user.billingRecovery?.startedAt
                ?? user.billingReview?.createdAt ?? local?.paidThrough?.end)?.toISOString(),
            ...(local?.state === 'ended' ? { recoveryReason: 'contract_ended' as const } : {}),
            entitlement: hasBlockingBillingReview(user.billingReview) ? 'review' : entitlement ?? 'review',
            hasPaidAccount: Boolean(local),
            lifetimePurchased: local?.source === 'lifetime' && !local.feeWaiver,
            ...(local ? {
                canCancelSubscription: local.source === 'subscription' && local.state !== 'ended',
                cancelAtPeriodEnd: local.cancelAtPeriodEnd,
                paidThrough: local.paidThrough?.end.toISOString(),
            } : {}),
            paymentPastDue: Boolean(local?.paidThrough && local.paidThrough.end <= now && local.state === 'active'
                && !local.cancelAtPeriodEnd && user.billingAccount?.postpaidUsage?.pending?.kind === 'renewal'
                && user.billingAccount.postpaidUsage.issue === 'payment_failed'),
            needsAttention: isBillingEnabled() && Boolean(hasBillingIssue(user) || isTrialExpired(user)),
        },
        trialEndsAt: user.trialEndsAt?.toISOString(),
        totalRecordings: user.totalRecordings,
        lastLoginAt: user.lastLoginAt?.toISOString(),
        softDelete: user.softDelete && {
            isDeleted: user.softDelete.isDeleted,
            deletedAt: user.softDelete.deletedAt.toISOString(),
            restoreUntil: user.softDelete.restoreUntil.toISOString(),
            previousDisabled: user.softDelete.previousDisabled,
        },
        googleSync: {
            status: user.googleSync.status,
            connectedAt: user.googleSync.connectedAt?.toISOString(),
            lastAttemptAt: user.googleSync.lastAttemptAt?.toISOString(),
            lastSyncedAt: user.googleSync.lastSyncedAt?.toISOString(),
            lastError: user.googleSync.lastError || null,
            lastImportedCount: user.googleSync.lastImportedCount,
            hasRefreshToken: hasStoredGoogleRefreshToken(user.googleSync),
            scopes: user.googleSync.scopes,
            tokenExpiresAt: user.googleSync.tokenExpiresAt?.toISOString(),
            duplicatePhoneIssueCount: user.googleSync.duplicatePhoneIssueCount,
            duplicatePhoneIssues: user.googleSync.duplicatePhoneIssues,
            duplicatePhoneIssueDetectedAt: user.googleSync.duplicatePhoneIssueDetectedAt?.toISOString(),
        },
    };
}
