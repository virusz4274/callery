import { createHash } from 'node:crypto';
import type { ExecutionPolicySnapshot } from '@/lib/transcription/execution-policy';
import { utcMonthBoundary } from './calendar';
import { storageMilliGiB } from './catalog';
import { localServiceCovers, type LocalBillingAccount } from './local-account';
import { BillingSyncPendingError, PrepaidFundingRequiredError } from './local-usage-errors';
import { assertPostpaidAdmission, PostpaidUsageBlockedError, updatePostpaidUsage, type PostpaidUsage } from './postpaid-usage';
import type { ExternalReference } from './providers/contract';
import { assertWalletAmount, settleWalletReservation, type WalletPrincipalLot, type WalletTotals } from './retail-wallet';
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
    billingMode?: 'metered' | 'postpaid';
    meteringCustomer?: ExternalReference<'customer'>;
    /** Accepted postpaid uploads keep their own window's peak and hold. */
    storageHeldMicros?: number;
    /** Chargeable quantity already earned before an immediate allowance increase. */
    storageQuantityOffset?: number;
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
    storageHeldMicros: number;
    storageHoldPeriodId?: string;
}

interface LocalUsageLedger extends WalletTotals {
    fundingLots: Record<string, WalletPrincipalLot>;
    localUsage?: LocalUsage;
    postpaidUsage?: PostpaidUsage;
    recognizedRevenueMicros: number;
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

export function nextLocalUsageBoundary(contract: LocalBillingAccount, at: Date) {
    const anchor = contract.usageAnchorAt ?? contract.activatedAt;
    const window = localUsageWindow(contract, at < anchor ? anchor : at);
    if (!window) throw new Error('The local usage schedule needs review.');
    return window.start >= at ? window.start : window.end;
}

function dueUsageTariff(contract: LocalBillingAccount, usage: LocalUsage | undefined, window: { id: string; start: Date }) {
    const rollout = contract.usageTariffRollout, change = contract.planChange;
    if (rollout?.state !== 'scheduled' || rollout.sourceOfferVersion !== contract.terms.catalogVersion || window.start < rollout.effectiveAt
        || rollout.effectiveAt.getTime() - rollout.noticedAt.getTime() < localUsageNoticeLeadMs
        || (change && ['submitting', 'scheduled', 'canceling', 'needs_review'].includes(change.state) && change.effectiveAt <= window.start)
        || Object.values(usage?.uploads || {}).some(upload => upload.acceptedPeriodId !== window.id)) return;
    return rollout;
}

export const localUsageNoticeLeadMs = 30 * 86_400_000;

export function localUsageTariffPresentation(contract: LocalBillingAccount, ledger: { localUsage?: LocalUsage } | undefined, at = new Date()) {
    const window = localUsageWindow(contract, at);
    const current = window && ledger?.localUsage?.periods[window.id];
    const due = window && !current ? dueUsageTariff(contract, ledger?.localUsage, window) : undefined;
    const scheduled = contract.usageTariffRollout;
    return {
        tariffs: current ? { storage: current.storage.tariff, transcription: current.transcription.tariff } : due?.tariffs ?? contract.tariffs,
        upcoming: scheduled?.state === 'scheduled' && !due && window ? {
            tariffs: scheduled.tariffs, effectiveAt: scheduled.effectiveAt <= window.start ? window.end : scheduled.effectiveAt,
        } : undefined,
    };
}

function requireFunding(ledger: LocalUsageLedger, required: number, replacedHold = 0) {
    const available = Math.max(0, ledger.prepaidFundedMicros - ledger.prepaidSpentMicros - ledger.prepaidReservedMicros + replacedHold);
    if (required > available) {
        throw new PrepaidFundingRequiredError('Add prepaid usage credit before starting this operation.');
    }
}

export function ensureLocalPeriod(ledger: LocalUsageLedger, contract: LocalBillingAccount, at: Date) {
    const window = localUsageWindow(contract, at);
    if (!window || !localServiceCovers(contract, at)) throw new BillingSyncPendingError('Paid service for this usage window is being confirmed.');
    const usage = ledger.localUsage ??= { periods: {}, audio: {}, uploads: {}, storageHeldMicros: 0 };
    const previous = usage.periods[window.id];
    if (previous) return previous;
    const rollout = contract.terms.usageMeters || contract.terms.postpaid ? undefined : dueUsageTariff(contract, usage, window);
    if (rollout) {
        contract.tariffs = rollout.tariffs;
        contract.usageTariffRollout = { ...rollout, state: 'applied', appliedAt: window.start };
    }
    const { storage, transcription } = contract.tariffs;
    const tier = contract.source === 'lifetime' ? 'lifetime' : 'recurring';
    if (storage.kind !== 'storage' || transcription.kind !== 'transcription' || storage.usageTier !== tier || transcription.usageTier !== tier) {
        throw new Error('The local contract usage rates do not match its entitlement.');
    }
    assertWalletAmount(contract.allowance.storageBytes);
    assertWalletAmount(contract.allowance.transcriptionSeconds);
    return usage.periods[window.id] = {
        ...window, contractId: contract.contractId, allowance: { ...contract.allowance },
        ...(contract.terms.usageMeters ? { billingMode: 'metered', meteringCustomer: contract.customer } as const : {}),
        ...(contract.terms.postpaid ? { billingMode: 'postpaid' as const } : {}),
        includedSeconds: 0, consumedSeconds: 0, storagePeakBytes: 0,
        storage: createUsageAmountAccumulator(storage), transcription: createUsageAmountAccumulator(transcription),
    };
}

export function quoteLocalAudioHold(usage: LocalUsage, period: LocalUsagePeriod, consumedSeconds: number) {
    assertWalletAmount(consumedSeconds);
    const reservedSeconds = Object.values(usage.audio).reduce((sum, row) =>
        sum + (row.periodId === period.id && row.state === 'reserved' ? row.includedSeconds : 0), 0);
    const includedSeconds = Math.min(consumedSeconds, Math.max(0, period.allowance.transcriptionSeconds - period.includedSeconds - reservedSeconds));
    const overage = consumedSeconds - includedSeconds;
    const tariff = period.transcription.tariff;
    const quantity = minimumBillableQuantity(tariff, Math.ceil(overage / 15));
    const heldMicros = period.billingMode === 'metered' ? 0 : quoteUsageQuantity(tariff, quantity).ceilingMicros;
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
        if (period.billingMode === 'postpaid') throw new PostpaidUsageBlockedError('Included transcription allowance is exhausted. Enable postpaid overages to continue.');
        throw new PrepaidFundingRequiredError('Included transcription allowance is exhausted. Enable Pay per usage to continue.');
    }
    if (period.billingMode === 'postpaid') {
        assertPostpaidAdmission(ledger.postpaidUsage, heldMicros, input.acceptedAt);
        if (heldMicros) updatePostpaidUsage(ledger.postpaidUsage!, { reserveDelta: heldMicros, at: input.acceptedAt });
    } else {
        if (period.billingMode !== 'metered') requireFunding(ledger, heldMicros);
        ledger.prepaidReservedMicros += heldMicros;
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
    if (period?.billingMode === 'postpaid') {
        if (reservation.heldMicros) updatePostpaidUsage(ledger.postpaidUsage!, { reserveDelta: -reservation.heldMicros });
    } else ledger.prepaidReservedMicros -= reservation.heldMicros;
    reservation.state = 'released';
}

/** Settle against the accepted period even after a renewal or plan change. */
export function settleLocalAudio(ledger: LocalUsageLedger, id: string, periodId: string, deliveredAt?: Date): LocalAudioSettlement {
    const usage = ledger.localUsage;
    const key = localUsageKey(id);
    const row = usage?.audio[key], period = usage?.periods[periodId];
    if (!row || row.state !== 'reserved' || row.periodId !== periodId || !period) throw new Error('The accepted local audio reservation is unavailable.');
    const bucket = { ...period.transcription };
    const debitMicros = accumulateUsageCharge(bucket, bucket.quantity + row.quantity).debitMicros;
    const chargedMicros = period.billingMode === 'metered' ? 0 : debitMicros;
    if (period.billingMode === 'postpaid') {
        if (!deliveredAt) throw new Error('Postpaid transcription requires its durable delivery timestamp.');
        if (row.heldMicros || chargedMicros) updatePostpaidUsage(ledger.postpaidUsage!, { reserveDelta: -row.heldMicros, accrue: chargedMicros, at: deliveredAt });
    } else if (period.billingMode !== 'metered') {
        settleWalletReservation(ledger, ledger.fundingLots, row.heldMicros, chargedMicros);
        ledger.recognizedRevenueMicros += chargedMicros;
    }
    period.transcription = bucket;
    period.includedSeconds += row.includedSeconds;
    period.consumedSeconds += row.consumedSeconds;
    delete usage!.audio[key];
    return {
        periodId, contractId: period.contractId, chargedMicros, consumedSeconds: row.consumedSeconds, includedSeconds: row.includedSeconds,
        quantity: row.quantity, exactChargeAtoms: quoteUsageQuantity(bucket.tariff, row.quantity).exactAtoms, acceptedAt: row.acceptedAt,
    };
}

export function increaseLocalPeriodAllowance(period: LocalUsagePeriod, allowance: LocalBillingAccount['allowance']) {
    if (allowance.storageBytes < period.allowance.storageBytes || allowance.transcriptionSeconds < period.allowance.transcriptionSeconds) {
        throw new Error('An immediate upgrade cannot reduce included usage.');
    }
    const excessAtPeak = storageMilliGiB(Math.max(0, period.storagePeakBytes - allowance.storageBytes));
    period.storageQuantityOffset = assertWalletAmount(period.storage.quantity - excessAtPeak);
    period.allowance = { ...allowance };
}

function storageQuantity(period: LocalUsagePeriod, bytes: number) {
    return (period.storageQuantityOffset ?? 0) + storageMilliGiB(Math.max(0, bytes - period.allowance.storageBytes));
}

export function quoteLocalStorageHold(ledger: LocalUsageLedger, period: LocalUsagePeriod, storedBytes: number) {
    const usage = ledger.localUsage!;
    const peakBytes = Math.max(period.storagePeakBytes, assertWalletAmount(storedBytes));
    const projectedStock = storedBytes + Object.values(usage.uploads).reduce((sum, row) =>
        sum + (period.billingMode !== 'postpaid' || row.acceptedPeriodId === period.id ? row.bytes : 0), 0);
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
    const usage = ledger.localUsage!;
    const { peakBytes, bucket, chargedMicros, heldMicros } = quoteLocalStorageHold(ledger, period, storedBytes);
    if (period.billingMode === 'postpaid') {
        const reserveDelta = heldMicros - (period.storageHeldMicros ?? 0);
        const newExposure = chargedMicros + reserveDelta;
        if (!settleAcceptedUpload && !assessRetained && newExposure > 0) {
            if (!allowOverage) throw new PostpaidUsageBlockedError('Included storage is exhausted. Enable postpaid overages to continue.');
            assertPostpaidAdmission(ledger.postpaidUsage, newExposure, at);
        }
        if (reserveDelta || chargedMicros) updatePostpaidUsage(ledger.postpaidUsage!, { reserveDelta, accrue: chargedMicros, at });
        period.storageHeldMicros = heldMicros;
        period.storagePeakBytes = peakBytes;
        period.storage = bucket;
        return;
    }
    if (period.billingMode === 'metered') {
        const projected = storedBytes + Object.values(usage.uploads).reduce((sum, row) => sum + row.bytes, 0);
        if (!allowOverage && !settleAcceptedUpload && storageQuantity(period, Math.max(peakBytes, projected)) > period.storage.quantity) {
            throw new PrepaidFundingRequiredError('Included storage is exhausted. Enable Pay per usage to continue.');
        }
        releaseLocalStorageHold(ledger);
        usage.storageHoldPeriodId = period.id;
        period.storagePeakBytes = peakBytes;
        period.storage = bucket;
        return;
    }
    const existingApproval = usage.storageHoldPeriodId === period.id ? usage.storageHeldMicros : 0;
    if (!allowOverage && chargedMicros + heldMicros > existingApproval) {
        throw new PrepaidFundingRequiredError('Included storage is exhausted. Enable prepaid usage to continue.');
    }
    requireFunding(ledger, chargedMicros + heldMicros, usage.storageHeldMicros);
    ledger.prepaidReservedMicros += chargedMicros + heldMicros - usage.storageHeldMicros;
    settleWalletReservation(ledger, ledger.fundingLots, chargedMicros, chargedMicros);
    ledger.recognizedRevenueMicros += chargedMicros;
    usage.storageHeldMicros = heldMicros;
    usage.storageHoldPeriodId = period.id;
    period.storagePeakBytes = peakBytes;
    period.storage = bucket;
}

export function releaseLocalStorageHold(ledger: LocalUsageLedger) {
    if (!ledger.localUsage) return;
    ledger.prepaidReservedMicros -= ledger.localUsage.storageHeldMicros;
    ledger.localUsage.storageHeldMicros = 0;
    delete ledger.localUsage.storageHoldPeriodId;
}

/** Releasing staged bytes cannot need more credit, even after a payment reversal. */
export function reduceLocalStorageHold(ledger: LocalUsageLedger, period: LocalUsagePeriod, storedBytes: number) {
    const usage = ledger.localUsage!;
    const projected = storedBytes + Object.values(usage.uploads).reduce((sum, row) =>
        sum + (period.billingMode !== 'postpaid' || row.acceptedPeriodId === period.id ? row.bytes : 0), 0);
    const needed = quoteUsageQuantity(period.storage.tariff, storageQuantity(period, Math.max(projected, period.storagePeakBytes))).floorMicros - period.storage.grossEarnedMicros;
    if (period.billingMode === 'postpaid') {
        const released = Math.max(0, (period.storageHeldMicros ?? 0) - needed);
        if (released) updatePostpaidUsage(ledger.postpaidUsage!, { reserveDelta: -released });
        period.storageHeldMicros = (period.storageHeldMicros ?? 0) - released;
        return;
    }
    const released = Math.max(0, usage.storageHeldMicros - needed);
    ledger.prepaidReservedMicros -= released;
    usage.storageHeldMicros -= released;
}
