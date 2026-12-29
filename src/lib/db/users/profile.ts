import { Collections, getMongoDb } from '@/lib/mongodb';
import { billingEnabled, transcriptionProvider } from '@/lib/config';
import { MANAGED_TRANSCRIPTION_PROVIDERS as catalog } from '@/lib/billing/catalog';
import type { UpdateProfileBody } from '@/lib/schemas';
import type { User } from '../types';
import { getTeamSettings } from '@/lib/team-policy';
import type { Filter } from 'mongodb';

export class ProcessingPreferenceError extends Error {}

/** Update supplied settings fields without replacing their sibling fields. */
export async function updateUserProfile(authSubject: string, data: UpdateProfileBody): Promise<User | null> {
    if ((data.storageSettings || data.transcriptionSettings) && (await getTeamSettings()).enabled) {
        throw new ProcessingPreferenceError('Retention and processing are managed by your company administrator.');
    }
    const db = await getMongoDb();
    const { notificationSettings, storageSettings, transcriptionSettings, ...profile } = data;
    const filter: Filter<User> = { authSubject };
    const fallback = transcriptionSettings?.longRecordingProvider;
    const optingIn = fallback && fallback !== 'none';
    if (optingIn) {
        const current = await db.collection<User>(Collections.USERS).findOne({ authSubject }, { projection: { transcriptionSettings: 1 } });
        if (!current) return null;
        const saved = current.transcriptionSettings;
        const primary = transcriptionSettings.defaultProvider ?? saved.defaultProvider ?? transcriptionProvider();
        const managed = billingEnabled();
        const model = managed ? undefined : transcriptionSettings.defaultModel ?? saved.defaultModel;
        const { providerRecordingLimits } = await import('@/lib/transcription/long-recordings');
        const { TranscriptionFactory } = await import('@/services/transcription/factory');
        if (primary !== 'gemini' || !TranscriptionFactory.isProviderAvailable(primary)
            || providerRecordingLimits(primary, managed, model).maximumAudioSeconds !== catalog.gemini.maximumAudioSeconds
            || !TranscriptionFactory.isProviderAvailable(fallback)
            || !providerRecordingLimits(fallback, managed).canReceiveLongRecordings) {
            throw new ProcessingPreferenceError('This provider combination is unavailable. Refresh Processing settings or choose Keep audio only.');
        }
        // A concurrent primary change or opt-out must not revive an earlier choice.
        for (const key of ['defaultProvider', 'defaultModel', 'longRecordingProvider'] as const) {
            filter[`transcriptionSettings.${key}`] = saved[key] ?? { $exists: false };
        }
    }
    const fields: Record<string, unknown> = Object.fromEntries(
        Object.entries(profile).filter(([, value]) => value !== undefined)
    );

    for (const [name, settings] of Object.entries({ notificationSettings, storageSettings, transcriptionSettings })) {
        if (settings) {
            for (const [key, value] of Object.entries(settings)) {
                if (value !== undefined) fields[`${name}.${key}`] = value;
            }
        }
    }
    if (transcriptionSettings?.defaultProvider && transcriptionSettings.defaultProvider !== 'gemini') {
        fields['transcriptionSettings.longRecordingProvider'] = 'none';
    }

    // Pipeline strings are expressions unless explicitly marked as literals.
    const pipeline: Record<string, unknown>[] = [{
        $set: {
            ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { $literal: value }])),
            updatedAt: new Date(),
        },
    }];
    if (data.firstName !== undefined || data.lastName !== undefined) {
        pipeline.push({ $set: { name: { $trim: { input: { $concat: ['$firstName', ' ', '$lastName'] } } } } });
    }

    const updated = await db.collection<User>(Collections.USERS).findOneAndUpdate(
        filter, pipeline, { returnDocument: 'after' }
    );
    if (optingIn && !updated) throw new ProcessingPreferenceError('Processing settings changed. Refresh and choose your provider again.');
    return updated;
}
