import { useState } from 'react';
import type { AppUser } from '@/lib/auth/types';
import { useToast } from '@/components/toast-provider';
import type { User as UserProfile } from '@/lib/types';
import { processingChanges, type ProcessingPreferences } from '@/lib/processing-preferences';
import { useSettingsForm } from './use-settings-form';
import { useProfileSave } from './use-profile-save';

export function usePreferenceSettings(user: AppUser | null, userProfile: UserProfile | null) {
    const { toast } = useToast();

    const saveProfile = useProfileSave(user?.id);
    const { form: retentionForm, state: retentionState, setState: setRetentionState } = useSettingsForm(user?.id,
        { deletionPolicy: userProfile?.storageSettings.deletionPolicy || 'never' });
    const { form: processingForm, state: processingState, setState: setProcessingState } = useSettingsForm<ProcessingPreferences>(user?.id,
        { autoTranscribe: userProfile?.transcriptionSettings.autoTranscribe ?? false,
            defaultProvider: userProfile?.transcriptionSettings.defaultProvider,
            longRecordingProvider: userProfile?.transcriptionSettings.longRecordingProvider ?? 'none' });
    const dataState = { deletionPolicy: retentionState.deletionPolicy, transcriptionSettings: processingState };
    const setDataState = (next: { deletionPolicy: string; transcriptionSettings: typeof processingState }) => {
        setRetentionState({ deletionPolicy: next.deletionPolicy as UserProfile['storageSettings']['deletionPolicy'] });
        setProcessingState(next.transcriptionSettings);
    };
    const [isSavingData, setSavingData] = useState(false);

    const handleSaveData = async (section: 'processing' | 'retention') => {
        if (!user || !userProfile || isSavingData) return;
        const retention = retentionForm.getValues(), processing = processingForm.getValues();
        setSavingData(true);
        try {
            const patch = section === 'retention'
                ? { storageSettings: retention }
                : { transcriptionSettings: processingChanges(userProfile.transcriptionSettings, processing) };
            if (!await saveProfile(patch)) return;
            if (section === 'retention') retentionForm.reset(retention, { keepDirtyValues: false });
            else processingForm.reset(processing, { keepDirtyValues: false });
            toast({ title: 'Policy Saved', status: 'success' });
        } catch (error) {
            toast({
                title: 'Save Failed',
                description: error instanceof Error ? error.message : 'Failed to save data policy',
                status: 'danger',
            });
        } finally { setSavingData(false); }
    };

    return {
        dataState,
        setDataState,
        isSavingData,
        handleSaveData,
    };
}
