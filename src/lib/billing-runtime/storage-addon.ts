import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { committedStorageBytes } from '@/lib/billing/storage-preview';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from '@/lib/billing/amounts';
import { localServiceCovers, sameExternalReference, type LocalBillingAccount } from '@/lib/billing/local-account';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { BillingSyncPendingError } from '@/lib/billing/local-usage-errors';
import { samePostpaidCycle } from '@/lib/billing/postpaid-usage';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import type { StorageAddonsStatus } from '@/lib/billing/public-types';
import { compareStoragePacks, storageAllowance, type StorageAddonTier } from '@/lib/billing/storage-addon';
import { mutateBillingAccount } from './account-ledger';
import { withBillingLease } from './account-lock';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime, matchesConfiguredDodoScope, type ConfiguredDodoRuntime } from './dodo-config';

function storageAddonAccount(user: User) {
    const account = user.localBilling;
    if (account?.source !== 'subscription' || !account.terms.postpaid || account.terms.interval !== 'month' || !account.paidThrough
        || (account.terms.planKey !== 'standard' && account.terms.planKey !== 'pro')) return;
    return { account, coverage: account.paidThrough };
}

function canManageStorageAddon(user: User, account: LocalBillingAccount, now: Date) {
    const state = user.billingAccount?.postpaidUsage;
    return Boolean(localServiceCovers(account, now) && !account.cancelAtPeriodEnd && !user.disabled
        && !user.softDelete?.isDeleted && !user.teamInvitationPending && !user.billingRecovery && !hasBlockingBillingReview(user.billingReview)
        && state && state.contractId === account.contractId && state.baseMinor === account.terms.price.amountMinor
        && sameExternalReference(state.offer, account.offer) && sameExternalReference(state.customer, account.customer)
        && account.paidThrough && samePostpaidCycle(state.cycle, account.paidThrough)
        && !state.closedAt && !state.revokeRequested && state.pending?.kind !== 'renewal');
}

function tierFits(account: LocalBillingAccount, tier: StorageAddonTier) {
    return Number.isSafeInteger(account.allowance.storageBytes + tier.storageBytes)
        && account.terms.price.amountMinor + tier.amountMinor <= MAX_PAYMENT_PRINCIPAL_MINOR;
}

export function assertArchiveFits(user: User, capacity: number, change: 'pack' | 'plan') {
    const committed = committedStorageBytes(user);
    if (!Number.isSafeInteger(capacity) || capacity < 0) {
        throw new BillingSyncPendingError('Storage usage could not be confirmed. Refresh before changing your storage.');
    }
    if (committed <= capacity) return;
    const amount = capacity % 1024 ** 3 === 0 ? `${capacity / 1024 ** 3} GiB` : `${capacity.toLocaleString('en-US')} bytes`;
    const limit = change === 'pack' ? `This change would leave ${amount} at renewal.` : `This plan includes ${amount}.`;
    throw new PaymentProviderError('unsupported',
        `${limit} Your recordings and pending uploads need more space. Free up space, cancel pending uploads or choose more storage.`);
}

export function storageAddonsStatus(user: User, runtime: ConfiguredDodoRuntime | null, now = new Date()): StorageAddonsStatus | undefined {
    const managed = storageAddonAccount(user);
    if (!managed) return;
    const { account, coverage } = managed;
    const configured = matchesConfiguredDodoScope(runtime, account.customer) ? runtime : null;
    const tiers = (configured?.publication?.storageAddons ?? []).filter(tier => tierFits(account, tier)).sort(compareStoragePacks);
    const active = coverage.storageAddon;
    const scheduled = account.scheduledStorageAddon;
    if (!active && !scheduled && !tiers.length) return;
    const canManage = canManageStorageAddon(user, account, now);
    return {
        canManage, canSelect: canManage && configured?.collectionStatus === 'ready' && tiers.length > 0,
        baseBytes: account.allowance.storageBytes, effectiveBytes: storageAllowance(account), tiers,
        renewalAt: coverage.end.toISOString(),
        ...(active ? { active } : {}),
        ...(scheduled ? { scheduled: { id: scheduled.id, tier: scheduled.tier, effectiveAt: scheduled.effectiveAt.toISOString() } } : {}),
    };
}

export interface StorageAddonChange {
    version: string | null;
    expectedRenewalAt: string;
    expectedChangeId: string | null;
}

export async function scheduleStorageAddon(db: Db, subject: string, request: StorageAddonChange,
    clock = () => new Date(), loadRuntime = loadConfiguredDodoRuntime) {
    const changeId = randomUUID();
    return withBillingLease(db, subject, async (_user, owner) => mutateBillingAccount(subject, async (_ledger, user) => {
        const managed = storageAddonAccount(user);
        if (!managed || !canManageStorageAddon(user, managed.account, clock())) {
            throw new PaymentProviderError('unsupported', 'Storage packs can be changed during an active Standard or Pro billing period.');
        }
        const { account, coverage } = managed;
        const activeVersion = coverage.storageAddon?.version ?? null;
        const scheduled = account.scheduledStorageAddon;
        const desiredVersion = scheduled ? scheduled.tier?.version ?? null : activeVersion;
        const changed = () => new BillingSyncPendingError('Storage billing changed. Refresh before updating your storage pack.');
        if (+coverage.end !== Date.parse(request.expectedRenewalAt)) throw changed();
        if (request.version === desiredVersion) return;
        if ((scheduled?.id ?? null) !== request.expectedChangeId) throw changed();
        const undo = request.version === activeVersion;
        let tier: StorageAddonTier | null = null;
        if (!undo && request.version !== null) {
            const runtime = await loadRuntime(db);
            assertConfiguredDodoScope(runtime, account.customer);
            if (runtime.collectionStatus !== 'ready') throw new PaymentProviderError('unsupported', 'New storage pack purchases are paused.');
            const published = runtime.publication?.storageAddons?.find(item => item.version === request.version && tierFits(account, item));
            if (!published) throw changed();
            tier = published;
        }
        if (clock() >= coverage.end) throw changed();
        const nextCapacity = account.allowance.storageBytes + (tier?.storageBytes ?? 0);
        if (!undo && nextCapacity < storageAllowance(account)) assertArchiveFits(user, nextCapacity, 'pack');
        if (undo) delete account.scheduledStorageAddon;
        else account.scheduledStorageAddon = { id: changeId, effectiveAt: coverage.end, tier };
    }, db, owner));
}
