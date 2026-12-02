import { billingEnabled, serverEnv } from '@/lib/config';

/** Keep local queue reservations consistent with the provider submission path. */
export function asynchronousTranscriptionProvider(provider: string | undefined, duration: number): 'soniox' | 'elevenlabs' | undefined {
    const managed = billingEnabled();
    if (provider === 'soniox' && (managed || duration > 300 && serverEnv.SONIOX_WEBHOOK_SECRET)) return provider;
    if (provider === 'elevenlabs' && duration > 300 && (managed || serverEnv.ELEVENLABS_WEBHOOK_SECRET)) return provider;
}
