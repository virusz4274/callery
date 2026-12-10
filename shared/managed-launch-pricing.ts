const gibibyte = 1024 ** 3;

export const MANAGED_LAUNCH_WEIGHTS = { soniox: 1, elevenlabs: 2, gemini: 3 } as const;

/** Launch defaults used for installation, the unpublished offer draft, and the website preview. */
export const MANAGED_LAUNCH_OFFERS = [
    {
        key: 'standard', name: 'Standard', description: 'For a personal archive and occasional transcription.',
        price: 10, currency: 'USD', interval: 'monthly', storageBytes: 10 * gibibyte, weightedMinutes: 300,
        features: ['Standard Storage', 'Email Support'],
        tariff: { weightedMinute: 0.05, storageGiB: 0.10 },
    },
    {
        key: 'pro', name: 'Pro', description: 'For a growing archive and regular transcription.',
        price: 20, currency: 'USD', interval: 'monthly', storageBytes: 30 * gibibyte, weightedMinutes: 600,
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
