import { FOUNDER_STORAGE_MAX_MINOR, STORAGE_OVERFLOW_BYTES } from '../../../shared/postpaid-terms';
import { createHash } from 'node:crypto';
import type { ExecutionPolicySnapshot } from '@/lib/transcription/execution-policy';
import { utcMonthBoundary } from './calendar';
import { storageMilliGiB, MICROS_PER_CENT } from './catalog';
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
    /** Final receipts share fractional-micro carry. In-flight amounts live on their delivery. */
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
    /** Keep the accepted quote above immutable, including across interrupted acceptance. */
    remainingHold?: { includedSeconds: number; heldMicros: number };
    /** Durable delivery, awaiting the outcome of another job's included hold. */
    delivery?: LocalAudioSettlement;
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
    id: string;
    periodId: string;
    localContractId: string;
    chargedMicros: number;
    consumedSeconds: number;
    includedSeconds: number;
    quantity: number;
    exactChargeAtoms: string;
    acceptedAt: Date;
    deliveredAt: Date;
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
    const pending = Object.values(usage.audio).reduce((sum, row) =>
        sum + (row.periodId === period.id && row.state === 'reserved' && !row.delivery
            ? (row.remainingHold ?? row).includedSeconds : 0), 0);
    return Math.min(pending, period.allowance.transcriptionSeconds - period.includedSeconds);
}

function audioQuantity(period: LocalUsagePeriod, overageSeconds: number) {
    return minimumBillableQuantity(period.transcription.tariff, Math.ceil(overageSeconds / 15));
}

export function quoteLocalAudioHold(usage: LocalUsage, period: LocalUsagePeriod, consumedSeconds: number) {
    assertBillingQuantity(consumedSeconds);
    const available = period.allowance.transcriptionSeconds - period.includedSeconds - reservedIncludedSeconds(usage, period);
    const includedSeconds = Math.min(consumedSeconds, available);
    const quantity = audioQuantity(period, consumedSeconds - includedSeconds);
    const heldMicros = quoteUsageQuantity(period.transcription.tariff, quantity).ceilingMicros;
    return { includedSeconds, quantity, heldMicros };
}

/** Charges and open holds belong to the original service month, even after payment. */
export function monthlyUsageMicros(usage: LocalUsage, period: LocalUsagePeriod) {
    let total = period.storage.grossEarnedMicros + (period.storageHeldMicros ?? 0) + period.transcription.grossEarnedMicros;
    for (const row of Object.values(usage.audio)) {
        if (row.periodId !== period.id || row.state !== 'reserved') continue;
        total += (row.remainingHold ?? row).heldMicros + (row.delivery?.chargedMicros ?? 0);
    }
    return assertBillingQuantity(total);
}

function checkBudget(ledger: LocalUsageLedger, period: LocalUsagePeriod, delta: number, limitMinor?: number) {
    if (!limitMinor || !Number.isSafeInteger(limitMinor * MICROS_PER_CENT)
        || delta > limitMinor * MICROS_PER_CENT - monthlyUsageMicros(ledger.localUsage!, period)) {
        throw new PostpaidUsageBlockedError('This would exceed your monthly spending limit. Change the limit in Billing or choose less work.');
    }
}

/** A retail hold covers a successful delivery. Include pending jobs in the resource calculation. */
export function reserveLocalAudio(ledger: LocalUsageLedger, period: LocalUsagePeriod, input: {
    id: string; consumedSeconds: number; acceptedAt: Date; executionPolicy: ExecutionPolicySnapshot; allowOverage: boolean; monthlyLimitMinor: number;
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
        checkBudget(ledger, period, heldMicros, input.monthlyLimitMinor);
        assertPostpaidAdmission(postpaid, heldMicros, input.acceptedAt);
        updatePostpaidUsage(postpaid, { reserveDelta: heldMicros, at: input.acceptedAt });
    }
    return usage.audio[key] = {
        id: input.id, periodId: period.id, consumedSeconds: input.consumedSeconds, acceptedAt: input.acceptedAt,
        includedSeconds, quantity, heldMicros, executionPolicy: input.executionPolicy, state: 'reserved',
    };
}

export function releaseLocalAudio(ledger: LocalUsageLedger, id: string): LocalAudioSettlement[] {
    const reservation = ledger.localUsage?.audio[localUsageKey(id)];
    if (!reservation || reservation.state !== 'reserved' || reservation.delivery) return [];
    const period = ledger.localUsage?.periods[reservation.periodId];
    if (!period) throw new Error('The accepted local usage period is unavailable.');
    const hold = reservation.remainingHold ?? reservation;
    if (hold.heldMicros) updatePostpaidUsage(usageForPeriod(ledger, period), { reserveDelta: -hold.heldMicros });
    reservation.state = 'released';
    return reconcileAudio(ledger, period, hold.includedSeconds, 0);
}

/** Settle against the accepted period even after a renewal or plan change. */
export function settleLocalAudio(ledger: LocalUsageLedger, id: string, periodId: string, deliveredAt?: Date): LocalAudioSettlement[] {
    const usage = ledger.localUsage;
    const key = localUsageKey(id);
    const row = usage?.audio[key], period = usage?.periods[periodId];
    if (!usage || !row || row.state !== 'reserved' || row.periodId !== periodId || !period) throw new Error('The accepted local audio reservation is unavailable.');
    if (row.delivery) return [];
    if (!deliveredAt || !Number.isFinite(+deliveredAt)) throw new Error('Postpaid transcription requires its durable delivery timestamp.');
    const available = period.allowance.transcriptionSeconds - period.includedSeconds;
    const free = available - reservedIncludedSeconds(usage, period);
    const included = Math.min(row.consumedSeconds, available);
    period.includedSeconds += included;
    period.consumedSeconds += row.consumedSeconds;
    row.delivery = {
        id, periodId, localContractId: period.contractId, consumedSeconds: row.consumedSeconds,
        includedSeconds: row.consumedSeconds, acceptedAt: row.acceptedAt, deliveredAt,
        chargedMicros: 0, quantity: 0, exactChargeAtoms: '0',
    };
    return reconcileAudio(ledger, period, free, row.consumedSeconds - included, row);
}

function audioTransferOrder(usage: LocalUsage, period: LocalUsagePeriod, latest?: LocalAudioReservation) {
    // Charge a new delivery against its own quote first. Give freed time to delivered work before pending jobs.
    const rows = latest ? [latest] : [];
    const pending: LocalAudioReservation[] = [];
    for (const row of Object.values(usage.audio)) {
        if (row === latest || row.periodId !== period.id || row.state !== 'reserved') continue;
        if (row.delivery) rows.push(row);
        else pending.push(row);
    }
    rows.push(...pending);
    if (period.allowance.transcriptionSeconds % 15) {
        // A custom allowance can end part-way through a block. Transfer whole blocks first
        // so that splitting the allowance across jobs cannot round up the same block twice.
        const rank = (row: LocalAudioReservation) => {
            const guaranteed = (row.remainingHold ?? row).includedSeconds;
            const covered = row.delivery?.includedSeconds ?? row.consumedSeconds;
            if ((covered - guaranteed) % 15 === 0) return 0;
            return guaranteed % 15 ? 1 : 2;
        };
        rows.sort((left, right) => rank(left) - rank(right));
    }
    return rows;
}

function accrueDelivery(period: LocalUsagePeriod, delivery: LocalAudioSettlement, final: boolean) {
    const bucket = period.transcription;
    const quantity = audioQuantity(period, delivery.consumedSeconds - delivery.includedSeconds);
    const quote = quoteUsageQuantity(bucket.tariff, quantity);
    // Draw from the shared fractional carry only once per recording. Splitting
    // a receipt across callbacks must never charge more than its quoted ceiling.
    const charged = final ? accumulateUsageCharge(bucket, bucket.quantity + quantity).debitMicros : quote.floorMicros;
    const accrue = charged - delivery.chargedMicros;
    delivery.quantity = quantity;
    delivery.chargedMicros = charged;
    delivery.exactChargeAtoms = quote.exactAtoms;
    return accrue;
}

/**
 * An included reservation guarantees a price, but only delivery consumes time. If a later
 * job finishes first, keep its possible overage on hold. Release of the earlier job
 * makes that time permanently included. Success can make it billable, up to the later
 * job's accepted quote. Never reopen a finalized receipt.
 */
function reconcileAudio(ledger: LocalUsageLedger, period: LocalUsagePeriod, free: number, overage: number,
    latest?: LocalAudioReservation) {
    const usage = ledger.localUsage!;
    const finalized: LocalAudioSettlement[] = [];
    for (const row of audioTransferOrder(usage, period, latest)) {
        if (row !== latest && !free && !overage) continue;
        const hold = row.remainingHold ?? row;
        const delivery = row.delivery;
        const covered = delivery?.includedSeconds ?? row.consumedSeconds;
        const grant = Math.min(free, covered - hold.includedSeconds);
        const includedSeconds = hold.includedSeconds + grant;
        free -= grant;
        const bill = delivery ? Math.min(overage, covered - includedSeconds) : 0;
        overage -= bill;
        if (row !== latest && !grant && !bill) continue;

        let accrue = 0;
        const maximum = audioQuantity(period, row.consumedSeconds - includedSeconds);
        let heldMicros = quoteUsageQuantity(period.transcription.tariff, maximum).ceilingMicros;
        if (delivery) {
            delivery.includedSeconds -= bill;
            const final = delivery.includedSeconds === includedSeconds;
            accrue = accrueDelivery(period, delivery, final);
            heldMicros = final ? 0 : heldMicros - delivery.chargedMicros;
            if (final) {
                finalized.push(delivery);
                delete usage.audio[localUsageKey(row.id)];
            }
        }
        const reserveDelta = heldMicros - hold.heldMicros;
        if (reserveDelta || accrue) {
            updatePostpaidUsage(usageForPeriod(ledger, period), { reserveDelta, accrue, at: latest?.delivery?.deliveredAt });
        }
        row.remainingHold = { includedSeconds, heldMicros };
    }
    if (overage) throw new Error('Delivered transcription exceeds the accepted reservations.');
    return finalized;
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
    return { peakBytes, projectedStock, bucket, chargedMicros, heldMicros };
}

/** A single hold funds the largest possible retained-storage peak across concurrent uploads. */
export function syncLocalStorage(ledger: LocalUsageLedger, period: LocalUsagePeriod, storedBytes: number, allowOverage: boolean,
    settleAcceptedUpload = false, at = new Date(), monthlyLimitMinor?: number) {
    const { peakBytes, projectedStock, bucket, chargedMicros, heldMicros } = quoteLocalStorageHold(ledger, period, storedBytes);
    const reserveDelta = heldMicros - (period.storageHeldMicros ?? 0);
    const newExposure = chargedMicros + reserveDelta;
    if (!settleAcceptedUpload && ledger.postpaidUsage && ledger.postpaidUsage.usagePlan !== 'lifetime'
        && projectedStock > period.allowance.storageBytes + STORAGE_OVERFLOW_BYTES) {
        throw new PostpaidUsageBlockedError('Extra storage is limited to 20 GiB. Select a larger storage pack or reduce your upload.');
    }
    if (!settleAcceptedUpload && ledger.postpaidUsage?.usagePlan === 'lifetime'
        && bucket.grossEarnedMicros + heldMicros > FOUNDER_STORAGE_MAX_MINOR * MICROS_PER_CENT) {
        throw new PostpaidUsageBlockedError('This archive would exceed the monthly Founder storage limit. Reduce your upload or free up space.');
    }
    if (!settleAcceptedUpload && newExposure > 0) {
        if (!allowOverage) throw new PostpaidUsageBlockedError('Included storage is exhausted. Enable postpaid overages to continue.');
        checkBudget(ledger, period, newExposure, monthlyLimitMinor);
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
