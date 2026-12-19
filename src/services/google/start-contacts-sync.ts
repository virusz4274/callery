import { revalidatePath } from 'next/cache';
import { after } from 'next/server';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { getOAuth2Client } from '@/services/google/oauth';
import { syncContactsBackground } from '@/services/google/contacts-sync';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';
import { findUserByAuthSubject } from '@/lib/db/users';
import {
    encryptGoogleRefreshToken,
    getGoogleTokenEncryptionErrorMessage,
    readStoredGoogleRefreshToken,
} from '@/services/google/refresh-token-crypto';
import type { GoogleSyncDuplicatePhoneIssue } from '@/lib/db/types';
import { logger } from '@/lib/logger';

import { randomUUID } from 'node:crypto';
import type { Filter } from 'mongodb';
import { activeAttempt, publicationIdle, GoogleSyncConflictError, GOOGLE_SYNC_STALE_AFTER_MS } from './sync-attempt';
const STALE_SYNC_ERROR_MESSAGE = 'Previous sync did not finish. Please try again.';

type GoogleCredentialState = {
    refreshToken?: string;
    expiryDate?: number;
    scopes?: string[];
};

type RunGoogleContactsSyncDependencies = {
    findUserByAuthSubject: typeof findUserByAuthSubject;
    readStoredGoogleRefreshToken: typeof readStoredGoogleRefreshToken;
    getOAuth2Client: typeof getOAuth2Client;
    syncContactsBackground: typeof syncContactsBackground;
    updateGoogleSyncState: typeof updateGoogleSyncState;
};

type StartGoogleContactsSyncDependencies = {
    getOAuth2Client: typeof getOAuth2Client;
    getAuthSubjectFromSession: typeof getAuthSubjectFromSession;
    findUserByAuthSubject: typeof findUserByAuthSubject;
    readStoredGoogleRefreshToken: typeof readStoredGoogleRefreshToken;
    prepareGoogleContactsSync: typeof prepareGoogleContactsSync;
    scheduleGoogleContactsSyncInBackground: typeof scheduleGoogleContactsSyncInBackground;
    recoverStaleGoogleSync: typeof recoverStaleGoogleSync;
};

type DisconnectGoogleContactsDependencies = {
    findUserByAuthSubject: typeof findUserByAuthSubject;
    readStoredGoogleRefreshToken: typeof readStoredGoogleRefreshToken;
    getOAuth2Client: typeof getOAuth2Client;
    updateGoogleSyncState: typeof updateGoogleSyncState;
};

function parseScopes(scope: string | null | undefined): string[] | undefined {
    if (!scope) {
        return undefined;
    }

    const scopes = scope
        .split(' ')
        .map((value) => value.trim())
        .filter(Boolean);

    return scopes.length > 0 ? scopes : undefined;
}

export async function updateGoogleSyncState(
    authSubject: string,
    patch: {
        attemptId?: string;
        status?: 'not_connected' | 'syncing' | 'completed' | 'failed';
        connectedAt?: Date;
        lastAttemptAt?: Date;
        lastSyncedAt?: Date;
        lastError?: string | null;
        lastImportedCount?: number;
        refreshToken?: string | null;
        scopes?: string[];
        tokenExpiresAt?: Date;
        duplicatePhoneIssueCount?: number;
        duplicatePhoneIssues?: GoogleSyncDuplicatePhoneIssue[];
        duplicatePhoneIssueDetectedAt?: Date | null;
    },
    guard: Filter<User>
) {
    const db = await getMongoDb();
    const setData: Record<string, unknown> = {
        updatedAt: new Date(),
    };
    const unsetData: Record<string, ''> = {};

    if (patch.status !== undefined) {
        setData['googleSync.status'] = patch.status;
        if (patch.status === 'syncing') {
            setData['googleSync.attemptId'] = patch.attemptId;
        } else {
            unsetData['googleSync.attemptId'] = '';
            unsetData['googleSync.publishingUntil'] = '';
        }
        if (patch.status === 'not_connected') {
            for (const field of ['connectedAt', 'lastAttemptAt', 'scopes', 'tokenExpiresAt']) {
                unsetData[`googleSync.${field}`] = '';
            }
        }
    }
    if (patch.connectedAt !== undefined) {
        setData['googleSync.connectedAt'] = patch.connectedAt;
    }
    if (patch.lastAttemptAt !== undefined) {
        setData['googleSync.lastAttemptAt'] = patch.lastAttemptAt;
    }
    if (patch.lastSyncedAt !== undefined) {
        setData['googleSync.lastSyncedAt'] = patch.lastSyncedAt;
    }
    if (patch.lastError !== undefined) {
        if (patch.lastError === null) {
            unsetData['googleSync.lastError'] = '';
        } else {
            setData['googleSync.lastError'] = patch.lastError;
        }
    }
    if (patch.lastImportedCount !== undefined) {
        setData['googleSync.lastImportedCount'] = patch.lastImportedCount;
    }
    if (patch.scopes !== undefined) {
        setData['googleSync.scopes'] = patch.scopes;
    }
    if (patch.tokenExpiresAt !== undefined) {
        setData['googleSync.tokenExpiresAt'] = patch.tokenExpiresAt;
    }
    if (patch.duplicatePhoneIssueCount !== undefined) {
        setData['googleSync.duplicatePhoneIssueCount'] = patch.duplicatePhoneIssueCount;
    }
    if (patch.duplicatePhoneIssues !== undefined) {
        setData['googleSync.duplicatePhoneIssues'] = patch.duplicatePhoneIssues;
    }
    if (patch.duplicatePhoneIssueDetectedAt !== undefined) {
        if (patch.duplicatePhoneIssueDetectedAt === null) {
            unsetData['googleSync.duplicatePhoneIssueDetectedAt'] = '';
        } else {
            setData['googleSync.duplicatePhoneIssueDetectedAt'] = patch.duplicatePhoneIssueDetectedAt;
        }
    }

    if (patch.refreshToken !== undefined) {
        if (patch.refreshToken === null) {
            unsetData['googleSync.refreshTokenCiphertext'] = '';
        } else {
            setData['googleSync.refreshTokenCiphertext'] = encryptGoogleRefreshToken(patch.refreshToken);
        }
    }

    const updateOperation: {
        $set: Record<string, unknown>;
        $unset?: Record<string, ''>;
    } = {
        $set: setData,
    };

    if (Object.keys(unsetData).length > 0) {
        updateOperation.$unset = unsetData;
    }

    return db.collection<User>(Collections.USERS).findOneAndUpdate(
        { ...guard, authSubject },
        updateOperation,
        { returnDocument: 'after' }
    );
}

export async function prepareGoogleContactsSync(
    authSubject: string, credentials: GoogleCredentialState, attemptId: string, expected: User['googleSync'],
) {
    const now = new Date();
    const claimed = await updateGoogleSyncState(authSubject, {
        status: 'syncing', attemptId,
        connectedAt: credentials.refreshToken ? expected.connectedAt || now : expected.connectedAt,
        lastAttemptAt: now,
        lastError: null,
        refreshToken: credentials.refreshToken,
        scopes: credentials.scopes,
        tokenExpiresAt: typeof credentials.expiryDate === 'number' ? new Date(credentials.expiryDate) : undefined,
    }, {
        'googleSync.status': { $ne: 'syncing' },
        'googleSync.lastAttemptAt': expected.lastAttemptAt ?? { $exists: false },
        'googleSync.refreshTokenCiphertext': expected.refreshTokenCiphertext ?? { $exists: false },
    });
    if (!claimed) throw new GoogleSyncConflictError();
}

export function isGoogleSyncStale(googleSync: User['googleSync']) {
    if (googleSync.status !== 'syncing' || !googleSync.lastAttemptAt) {
        return false;
    }

    if (googleSync.publishingUntil && googleSync.publishingUntil.getTime() > Date.now()) return false;
    return Date.now() - googleSync.lastAttemptAt.getTime() >= GOOGLE_SYNC_STALE_AFTER_MS;
}

export async function recoverStaleGoogleSync(authSubject: string, googleSync: User['googleSync']) {
    if (!isGoogleSyncStale(googleSync)) {
        return false;
    }

    return Boolean(await updateGoogleSyncState(authSubject, {
        status: 'failed',
        lastError: STALE_SYNC_ERROR_MESSAGE,
    }, {
        'googleSync.status': 'syncing',
        'googleSync.attemptId': googleSync.attemptId ?? { $exists: false },
        'googleSync.lastAttemptAt': googleSync.lastAttemptAt,
        ...publicationIdle(),
    }));
}

export async function runGoogleContactsSyncWithDependencies(
    authSubject: string,
    dependencies: RunGoogleContactsSyncDependencies,
    attemptId: string,
) {
    const user = await dependencies.findUserByAuthSubject(authSubject);
    if (user?.googleSync.status !== 'syncing' || user.googleSync.attemptId !== attemptId) throw new GoogleSyncConflictError();
    const refreshToken = dependencies.readStoredGoogleRefreshToken(user?.googleSync);
    if (!user || !refreshToken) {
        throw new Error('Google account is not connected. Please reconnect first.');
    }

    const backgroundClient = dependencies.getOAuth2Client();
    backgroundClient.setCredentials({
        refresh_token: refreshToken,
    });

    const syncResult = await dependencies.syncContactsBackground(authSubject, backgroundClient, attemptId);
    const duplicatePhoneIssueCount = syncResult.duplicatePhoneIssues.length;
    const duplicatePhoneIssueDetectedAt = duplicatePhoneIssueCount > 0 ? new Date() : null;

    const updated = await dependencies.updateGoogleSyncState(authSubject, {
        status: 'completed',
        lastSyncedAt: new Date(),
        lastImportedCount: syncResult.importedCount,
        lastError: null,
        scopes: user.googleSync.scopes,
        tokenExpiresAt: typeof backgroundClient.credentials.expiry_date === 'number'
            ? new Date(backgroundClient.credentials.expiry_date)
            : user.googleSync.tokenExpiresAt,
        duplicatePhoneIssueCount,
        duplicatePhoneIssues: syncResult.duplicatePhoneIssues,
        duplicatePhoneIssueDetectedAt,
    }, activeAttempt(attemptId));
    if (!updated) throw new GoogleSyncConflictError();

    return syncResult;
}

export async function runGoogleContactsSync(authSubject: string, attemptId: string) {
    const result = await runGoogleContactsSyncWithDependencies(authSubject, {
        findUserByAuthSubject,
        readStoredGoogleRefreshToken,
        getOAuth2Client,
        syncContactsBackground,
        updateGoogleSyncState,
    }, attemptId);
    for (const path of ['/contacts', '/recordings', '/files']) revalidatePath(path);
    return result;
}

export async function markGoogleContactsSyncFailed(authSubject: string, errorMessage: string, attemptId: string) {
    await updateGoogleSyncState(authSubject, {
        status: 'failed',
        lastError: errorMessage,
    }, activeAttempt(attemptId));
}

export async function disconnectGoogleContactsWithDependencies(
    authSubject: string,
    dependencies: DisconnectGoogleContactsDependencies
) {
    const user = await dependencies.findUserByAuthSubject(authSubject);
    const refreshToken = dependencies.readStoredGoogleRefreshToken(user?.googleSync);

    const disconnected = await dependencies.updateGoogleSyncState(authSubject, {
        status: 'not_connected',
        lastError: null,
        refreshToken: null,
    }, {
        'googleSync.refreshTokenCiphertext': user?.googleSync.refreshTokenCiphertext ?? { $exists: false },
        ...publicationIdle(),
    });
    if (!disconnected) throw new GoogleSyncConflictError();

    if (refreshToken) {
        try {
            await dependencies.getOAuth2Client().revokeToken(refreshToken);
        } catch {
            logger.warn('Failed to revoke Google refresh token during disconnect.');
        }
    }

    return { success: true };
}

export async function disconnectGoogleContacts(authSubject: string) {
    return disconnectGoogleContactsWithDependencies(authSubject, {
        findUserByAuthSubject,
        readStoredGoogleRefreshToken,
        getOAuth2Client,
        updateGoogleSyncState,
    });
}

export function scheduleGoogleContactsSyncInBackground(
    authSubject: string,
    attemptId: string,
    dependencies = { after, runGoogleContactsSync, markGoogleContactsSyncFailed }
) {
    dependencies.after(async () => {
        try {
            await dependencies.runGoogleContactsSync(authSubject, attemptId);
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'An unknown error occurred.';
            logger.error('Error running Google contacts sync in background.');
            await dependencies.markGoogleContactsSyncFailed(authSubject, errorMessage, attemptId);
        }
    });
}

export async function startGoogleContactsSyncWithDependencies(
    code: string,
    dependencies: StartGoogleContactsSyncDependencies
) {
    try {
        const oAuth2Client = dependencies.getOAuth2Client();
        const { tokens } = await oAuth2Client.getToken(code);

        oAuth2Client.setCredentials(tokens);

        const userId = await dependencies.getAuthSubjectFromSession();
        if (!userId) {
            return { success: false, error: 'User not authenticated' };
        }

        const user = await dependencies.findUserByAuthSubject(userId);
        if (!user) {
            return { success: false, error: 'User profile not found' };
        }
        if (user.googleSync.status === 'syncing') {
            const recovered = await dependencies.recoverStaleGoogleSync(userId, user.googleSync);
            if (!recovered) {
                return { success: false, error: 'Google Contacts sync is already in progress.' };
            }
        }

        const existingRefreshToken = dependencies.readStoredGoogleRefreshToken(user.googleSync);
        const refreshToken = tokens.refresh_token || existingRefreshToken;
        const scopes = parseScopes(tokens.scope) || user.googleSync.scopes;

        if (!refreshToken) {
            return { success: false, error: 'Google did not return a refresh token. Please reconnect and grant access again.' };
        }

        const attemptId = randomUUID();
        await dependencies.prepareGoogleContactsSync(userId, {
            refreshToken,
            expiryDate: tokens.expiry_date || undefined,
            scopes,
        }, attemptId, user.googleSync);
        dependencies.scheduleGoogleContactsSyncInBackground(userId, attemptId);

        return { success: true, message: 'Sync started in background.' };
    } catch (error) {
        logger.error('Error initiating Google contacts sync.');
        if (error instanceof Error && error.message === getGoogleTokenEncryptionErrorMessage()) {
            return {
                success: false,
                error: 'Google sync is not configured correctly on this deployment. Please contact support.',
            };
        }

        return {
            success: false,
            error: error instanceof Error ? error.message : 'An unknown error occurred.',
        };
    }
}

export async function startGoogleContactsSync(code: string) {
    return startGoogleContactsSyncWithDependencies(code, {
        getOAuth2Client,
        getAuthSubjectFromSession,
        findUserByAuthSubject,
        readStoredGoogleRefreshToken,
        prepareGoogleContactsSync,
        scheduleGoogleContactsSyncInBackground,
        recoverStaleGoogleSync,
    });
}
