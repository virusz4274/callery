import { POSTPAID_MINIMUM_MINOR, USAGE_TERMS, type UsagePlan } from '../../../shared/postpaid-terms';
import { utcMonthBoundary } from './calendar';
import { MICROS_PER_CENT } from './catalog';
import { sameExternalReference } from './local-account';
import { assertProviderReference, type ExternalReference, type PaymentSnapshot, type PostpaidAuthorizationSnapshot } from './providers/contract';
import { assertBillingQuantity } from './amounts';
import type { StorageAddonTier } from './storage-addon';

export type PostpaidCycle = { start: Date; end: Date };

interface PostpaidOwner {
    contractId: string;
    customer: ExternalReference<'customer'>;
    offer: ExternalReference<'offer'>;
    authorization: ExternalReference<'authorization'>;
    purchaseOperationId: string;
}

export interface PostpaidChargeQuote {
    kind: 'threshold' | 'renewal' | 'final';
    cycle: PostpaidCycle;
    nextCycle?: PostpaidCycle;
    amountMinor: number;
    baseMinor: number;
    usageMinor: number;
    storageAddon?: StorageAddonTier;
    storageAddonChangeId?: string;
}

export interface PostpaidCharge extends PostpaidOwner, PostpaidChargeQuote {
    operationId: string;
    startedAt: Date;
    payment?: ExternalReference<'payment'>;
    retryable?: true;
    retryOf?: string;
    reversalEvidence?: ExternalReference<'refund' | 'dispute'>[];
}

export interface PostpaidReceipt extends PostpaidCharge {
    payment: ExternalReference<'payment'>;
    paidAt: Date;
    grossMinor: number;
    reversal?: Exclude<PaymentSnapshot['reversals'], 'none'>;
    restored?: true;
}

export interface PostpaidUsage extends PostpaidOwner {
    usagePlan: UsagePlan;
    baseMinor: number;
    anchorAt: Date;
    cycle: PostpaidCycle;
    outstandingMicros: number;
    reservedMicros: number;
    nextCheckAt: Date;
    issue?: 'payment_failed' | 'payment_unverified' | 'payment_reversed' | 'authorization_unavailable' | 'billing_cycle_unverified';
    paymentConflict?: { operationId: string; payment: ExternalReference<'payment'>; observedAt: Date };
    pending?: PostpaidCharge;
    failedAttempts?: Record<string, PostpaidCharge & { payment: ExternalReference<'payment'>; conflictingEvidence?: true }>;
    receipts?: Record<string, PostpaidReceipt>;
    pausedService?: true;
    revokeRequested?: true;
    closedAt?: Date;
    finalWriteOff?: { micros: number; at: Date };
}

export class PostpaidUsageBlockedError extends Error {
    readonly code = 'postpaid_usage_blocked';
}

export function validUsagePlan({ usagePlan, baseMinor }: Pick<PostpaidUsage, 'usagePlan' | 'baseMinor'>) {
    return typeof usagePlan === 'string' && Object.hasOwn(USAGE_TERMS, usagePlan) && Number.isSafeInteger(baseMinor)
        && (usagePlan === 'lifetime' ? baseMinor === 0 : baseMinor >= POSTPAID_MINIMUM_MINOR);
}

export function createPostpaidUsage(input: PostpaidOwner & { baseMinor: number; cycle: PostpaidCycle; usagePlan: UsagePlan }): PostpaidUsage {
    const { baseMinor, usagePlan, customer, authorization, offer, contractId, purchaseOperationId, cycle } = input;
    assertProviderReference(customer, 'customer', customer);
    assertProviderReference(customer, 'offer', offer);
    assertProviderReference(customer, 'authorization', authorization);
    assertBillingQuantity(baseMinor * MICROS_PER_CENT);
    if (!validUsagePlan(input) || customer.provider !== 'dodo' || !contractId || !purchaseOperationId
        || !Number.isFinite(+cycle.start) || +utcMonthBoundary(cycle.start, 1) !== +cycle.end) {
        throw new Error('Invalid postpaid collection terms.');
    }
    return { contractId, customer, offer, authorization, purchaseOperationId, baseMinor, usagePlan, anchorAt: cycle.start, cycle,
        outstandingMicros: 0, reservedMicros: 0, nextCheckAt: cycle.end };
}

export function postpaidUsageCovers(state: PostpaidUsage | undefined, at = new Date()) {
    return Boolean(state && validUsagePlan(state) && !state.closedAt && !state.pausedService && state.cycle.start <= at && at < state.cycle.end);
}

export function collectionThreshold(state: PostpaidUsage) {
    return USAGE_TERMS[state.usagePlan].thresholdMinor;
}

/** A job may cross the trigger, but it must fit in full before we spend supplier money. */
export function assertPostpaidAdmission(state: PostpaidUsage | undefined, deltaMicros: number, at = new Date()) {
    if (!Number.isSafeInteger(deltaMicros)) throw new Error('Invalid postpaid admission amount.');
    if (deltaMicros <= 0) return;
    if (!state || state.pending || state.issue || state.paymentConflict || state.revokeRequested || !postpaidUsageCovers(state, at)
        || state.outstandingMicros + state.reservedMicros >= collectionThreshold(state) * MICROS_PER_CENT) {
        throw new PostpaidUsageBlockedError('Extra usage is paused while billing is confirmed.');
    }
    const ceiling = USAGE_TERMS[state.usagePlan].ceilingMinor;
    if (deltaMicros > ceiling * MICROS_PER_CENT - state.outstandingMicros - state.reservedMicros) {
        throw new PostpaidUsageBlockedError('This would exceed the unpaid usage limit. Choose a smaller batch or wait for payment.');
    }
}

/** Update the accepted hold and the actual usage together under the account revision. */
export function updatePostpaidUsage(state: PostpaidUsage, { reserveDelta = 0, accrue = 0, at = new Date() }: {
    reserveDelta?: number; accrue?: number; at?: Date;
}) {
    if (!Number.isSafeInteger(reserveDelta) || !Number.isFinite(+at)) throw new Error('Invalid postpaid usage adjustment.');
    const reserved = assertBillingQuantity(state.reservedMicros + reserveDelta);
    const outstanding = assertBillingQuantity(state.outstandingMicros + assertBillingQuantity(accrue));
    if (state.closedAt && (reserveDelta || accrue)) throw new Error('The postpaid account is already financially closed.');
    state.reservedMicros = reserved;
    state.outstandingMicros = outstanding;
    if (outstanding >= collectionThreshold(state) * MICROS_PER_CENT && at < state.nextCheckAt) state.nextCheckAt = at;
}

export function samePostpaidCycle(left: PostpaidCycle, right: PostpaidCycle) {
    return +left.start === +right.start && +left.end === +right.end;
}

export function nextPostpaidCycle(state: PostpaidUsage): PostpaidCycle | undefined {
    const start = state.cycle.end;
    const months = (start.getUTCFullYear() - state.anchorAt.getUTCFullYear()) * 12 + start.getUTCMonth() - state.anchorAt.getUTCMonth();
    if (months < 1 || +utcMonthBoundary(state.anchorAt, months) !== +start) return;
    return { start, end: utcMonthBoundary(state.anchorAt, months + 1) };
}

export function matchesPostpaidOwner(state: PostpaidOwner, owner: PostpaidOwner) {
    return state.contractId === owner.contractId && state.purchaseOperationId === owner.purchaseOperationId
        && sameExternalReference(state.customer, owner.customer) && sameExternalReference(state.offer, owner.offer)
        && sameExternalReference(state.authorization, owner.authorization);
}

export function matchesPostpaidAuthorization(remote: PostpaidAuthorizationSnapshot,
    expected: Pick<PostpaidOwner, 'authorization' | 'customer' | 'offer' | 'purchaseOperationId'>) {
    return sameExternalReference(remote.authorization, expected.authorization)
        && sameExternalReference(remote.customer, expected.customer) && sameExternalReference(remote.offer, expected.offer)
        && remote.operationId === expected.purchaseOperationId;
}
