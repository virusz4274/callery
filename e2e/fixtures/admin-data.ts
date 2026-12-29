import type { AnnouncementResponse, PlanResponse, UserResponse } from '../../src/lib/db/types';
import { MANAGED_LAUNCH_OFFERS, MANAGED_STORAGE_PACKS } from '../../shared/managed-launch-pricing';

// Keep the browser fixture independent of the server-only publication module.
export const adminOfferDraft = {
    offers: MANAGED_LAUNCH_OFFERS.map(({ key, name, description, features, interval, price, storageBytes, weightedMinutes, tariff }) => ({
        key, name, description, features, interval: interval === 'monthly' ? 'month' : 'lifetime',
        amountMinor: price * 100, storageBytes, weightedSeconds: weightedMinutes * 60, postpaid: true,
        storageCentsPerMilliGiB: String(Number((tariff.storageGiB / 10).toFixed(12))),
        transcriptionCentsPerWeightedBlock: String(Number((tariff.weightedMinute * 25).toFixed(12))),
        ...(key === 'lifetime' ? { lifetimeUsageProductId: '' } : {}),
    })),
    bindings: MANAGED_LAUNCH_OFFERS.map(({ key }) => ({ key, productId: '' })),
    storageAddons: MANAGED_STORAGE_PACKS,
};

export const adminProfile: UserResponse = {
    id: 'aaaaaaaaaaaaaaaaaaaaaaaa', name: 'Admin Fixture', email: 'admin@example.test', firstName: 'Admin', lastName: 'Fixture',
    phoneNumber: '', role: 'admin', timezone: 'UTC', planKey: 'standard', planName: 'Standard', createdAt: '2026-01-01T00:00:00Z',
    storageUsed: 1.25 * 1024 ** 3, storageAllocation: 2.5 * 1024 ** 3, transcriptionUsed: 90, transcriptionAllocation: 600.5,
    notificationSettings: { activityDigest: 'off' }, storageSettings: { deletionPolicy: 'never' },
    transcriptionSettings: { autoTranscribe: false }, billingSettings: { usage: { storage: false, transcription: false, monthlyLimitMinor: 0 } }, totalRecordings: 0,
    googleSync: { status: 'completed', hasRefreshToken: false },
};
export const adminUsers: UserResponse[] = Array.from({ length: 25 }, (_, i) => ({
    ...adminProfile, id: i.toString(16).padStart(24, '0'), role: i === 0 ? 'admin' : 'user',
    name: i === 0 ? 'Alexandria Catherine Montgomery With A Very Long Administrator Name' : `User ${String(i).padStart(2, '0')}`,
    email: i === 0 ? 'long.email.address.for.the.administrator@example.test' : `user${i}@example.test`,
    storageAllocation: i === 1 ? 0 : adminProfile.storageAllocation,
    transcriptionAllocation: i === 1 ? 0 : adminProfile.transcriptionAllocation,
    disabled: i === 2,
}));
export const adminPlans: PlanResponse[] = [{
    id: 'bbbbbbbbbbbbbbbbbbbbbbbb', key: 'standard', name: 'Standard', price: 0, currency: 'USD', interval: 'monthly',
    features: [], isActive: false, isDefault: true,
    limits: { storage: 2.5 * 1024 ** 3, transcription: 600.5 }, createdAt: adminProfile.createdAt, updatedAt: adminProfile.createdAt,
}, {
    id: 'cccccccccccccccccccccccc', key: 'pro', name: 'Professional plan with a long descriptive name', price: 19.5, currency: 'USD', interval: 'monthly',
    features: ['Search', 'Transcription'], isActive: true, isDefault: false,
    limits: { storage: 5 * 1024 ** 3, transcription: 3600 }, createdAt: adminProfile.createdAt, updatedAt: adminProfile.createdAt,
}];
export const adminAnnouncements: AnnouncementResponse[] = ['Visible', 'Scheduled', 'Expired', 'Inactive'].map((state, i) => ({
    id: String(i), title: i === 0 ? 'A long announcement title that wraps alongside its severity and schedule state' : `${state} notice`,
    message: 'A useful announcement for the workspace.', type: i === 0 ? 'alert' : 'info', isActive: state !== 'Inactive',
    startDate: state === 'Scheduled' ? '2099-01-01T00:00:00Z' : '2020-01-01T00:00:00Z',
    endDate: state === 'Expired' ? '2021-01-01T00:00:00Z' : undefined,
    createdAt: adminProfile.createdAt, createdBy: adminProfile.id,
}));
