import { processingProgress } from '@/lib/transcription/progress';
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
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { effectiveBillingEntitlementSource } from '@/lib/billing/funding-source';
import { getTranscriptionAllowanceUsed, hasUnlimitedTranscription } from '@/lib/transcription/quota-policy';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { readerTranscript } from '@/lib/transcript-content';
import { localServiceCovers } from '@/lib/billing/local-account';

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
export function toRecordingResponse(recording: Recording, playbackUrl?: string): RecordingResponse {
    const queued = recording.transcriptionQueuedJobId && recording.transcriptionStatus !== 'processing';
    const processingStatus: RecordingResponse['processingStatus'] = queued && recording.processingStatus?.code !== 'automatic_funding_pending' ? {
        stage: recording.transcriptionEnrichmentPending ? 'summary' : 'transcription', state: 'running', code: recording.transcriptionEnrichmentPending ? 'enrichment_queued' : 'queued', providerOutcome: 'not_started',
    } : recording.processingStatus;
    return {
        id: recording._id.toString(),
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
        updatedAt: recording.updatedAt.toISOString(),
        transcriptionStatus: recording.transcriptionStatus,
        processingStatus,
        processingProgress: processingProgress({ ...recording, processingStatus }),
        fullTranscript: readerTranscript(recording.fullTranscript),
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
        transcriptRevision: recording.fullTranscript ? transcriptRevision(recording.fullTranscript) : recording.searchIndex?.transcriptRevision,
        tags: recording.tags,
        isStarred: recording.isStarred,
        isArchived: recording.isArchived,
        playbackUrl,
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
    const entitlement = effectiveBillingEntitlementSource(user);
    const local = user.localBilling;
    const planChange = local?.planChange;
    const visiblePlanChange = planChange && ['submitting', 'scheduled', 'canceling', 'needs_review'].includes(planChange.state);
    const now = new Date();
    return {
        id: user._id.toString(),
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        name: user.name,
        phoneNumber: user.phoneNumber,
        role: user.role,
        planKey: user.planKey,
        planName: local?.terms.displayName ?? planName,
        timezone: user.timezone,
        createdAt: user.createdAt.toISOString(),
        notificationSettings: { activityDigest: user.notificationSettings.activityDigest },
        storageSettings: user.storageSettings,
        storageUsed: user.storageUsed,
        storageAllocation: user.storageAllocation,
        transcriptionUsed: user.transcriptionUsed,
        transcriptionAllowanceUsed: getTranscriptionAllowanceUsed(user),
        transcriptionAllocation: user.transcriptionAllocation,
        transcriptionUnlimited: hasUnlimitedTranscription(user, isBillingEnabled()),
        transcriptionSettings: user.transcriptionSettings,
        billingSettings: user.billingSettings,
        billingStatus: {
            recoveryDeadline: user.billingRecovery?.purgeAt.toISOString(),
            ...(user.billingProviderSelection && !user.localBilling ? { checkoutStatusPending: true } : {}),
            ...(user.billingMigration?.state === 'authorized' ? { migrationPending: true } : {}),
            ...(user.billingRecovery?.localReason ? { recoveryReason: user.billingRecovery.localReason } : {}),
            entitlement: hasBlockingBillingReview(user.billingReview) ? 'review' : entitlement || (user.planKey === 'free-trial' ? 'trial' : 'review'),
            lifetimePurchased: Boolean(user.lifetimePurchase || user.localBilling?.source === 'lifetime'),
            usageSetup: user.localBilling ? 'ready' : user.lifetimeUsageSetup?.state,
            canManageBilling: !local && Boolean(user.stripeCustomerId && (entitlement !== 'admin' || user.stripeSubscriptionId)),
            ...(user.localBilling ? {
                canBuyUsageCredit: localServiceCovers(user.localBilling) && !hasBlockingBillingReview(user.billingReview),
                canResumeUsage: false,
                canCancelSubscription: user.localBilling.source === 'subscription' && user.localBilling.state !== 'ended',
                cancelAtPeriodEnd: user.localBilling.cancelAtPeriodEnd,
                paidThrough: user.localBilling.paidThrough?.end.toISOString(),
            } : {}),
            ...(visiblePlanChange ? { scheduledPlanChange: {
                id: planChange.id, targetPlanKey: planChange.target.planKey, effectiveAt: planChange.effectiveAt.toISOString(),
                state: planChange.state === 'scheduled' ? 'scheduled' as const : 'needs_review' as const,
                canCancel: planChange.state !== 'canceling' && now < planChange.effectiveAt,
            } } : {}),
            canChangePlan: !local && entitlement === 'subscription' && Boolean(user.stripeSubscriptionId)
                && user.stripeSubscriptionStatus !== 'canceled' && user.stripeSubscriptionStatus !== 'incomplete_expired',
            paymentPastDue: user.stripeSubscriptionStatus === 'past_due' || user.stripeSubscriptionStatus === 'unpaid',
            needsAttention: isBillingEnabled() && Boolean(hasBillingIssue(user) || isTrialExpired(user)),
        },
        trialEndsAt: user.trialEndsAt?.toISOString(),
        totalRecordings: user.totalRecordings,
        lastLoginAt: user.lastLoginAt?.toISOString(),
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
