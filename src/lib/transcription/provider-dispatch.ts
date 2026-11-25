import { billingEnabled } from '@/lib/config';
import { env } from '@/lib/env';

/** Keep local queue reservations consistent with the provider submission path. */
export function asynchronousTranscriptionProvider(provider: string | undefined, duration: number): 'soniox' | 'elevenlabs' | undefined {
    const managed = billingEnabled();
    if (provider === 'soniox' && (managed || duration > 300 && env.SONIOX_WEBHOOK_SECRET)) return provider;
    if (provider === 'elevenlabs' && duration > 300 && (managed || env.ELEVENLABS_WEBHOOK_SECRET)) return provider;
}
