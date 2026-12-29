import { ObjectId } from 'mongodb';
import type { BillingEntitlement } from '@/lib/billing/funding-source';

/**
 * Push Subscription entry for storing in User document.
 */
export interface PushSubscriptionEntry {
    type: 'web'; // Future: 'fcm' for Android
    endpoint: string;
    keys: {
        p256dh: string;
        auth: string;
    };
    userAgent?: string;
    createdAt: Date;
}

export interface GoogleSyncDuplicatePhoneIssue {
    phoneNumber: string;
    names: string[];
}

/**
 * User document stored in MongoDB.
 * Links to Better Auth via authSubject.
 */
export interface User {
    billingAccount?: import('@/lib/billing-runtime/account-ledger').BillingAccount;
    localBilling?: import('@/lib/billing/local-account').LocalBillingAccount;
    localRenewalCheckedAt?: Date;
    billingRecovery?: {
        startedAt: Date; purgeAt: Date; warnings: number[]; purgingAt?: Date; purgedAt?: Date; exportJobId?: string;
        endedContractId?: string; finalWarningAt?: Date;
    };
    billingRecoveryCheckedAt?: Date;
    storageRecovery?: {
        contractId: string; startedAt: Date; purgeAt: Date; warnings: number[];
        pinned?: string[]; finalWarningAt?: Date; protectedHash?: string; removingAt?: Date; lastAttemptAt?: Date;
    };
    storageRecoveryCheckedAt?: Date;
    _id: ObjectId;
    authSubject: string;
    email: string;
    firstName: string;
    lastName: string;
    name: string;
    phoneNumber: string;
    photoURL?: string;
    createdAt: Date;
    updatedAt: Date;
    role: 'user' | 'admin';
    planKey: string;
    disabled?: boolean;
    teamInvitationPending?: boolean;
    accessRevokedAt?: Date;
    timezone: string;
    notificationSettings: {
        activityDigest: 'off' | 'weekly' | 'monthly';
    };
    transcriptionSettings: {
        autoTranscribe: boolean;
        defaultProvider?: 'soniox' | 'elevenlabs' | 'gemini' | 'openai_compat';
        defaultModel?: string;
        /** Explicit consent for automatic recordings longer than Gemini's limit. */
        longRecordingProvider?: 'none' | 'elevenlabs' | 'soniox';
    };
    storageSettings: {
        deletionPolicy: 'never' | '3m' | '6m' | '1y';
    };
    storageUsed: number;
    /** Atomic reservations and completion receipts shared by all upload clients. */
    uploadReservations?: Record<string, number>;
    uploadReceipts?: Record<string, Date>;
    transcriptionReceipts?: Record<string, Date>;
    storageAllocation: number;
    storagePeakUsed: number;
    storagePeakPeriodEnd?: Date | null;
    postpaidStorageCheckAt?: Date;
    transcriptionUsed: number;
    /** Opening date of the current administrator-granted monthly minutes counter. */
    grantTranscriptionStart?: Date;
    transcriptionAllocation: number;
    totalContacts: number;
    totalRecordings: number;

    totalDuration: number;

    // Billing Settings
    billingSettings: {
        usage: import('../../../../shared/postpaid-terms').UsagePreferences;
    };

    billingEntitlement?: BillingEntitlement;
    billingLease?: { owner: string; until: Date };
    billingReview?: { reason: string; createdAt: Date };

    // Trial
    trialEndsAt?: Date;

    // Login tracking
    lastLoginAt?: Date;

    // Push Notification Subscriptions
    pushSubscriptions?: PushSubscriptionEntry[];

    // Google Contacts integration state
    googleSync: {
        attemptId?: string;
        publishingUntil?: Date;
        status: 'not_connected' | 'syncing' | 'completed' | 'failed';
        connectedAt?: Date;
        lastAttemptAt?: Date;
        lastSyncedAt?: Date;
        lastError?: string | null;
        lastImportedCount?: number;
        refreshTokenCiphertext?: string;
        scopes?: string[];
        tokenExpiresAt?: Date;
        duplicatePhoneIssueCount?: number;
        duplicatePhoneIssues?: GoogleSyncDuplicatePhoneIssue[];
        duplicatePhoneIssueDetectedAt?: Date;
    };

    // Soft deletion lifecycle
    softDelete?: {
        isDeleted: boolean;
        deletedAt: Date;
        restoreUntil: Date;
        previousDisabled: boolean;
        deletedByAdminId?: string;
    };
}

export type CreateUserInput = Omit<User, '_id' | 'createdAt' | 'updatedAt'>;
export type UpdateUserInput = Partial<Omit<User, '_id' | 'authSubject' | 'createdAt'>>;

/**
 * User response for frontend/API usage.
 * String dates and id for JSON serialization.
 */
export interface UserResponse {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    name: string;
    phoneNumber: string;
    photoURL?: string;
    role: 'user' | 'admin';
    planKey: string;
    planName: string;
    disabled?: boolean;
    timezone: string;
    createdAt: string;
    notificationSettings: {
        activityDigest: 'off' | 'weekly' | 'monthly';
    };
    storageSettings: {
        deletionPolicy: 'never' | '3m' | '6m' | '1y';
    };
    storageUsed: number;
    storageAllocation: number;
    storageUnlimited?: boolean;
    transcriptionUsed: number;
    grantTranscriptionRenewsAt?: string;
    /** Successful included allowance only; total weighted usage stays separate. */
    transcriptionAllowanceUsed?: number;
    transcriptionAllowanceReserved?: number;
    transcriptionAllocation: number;
    /** Derived for administrator-funded Internal access; never a metering authority. */
    transcriptionUnlimited?: boolean;
    transcriptionSettings: User['transcriptionSettings'];
    billingSettings: {
        usage: import('../../../../shared/postpaid-terms').UsagePreferences;
    };
    billingStatus?: {
        recoveryDeadline?: string;
        attentionSince?: string;
        entitlement: BillingEntitlement['source'] | 'review';
        lifetimePurchased: boolean;
        needsAttention: boolean;
        hasPaidAccount: boolean;
        paymentPastDue: boolean;
        recoveryReason?: 'contract_ended';
        canCancelSubscription?: boolean;
        cancelAtPeriodEnd?: boolean;
        paidThrough?: string;
    };
    trialEndsAt?: string;
    totalRecordings: number;
    lastLoginAt?: string;
    softDelete?: {
        isDeleted: boolean;
        deletedAt: string;
        restoreUntil: string;
        previousDisabled: boolean;
        deletedByAdminId?: string;
    };
    googleSync: {
        status: 'not_connected' | 'syncing' | 'completed' | 'failed';
        connectedAt?: string;
        lastAttemptAt?: string;
        lastSyncedAt?: string;
        lastError?: string | null;
        lastImportedCount?: number;
        hasRefreshToken: boolean;
        scopes?: string[];
        tokenExpiresAt?: string;
        duplicatePhoneIssueCount?: number;
        duplicatePhoneIssues?: GoogleSyncDuplicatePhoneIssue[];
        duplicatePhoneIssueDetectedAt?: string;
    };
}
