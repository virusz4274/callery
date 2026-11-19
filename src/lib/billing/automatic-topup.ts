import type { ExternalReference } from './providers/contract';
import type { AutomaticTopUpPreferences, AutomaticTopUpStatus } from './public-types';

export const automaticTopupDefaults: AutomaticTopUpPreferences = {
    enabled: false,
    coverRequestedUsage: false,
    coverStorageUploads: false,
    thresholdMinor: 100,
    amountMinor: 500,
    dailyCapMinor: 2000,
    monthlyCapMinor: 5000,
};

export interface AutomaticTopupEnrollment {
    operationId: string;
    offer: ExternalReference<'offer'>;
    startedAt: Date;
    checkout?: ExternalReference<'checkout'>;
    url?: string;
}

export interface AutomaticTopupCharge {
    operationId: string;
    authorization: ExternalReference<'authorization'>;
    customer: ExternalReference<'customer'>;
    amountMinor: number;
    startedAt: Date;
    payment?: ExternalReference<'payment'>;
    demandOperationId?: string;
    /** Older charges lack this marker and must be treated as possibly submitted. */
    submission?: 'reserved' | 'started';
}

export type AutomaticTopupDemandIntent = {
    operationId: string;
    contractId: string;
    periodId: string;
} & ({
    kind?: 'transcription';
    recordingId: string;
    duration: number;
    fileSize: number;
    weightedSeconds: number;
    dispatch?: { jobId: string; attemptId: string };
} | {
    kind: 'storage_upload';
    uploadId: string;
    integrationId: string;
    fingerprint: string;
    bytes: number;
});

export type AutomaticTopupDemand = AutomaticTopupDemandIntent & {
    requiredAvailableMicros: number;
    /** Additional purchases stop once this original shortage has been collected. */
    fundedThroughMicros: number;
    expiresAt: Date;
};

export interface LocalAutomaticTopup extends AutomaticTopUpPreferences {
    revision: number;
    checkedAt?: Date;
    enrollment?: AutomaticTopupEnrollment;
    authorization?: ExternalReference<'authorization'>;
    authorizedEnrollmentId?: string;
    charge?: AutomaticTopupCharge;
    demand?: AutomaticTopupDemand;
    daily?: { period: string; amountMinor: number };
    monthly?: { period: string; amountMinor: number };
    issue?: 'payment_method' | 'payment_failed' | 'payment_refunded' | 'payment_unverified' | 'enrollment_unverified';
    /** A charge verified after account closure stays attached to the financial record for review. */
    closedAccountCharge?: AutomaticTopupCharge & { confirmedRefund?: ExternalReference<'refund'> };
}

export function validAutomaticTopupLimits(prefs: AutomaticTopUpPreferences): boolean {
    const { amountMinor, dailyCapMinor, monthlyCapMinor, thresholdMinor } = prefs;
    return [thresholdMinor, amountMinor, dailyCapMinor, monthlyCapMinor].every(Number.isSafeInteger)
        && thresholdMinor >= 0 && thresholdMinor < amountMinor && amountMinor >= 500 && amountMinor <= 100_000
        && amountMinor <= dailyCapMinor && dailyCapMinor <= monthlyCapMinor && monthlyCapMinor <= 1_000_000;
}

function cappedAutomaticTopupSpend(settings: LocalAutomaticTopup, now: Date, blocks: number) {
    if (!validAutomaticTopupLimits(settings) || !Number.isSafeInteger(blocks) || blocks < 1) return;
    const day = now.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const daily = settings.daily?.period === day ? settings.daily.amountMinor : 0;
    const monthly = settings.monthly?.period === month ? settings.monthly.amountMinor : 0;
    if (daily + blocks * settings.amountMinor > settings.dailyCapMinor
        || monthly + blocks * settings.amountMinor > settings.monthlyCapMinor) return;
    return { daily: { period: day, amountMinor: daily + settings.amountMinor }, monthly: { period: month, amountMinor: monthly + settings.amountMinor } };
}

export function canFundAutomaticTopupDemand(settings: LocalAutomaticTopup, availableMicros: number, requiredMicros: number, now: Date) {
    // An in-flight block may fill part of the target. It remains unavailable to admission until paid.
    const lackingAfterPending = requiredMicros - availableMicros - (settings.charge?.amountMinor ?? 0) * 10_000;
    return lackingAfterPending <= 0 || Boolean(cappedAutomaticTopupSpend(settings, now, Math.ceil(lackingAfterPending / (settings.amountMinor * 10_000))));
}

/** Reserve one block only, after verifying that the whole remaining demand fits both UTC limits. */
export function automaticTopupSpend(settings: LocalAutomaticTopup, availableMicros: number, now: Date, remainingDemandMicros?: number) {
    if (!settings.enabled || !settings.authorization || settings.enrollment || settings.charge || settings.issue) return;
    if (remainingDemandMicros !== undefined) {
        return cappedAutomaticTopupSpend(settings, now, Math.ceil(remainingDemandMicros / (settings.amountMinor * 10_000)));
    }
    if (availableMicros <= settings.thresholdMinor * 10_000) return cappedAutomaticTopupSpend(settings, now, 1);
}

/** Release limits only when the provider proves failure or the submission was never sent. */
export function releaseAutomaticTopupCharge(settings: LocalAutomaticTopup, charge: AutomaticTopupCharge): LocalAutomaticTopup {
    const day = charge.startedAt.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const next = { ...settings };
    if (next.daily?.period === day) next.daily = { period: day, amountMinor: Math.max(0, next.daily.amountMinor - charge.amountMinor) };
    if (next.monthly?.period === month) next.monthly = { period: month, amountMinor: Math.max(0, next.monthly.amountMinor - charge.amountMinor) };
    delete next.charge;
    return next;
}

export function automaticTopupStatus(settings?: LocalAutomaticTopup, now = new Date()): AutomaticTopUpStatus {
    const { enabled, thresholdMinor, amountMinor, dailyCapMinor, monthlyCapMinor } = settings ?? automaticTopupDefaults;
    return {
        enabled, coverRequestedUsage: settings?.coverRequestedUsage === true, coverStorageUploads: settings?.coverStorageUploads === true,
        thresholdMinor, amountMinor, dailyCapMinor, monthlyCapMinor,
        authorization: settings?.issue ? 'action_required' : settings?.enrollment ? 'pending' : settings?.authorization ? 'ready' : undefined,
        paymentPending: Boolean(settings?.charge),
        ...(enabled && settings?.demand && demandAuthorized(settings, settings.demand) && !settings.issue && settings.demand.expiresAt > now ? { funding: {
            kind: settings.demand.kind ?? 'transcription',
            operationId: settings.demand.operationId, requiredAvailableMicros: settings.demand.requiredAvailableMicros,
            expiresAt: settings.demand.expiresAt.toISOString(),
        } } : {}),
    };
}

export function demandAuthorized(settings: Pick<AutomaticTopUpPreferences, 'coverRequestedUsage' | 'coverStorageUploads'>, demand: AutomaticTopupDemandIntent) {
    return demand.kind === 'storage_upload' ? settings.coverStorageUploads === true : settings.coverRequestedUsage === true;
}
