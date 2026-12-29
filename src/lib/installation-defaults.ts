import { MANAGED_LAUNCH_OFFERS, MANAGED_STORAGE_PACKS } from '../../shared/managed-launch-pricing';
import type { Plan } from './db/types/plan';
import { PLAN_KEYS } from './plans';

export const ONE_TIME_TRIAL = Object.freeze({ durationDays: 30, weightedSeconds: 30 * 60, storageBytes: 100 * 1024 ** 2 });

/** Installation templates only. Published offers determine sale prices. */
export const INSTALLATION_PLANS: ReadonlyArray<Omit<Plan, '_id' | 'createdAt' | 'updatedAt'>> = [
    { key: PLAN_KEYS.FREE_TRIAL, name: 'Free Trial', description: 'One-time 30-day trial without a credit card', price: 0, currency: 'USD', interval: 'trial',
        limits: { storage: ONE_TIME_TRIAL.storageBytes, transcription: ONE_TIME_TRIAL.weightedSeconds }, features: ['Standard Storage', 'Community Support', 'One-time 30-Day Trial'],
        isActive: true },
    ...MANAGED_LAUNCH_OFFERS.map(({ key, name, description, price, currency, interval, storageBytes, weightedMinutes, features, tariff }) => ({
        key, name, description, price, currency, interval, features: [...features],
        tariff: { ...tariff },
        ...(interval === 'monthly' ? { storagePacks: MANAGED_STORAGE_PACKS.map(pack => ({ ...pack })) } : {}),
        limits: { storage: storageBytes, transcription: weightedMinutes * 60 }, isActive: true,
    })),
    { key: PLAN_KEYS.INTERNAL, name: 'Internal', description: 'Administrator-granted access', price: 0, currency: 'USD', interval: 'lifetime',
        limits: { storage: 0, transcription: 0 }, features: ['Unlimited Storage', 'Unlimited Transcription', 'Internal Use'],
        isActive: true },
    { key: PLAN_KEYS.CUSTOM, name: 'Custom', description: 'Enterprise needs', price: 0, currency: 'USD', interval: 'yearly',
        limits: { storage: 0, transcription: 0 }, features: ['Talk to Sales', 'Custom SLA'], isActive: true },
];
