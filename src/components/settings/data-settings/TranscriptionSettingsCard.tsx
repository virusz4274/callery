import { Card, ListBox, Select, Switch } from '@heroui/react';
import { AudioLines } from 'lucide-react';
import type { AvailableProvider } from '@/app/actions/transcription-providers';
import { MANAGED_TRANSCRIPTION_PROVIDERS as catalog } from '@/lib/billing/catalog';
import { providerUsageLabel, selectedProcessingProvider, type ProcessingPreferences } from '@/lib/processing-preferences';
import type { TranscriptionProvider } from '@/lib/config';

interface TranscriptionSettingsProps extends ProcessingPreferences {
    providers: AvailableProvider[];
    isDisabled?: boolean;
    onChange: (settings: ProcessingPreferences) => void;
}

type LongRecordingProvider = AvailableProvider & { id: 'soniox' | 'elevenlabs' };

function longRecordingLabel(provider: LongRecordingProvider) {
    // Self-hosted automatic handoffs have the same limits as managed recordings.
    const seconds = provider.maximumAudioSeconds ?? catalog[provider.id].maximumAudioSeconds;
    const limit = seconds % 3600 ? `${seconds / 60} min` : `${seconds / 3600} h`;
    return `${provider.name} · ${provider.multiplier}× · up to ${limit}`;
}

export function TranscriptionSettingsCard({
    autoTranscribe,
    defaultProvider,
    longRecordingProvider = 'none',
    providers,
    isDisabled,
    onChange
}: TranscriptionSettingsProps) {
    const primary = selectedProcessingProvider(providers, defaultProvider);
    const limitedGemini = primary === 'gemini' && providers.some(provider =>
        provider.id === primary && provider.maximumAudioSeconds === catalog.gemini.maximumAudioSeconds);
    const alternatives = providers.filter((provider): provider is LongRecordingProvider =>
        (provider.id === 'soniox' || provider.id === 'elevenlabs') && provider.canReceiveLongRecordings === true);
    const selected = alternatives.find(provider => provider.id === longRecordingProvider);
    const unavailable = longRecordingProvider !== 'none' && !selected;
    return (
        <Card className="rounded-2xl border border-border bg-surface shadow-none">
            <Card.Content className="space-y-5 p-5 sm:p-6">

                <div className="rounded-xl border border-default-200/80 bg-default-50/70 p-4 sm:p-5">
                    <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                        <div className="flex items-start gap-4">
                            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                                <AudioLines className="h-5 w-5" />
                            </div>
                            <div className="space-y-2">
                                <h4 className="text-lg font-semibold tracking-[-0.03em] text-foreground">Auto-transcribe new recordings</h4>
                                <p className="max-w-2xl text-sm leading-6 text-default-500">
                                    Applies to new uploads. Bulk imports wait for you to start a batch.
                                </p>
                            </div>
                        </div>
                        <Switch
                            isDisabled={isDisabled}
                            isSelected={autoTranscribe}
                            onChange={(isSelected) => {
                                onChange({
                                    autoTranscribe: isSelected,
                                    defaultProvider,
                                    longRecordingProvider,
                                });
                            }}
                            aria-label="Auto-Transcribe"
                        >
                            <Switch.Content>
                                <Switch.Control>
                                    <Switch.Thumb />
                                </Switch.Control>
                            </Switch.Content>
                        </Switch>
                    </div>
                </div>

                <div className="rounded-xl border border-default-200/80 bg-background p-4 sm:p-5">
                    <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                        <div className="space-y-2">
                            <h4 className="text-base font-semibold text-foreground">Transcription provider</h4>
                            <p className="max-w-2xl text-sm leading-6 text-default-500">
                                Used for automatic transcriptions and as the default for manual requests.
                                The weight determines how many weighted minutes each minute of audio uses.
                            </p>
                        </div>
                        <div className="w-full shrink-0 lg:w-72">
                            <Select
                                isDisabled={isDisabled}
                                aria-label="Default transcription provider"
                                placeholder="Select a provider"
                                selectedKey={primary ?? null}
                                onSelectionChange={(key) => {
                                    if (key && key !== primary) {
                                        onChange({
                                            autoTranscribe,
                                            defaultProvider: key as TranscriptionProvider,
                                            longRecordingProvider: 'none',
                                        });
                                    }
                                }}
                            >
                                <Select.Trigger>
                                    <Select.Value />
                                    <Select.Indicator />
                                </Select.Trigger>
                                <Select.Popover>
                                    <ListBox>
                                        {providers.map((provider) => (
                                            <ListBox.Item key={provider.id} id={provider.id} textValue={providerUsageLabel(provider)}>
                                                <div className="flex flex-col">
                                                    <span>{providerUsageLabel(provider)}</span>
                                                    <span className="text-xs text-default-400">
                                                        {provider.description}
                                                    </span>
                                                </div>
                                            </ListBox.Item>
                                        ))}
                                    </ListBox>
                                </Select.Popover>
                            </Select>
                        </div>
                    </div>
                    {limitedGemini && (
                        <div className="mt-4 flex flex-col gap-4 border-t border-border pt-4 lg:flex-row lg:items-start lg:justify-between">
                            <div className="space-y-2">
                                <h4 className="text-base font-semibold text-foreground">Recordings over 30 minutes</h4>
                                <p id="long-recording-help" className="max-w-2xl text-sm leading-6 text-default-500">
                                    {!autoTranscribe ? 'Turn on automatic transcription to use this setting.'
                                        : selected ? `Callery automatically sends longer recordings to ${selected.name} at ${selected.multiplier}× weight. Recordings over its limit stay in your library without a transcript.`
                                        : alternatives.length > 0 ? 'Keep the audio without a transcript, or choose another provider to receive and transcribe longer recordings automatically.'
                                        : 'Gemini accepts up to 30 minutes. No other provider is available, so Callery keeps longer recordings without a transcript.'}
                                </p>
                                {unavailable && <p role="status" className="text-sm text-muted">
                                    Your saved provider is unavailable. Choose another option or keep audio only.
                                </p>}
                            </div>
                            {(alternatives.length > 0 || unavailable) && (
                                <div className="w-full shrink-0 lg:w-72">
                                    <Select
                                        isDisabled={isDisabled || !autoTranscribe}
                                        aria-label="Automatic transcription for long recordings"
                                        aria-describedby="long-recording-help"
                                        selectedKey={longRecordingProvider}
                                        onSelectionChange={key => {
                                            if (key === 'none' || key === 'soniox' || key === 'elevenlabs') {
                                                onChange({ autoTranscribe, defaultProvider, longRecordingProvider: key });
                                            }
                                        }}
                                    >
                                        <Select.Trigger>
                                            <Select.Value />
                                            <Select.Indicator />
                                        </Select.Trigger>
                                        <Select.Popover>
                                            <ListBox>
                                                <ListBox.Item id="none" textValue="Keep audio only">Keep audio only</ListBox.Item>
                                                {unavailable && <ListBox.Item id={longRecordingProvider} isDisabled textValue="Unavailable">
                                                    {longRecordingProvider === 'soniox' ? 'Soniox' : 'ElevenLabs'} unavailable
                                                </ListBox.Item>}
                                                {alternatives.map(provider => (
                                                    <ListBox.Item key={provider.id} id={provider.id} textValue={longRecordingLabel(provider)}>
                                                        {longRecordingLabel(provider)}
                                                    </ListBox.Item>
                                                ))}
                                            </ListBox>
                                        </Select.Popover>
                                    </Select>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </Card.Content>
        </Card>
    );
}
