const gibibyte = 1024 ** 3;

/** Optional prepaid storage in the starter catalog. Publication determines actual availability. */
export const MANAGED_STORAGE_PACKS = [
    { key: 'storage-50', name: '50 GiB', storageBytes: 50 * gibibyte, amountMinor: 300 },
    { key: 'storage-100', name: '100 GiB', storageBytes: 100 * gibibyte, amountMinor: 600 },
    { key: 'storage-250', name: '250 GiB', storageBytes: 250 * gibibyte, amountMinor: 1500 },
    { key: 'storage-500', name: '500 GiB', storageBytes: 500 * gibibyte, amountMinor: 2900 },
    { key: 'storage-1024', name: '1 TiB', storageBytes: 1024 * gibibyte, amountMinor: 5800 },
] as const;

export const MANAGED_LAUNCH_WEIGHTS = { soniox: 1, elevenlabs: 2, gemini: 2 } as const;

/** Launch defaults used for installation, the unpublished offer draft, and the website preview. */
export const MANAGED_LAUNCH_OFFERS = [
    {
        key: 'standard', name: 'Standard', description: 'For a personal archive and occasional transcription.',
        price: 10, currency: 'USD', interval: 'monthly', storageBytes: 20 * gibibyte, weightedMinutes: 300,
        features: ['Standard Storage', 'Email Support'],
        tariff: { weightedMinute: 0.05, storageGiB: 0.10 },
    },
    {
        key: 'pro', name: 'Pro', description: 'For a growing archive and regular transcription.',
        price: 20, currency: 'USD', interval: 'monthly', storageBytes: 50 * gibibyte, weightedMinutes: 600,
        features: ['Advanced AI Transcription', 'Priority Email Support', 'Data Export', 'Detailed Analytics'],
        tariff: { weightedMinute: 0.04, storageGiB: 0.075 },
    },
    {
        key: 'lifetime', name: 'Founder Lifetime Access', description: 'Support Callery’s early development with a one-time access purchase.',
        price: 200, currency: 'USD', interval: 'lifetime', storageBytes: 0, weightedMinutes: 0,
        features: ['Lifetime Access', 'Pay-as-you-go Storage', 'Pay-as-you-go Transcription'],
        tariff: { weightedMinute: 0.035, storageGiB: 0.05 },
    },
] as const;
