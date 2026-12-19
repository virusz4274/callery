import { createHash } from 'node:crypto';
import type { ExecutionPolicySnapshot } from '@/lib/transcription/execution-policy';
import { utcMonthBoundary } from './calendar';
import { storageMilliGiB } from './catalog';
import { localServiceCovers, type LocalBillingAccount } from './local-account';
import { BillingSyncPendingError } from './local-usage-errors';
import { assertPostpaidAdmission, PostpaidUsageBlockedError, updatePostpaidUsage, type PostpaidUsage } from './postpaid-usage';
import { assertBillingQuantity } from './amounts';
import { storageAllowance } from './storage-addon';
import {
    accumulateUsageCharge, createUsageAmountAccumulator, minimumBillableQuantity, quoteUsageQuantity,
    type UsageAmountAccumulator,
} from './usage-tariff';

export interface LocalUsagePeriod {
    id: string;
    contractId: string;
    start: Date;
    end: Date;
    allowance: LocalBillingAccount['allowance'];
    includedSeconds: number;
    consumedSeconds: number;
    storagePeakBytes: number;
    /** Accepted postpaid uploads keep their own window's peak and hold. */
    storageHeldMicros?: number;
    storage: UsageAmountAccumulator;
    transcription: UsageAmountAccumulator;
}

export interface LocalAudioReservation {
    id: string;
    periodId: string;
    acceptedAt: Date;
    consumedSeconds: number;
    includedSeconds: number;
    quantity: number;
    heldMicros: number;
    executionPolicy: ExecutionPolicySnapshot;
    state: 'reserved' | 'released';
}

export interface LocalUsage {
    periods: Record<string, LocalUsagePeriod>;
    audio: Record<string, LocalAudioReservation>;
    uploads: Record<string, { bytes: number; acceptedPeriodId: string }>;
}

interface LocalUsageLedger {
    localUsage?: LocalUsage;
    postpaidUsage?: PostpaidUsage;
}

function usageForPeriod(ledger: LocalUsageLedger, period: LocalUsagePeriod) {
    const usage = ledger.postpaidUsage;
    if (!usage || usage.contractId !== period.contractId) throw new Error('The usage period has no matching postpaid contract.');
    return usage;
}

export interface LocalAudioSettlement {
    periodId: string;
    contractId: string;
    chargedMicros: number;
    consumedSeconds: number;
    includedSeconds: number;
    quantity: number;
    exactChargeAtoms: string;
    acceptedAt: Date;
}

export const localUsageKey = (id: string) => createHash('sha256').update(id).digest('hex');

export function localUsageWindow(contract: LocalBillingAccount, at: Date) {
    const anchor = contract.usageAnchorAt && at >= contract.usageAnchorAt ? contract.usageAnchorAt : contract.activatedAt;
    if (!Number.isFinite(at.getTime()) || !Number.isFinite(anchor.getTime()) || at < anchor) return undefined;
    let offset = (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + at.getUTCMonth() - anchor.getUTCMonth();
    if (at < utcMonthBoundary(anchor, offset)) offset--;
    const start = utcMonthBoundary(anchor, offset), end = utcMonthBoundary(anchor, offset + 1);
    return { id: localUsageKey(`local-v1:${contract.contractId}:${start.toISOString()}`), start, end };
}

export function currentLocalUsagePeriod(ledger: { localUsage?: LocalUsage } | undefined, contract: LocalBillingAccount, at = new Date()) {
    const window = localUsageWindow(contract, at);
    return window && ledger?.localUsage?.periods[window.id];
}

export function ensureLocalPeriod(ledger: LocalUsageLedger, contract: LocalBillingAccount, at: Date) {
    const window = localUsageWindow(contract, at);
    if (!window || !localServiceCovers(contract, at)) throw new BillingSyncPendingError('Paid service for this usage window is being confirmed.');
    const usage = ledger.localUsage ??= { periods: {}, audio: {}, uploads: {} };
    const previous = usage.periods[window.id];
    if (previous) return previous;
    const { storage, transcription } = contract.tariffs;
    const tier = contract.source === 'lifetime' ? 'lifetime' : 'recurring';
    if (storage.kind !== 'storage' || transcription.kind !== 'transcription' || storage.usageTier !== tier || transcription.usageTier !== tier) {
        throw new Error('The local contract usage rates do not match its entitlement.');
    }
    const storageBytes = storageAllowance(contract);
    assertBillingQuantity(contract.allowance.transcriptionSeconds);
    return usage.periods[window.id] = {
        ...window, contractId: contract.contractId, allowance: { ...contract.allowance, storageBytes },
        includedSeconds: 0, consumedSeconds: 0, storagePeakBytes: 0,
        storage: createUsageAmountAccumulator(storage), transcription: createUsageAmountAccumulator(transcription),
    };
}

export function reservedIncludedSeconds(usage: LocalUsage, period: LocalUsagePeriod) {
    return Object.values(usage.audio).reduce((sum, row) =>
        sum + (row.periodId === period.id && row.state === 'reserved' ? row.includedSeconds : 0), 0);
}

export function quoteLocalAudioHold(usage: LocalUsage, period: LocalUsagePeriod, consumedSeconds: number, alreadyHeld = 0) {
    assertBillingQuantity(consumedSeconds);
    const available = period.allowance.transcriptionSeconds - period.includedSeconds - reservedIncludedSeconds(usage, period);
    const includedSeconds = Math.min(consumedSeconds, alreadyHeld + Math.max(0, available));
    const overage = consumedSeconds - includedSeconds;
    const tariff = period.transcription.tariff;
    const quantity = minimumBillableQuantity(tariff, Math.ceil(overage / 15));
    const heldMicros = quoteUsageQuantity(tariff, quantity).ceilingMicros;
    return { includedSeconds, quantity, heldMicros };
}

/** A retail hold covers a successful delivery. Include pending jobs in the resource calculation. */
export function reserveLocalAudio(ledger: LocalUsageLedger, period: LocalUsagePeriod, input: {
    id: string; consumedSeconds: number; acceptedAt: Date; executionPolicy: ExecutionPolicySnapshot; allowOverage: boolean;
}) {
    const usage = ledger.localUsage!;
    const key = localUsageKey(input.id);
    if (usage.audio[key]) throw new Error('The original audio reservation must be resumed.');
    const { includedSeconds, quantity, heldMicros } = quoteLocalAudioHold(usage, period, input.consumedSeconds);
    if (includedSeconds < input.consumedSeconds && !input.allowOverage) {
        throw new PostpaidUsageBlockedError('Included transcription allowance is exhausted. Enable postpaid overages to continue.');
    }
    if (heldMicros) {
        const postpaid = usageForPeriod(ledger, period);
        assertPostpaidAdmission(postpaid, heldMicros, input.acceptedAt);
        updatePostpaidUsage(postpaid, { reserveDelta: heldMicros, at: input.acceptedAt });
    }
    return usage.audio[key] = {
        id: input.id, periodId: period.id, consumedSeconds: input.consumedSeconds, acceptedAt: input.acceptedAt,
        includedSeconds, quantity, heldMicros, executionPolicy: input.executionPolicy, state: 'reserved',
    };
}

export function releaseLocalAudio(ledger: LocalUsageLedger, id: string) {
    const reservation = ledger.localUsage?.audio[localUsageKey(id)];
    if (!reservation || reservation.state !== 'reserved') return;
    const period = ledger.localUsage?.periods[reservation.periodId];
    if (!period) throw new Error('The accepted local usage period is unavailable.');
    if (reservation.heldMicros) updatePostpaidUsage(usageForPeriod(ledger, period), { reserveDelta: -reservation.heldMicros });
    reservation.state = 'released';
}

/** Settle against the accepted period even after a renewal or plan change. */
export function settleLocalAudio(ledger: LocalUsageLedger, id: string, periodId: string, deliveredAt?: Date): LocalAudioSettlement {
    const usage = ledger.localUsage;
    const key = localUsageKey(id);
    const row = usage?.audio[key], period = usage?.periods[periodId];
    if (!row || row.state !== 'reserved' || row.periodId !== periodId || !period) throw new Error('The accepted local audio reservation is unavailable.');
    const bucket = { ...period.transcription };
    // Honor every existing hold, but use quota freed by other jobs before charging overage.
    const { includedSeconds, quantity } = quoteLocalAudioHold(usage!, period, row.consumedSeconds, row.includedSeconds);
    const chargedMicros = accumulateUsageCharge(bucket, bucket.quantity + quantity).debitMicros;
    if (!deliveredAt) throw new Error('Postpaid transcription requires its durable delivery timestamp.');
    if (row.heldMicros || chargedMicros) {
        updatePostpaidUsage(usageForPeriod(ledger, period), { reserveDelta: -row.heldMicros, accrue: chargedMicros, at: deliveredAt });
    }
    period.transcription = bucket;
    period.includedSeconds += includedSeconds;
    period.consumedSeconds += row.consumedSeconds;
    delete usage!.audio[key];
    return {
        periodId, contractId: period.contractId, chargedMicros, consumedSeconds: row.consumedSeconds, includedSeconds,
        quantity, exactChargeAtoms: quoteUsageQuantity(bucket.tariff, quantity).exactAtoms, acceptedAt: row.acceptedAt,
    };
}

function storageQuantity(period: LocalUsagePeriod, bytes: number) {
    return storageMilliGiB(Math.max(0, bytes - period.allowance.storageBytes));
}

export function quoteLocalStorageHold(ledger: LocalUsageLedger, period: LocalUsagePeriod, storedBytes: number) {
    const usage = ledger.localUsage!;
    const peakBytes = Math.max(period.storagePeakBytes, assertBillingQuantity(storedBytes));
    const projectedStock = storedBytes + Object.values(usage.uploads).reduce((sum, row) =>
        sum + (row.acceptedPeriodId === period.id ? row.bytes : 0), 0);
    const actual = storageQuantity(period, peakBytes);
    const projected = storageQuantity(period, Math.max(peakBytes, projectedStock));
    const bucket = { ...period.storage };
    const chargedMicros = accumulateUsageCharge(bucket, actual).debitMicros;
    const heldMicros = quoteUsageQuantity(bucket.tariff, projected).floorMicros - bucket.grossEarnedMicros;
    return { peakBytes, bucket, chargedMicros, heldMicros };
}

/** A single hold funds the largest possible retained-storage peak across concurrent uploads. */
export function syncLocalStorage(ledger: LocalUsageLedger, period: LocalUsagePeriod, storedBytes: number, allowOverage: boolean,
    settleAcceptedUpload = false, assessRetained = false, at = new Date()) {
    const { peakBytes, bucket, chargedMicros, heldMicros } = quoteLocalStorageHold(ledger, period, storedBytes);
    const reserveDelta = heldMicros - (period.storageHeldMicros ?? 0);
    const newExposure = chargedMicros + reserveDelta;
    if (!settleAcceptedUpload && !assessRetained && newExposure > 0) {
        if (!allowOverage) throw new PostpaidUsageBlockedError('Included storage is exhausted. Enable postpaid overages to continue.');
        assertPostpaidAdmission(usageForPeriod(ledger, period), newExposure, at);
    }
    if (reserveDelta || chargedMicros) {
        updatePostpaidUsage(usageForPeriod(ledger, period), { reserveDelta, accrue: chargedMicros, at });
    }
    period.storageHeldMicros = heldMicros;
    period.storagePeakBytes = peakBytes;
    period.storage = bucket;
}

/** Releasing staged bytes cannot need more credit, even after a payment reversal. */
export function reduceLocalStorageHold(ledger: LocalUsageLedger, period: LocalUsagePeriod, storedBytes: number) {
    const usage = ledger.localUsage!;
    const projected = storedBytes + Object.values(usage.uploads).reduce((sum, row) =>
        sum + (row.acceptedPeriodId === period.id ? row.bytes : 0), 0);
    const needed = quoteUsageQuantity(period.storage.tariff, storageQuantity(period, Math.max(projected, period.storagePeakBytes))).floorMicros - period.storage.grossEarnedMicros;
    const heldMicros = period.storageHeldMicros ?? 0;
    const released = Math.max(0, heldMicros - needed);
    if (released) updatePostpaidUsage(usageForPeriod(ledger, period), { reserveDelta: -released });
    period.storageHeldMicros = heldMicros - released;
}
