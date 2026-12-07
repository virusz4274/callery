import type { BillingAccountStatus } from '../../src/lib/billing/public-types';

export const packRenewal = '2099-02-12T00:00:00.000Z';
export const archivePack = { key: 'archive', version: 'fixture-archive', name: 'Archive', storageBytes: 10 * 1024 ** 3, amountMinor: 400 };
export const storagePackBilling = {
    collection: 'ready',
    storageAddons: {
        canManage: true, canSelect: true, baseBytes: 2 * 1024 ** 3, effectiveBytes: 2 * 1024 ** 3, renewalAt: packRenewal,
        tiers: [archivePack, { key: 'archive-plus', version: 'fixture-archive-plus', name: 'Archive Plus', storageBytes: 25 * 1024 ** 3, amountMinor: 700 }],
    },
} satisfies BillingAccountStatus;
