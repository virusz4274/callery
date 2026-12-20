'use client';

import { SettingsSection } from './settings-section';

export function GeneralSettings() {
    return (
        <SettingsSection title="Recording timezone">
            <p className="text-sm text-muted">
                Recording dates, times and date filters follow your browser’s local timezone.
                Change your device or browser timezone to use a different calendar day.
            </p>
        </SettingsSection>
    );
}
