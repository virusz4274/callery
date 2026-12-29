import type { BillingAccountStatus } from '../../src/lib/billing/public-types';
import { MANAGED_LAUNCH_OFFERS, MANAGED_STORAGE_PACKS } from '../../shared/managed-launch-pricing';
import { USAGE_TERMS } from '../../shared/postpaid-terms';

export const packRenewal = '2099-02-12T00:00:00.000Z';
const standard = MANAGED_LAUNCH_OFFERS[0];
const tiers = MANAGED_STORAGE_PACKS.map(pack => ({ ...pack, version: 'fixture-' + pack.key }));
export const archivePack = tiers[0];
export const storagePackBilling = {
    collection: 'ready',
    postpaidOverage: { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 },
        thresholdMinor: USAGE_TERMS.standard.thresholdMinor, unpaidMinor: 0, nextChargeMinor: standard.price * 100,
        baseMinor: standard.price * 100, receipts: [] },
    storageAddons: {
        canManage: true, canSelect: true, baseBytes: standard.storageBytes, effectiveBytes: standard.storageBytes, renewalAt: packRenewal, tiers,
    },
} satisfies BillingAccountStatus;
