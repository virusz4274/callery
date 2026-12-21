import { Card, ListBox, Select, Switch } from '@heroui/react';
import { AudioLines } from 'lucide-react';
import type { AvailableProvider } from '@/app/actions/transcription-providers';
import { providerUsageLabel, selectedProcessingProvider } from '@/lib/processing-preferences';
import type { TranscriptionProvider } from '@/lib/config';

interface TranscriptionSettingsProps {
    autoTranscribe: boolean;
    defaultProvider?: TranscriptionProvider;
    providers: AvailableProvider[];
    isDisabled?: boolean;
    onChange: (settings: { autoTranscribe: boolean; defaultProvider?: TranscriptionProvider }) => void;
}

export function TranscriptionSettingsCard({
    autoTranscribe,
    defaultProvider,
    providers,
    isDisabled,
    onChange
}: TranscriptionSettingsProps) {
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
                                    Uses your monthly transcription allowance.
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
                        <div className="w-full lg:w-72">
                            <Select
                                isDisabled={isDisabled}
                                aria-label="Default transcription provider"
                                placeholder="Select a provider"
                                selectedKey={selectedProcessingProvider(providers, defaultProvider) ?? null}
                                onSelectionChange={(key) => {
                                    if (key) {
                                        onChange({
                                            autoTranscribe,
                                            defaultProvider: key as TranscriptionProvider,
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
                </div>
            </Card.Content>
        </Card>
    );
}
