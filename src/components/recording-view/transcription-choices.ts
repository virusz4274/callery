import type { AvailableProvider } from '@/app/actions/transcription-providers';
import { MANAGED_TRANSCRIPTION_PROVIDERS } from '@/lib/billing/catalog';
import { isKnownAudioDuration } from '@/lib/utils/billing';

function durationProblem(provider: AvailableProvider, duration: number) {
  const { maximumAudioSeconds, name } = provider;
  if (maximumAudioSeconds === undefined || !isKnownAudioDuration(duration)) return;
  if (duration > maximumAudioSeconds) {
    const minutes = maximumAudioSeconds / 60;
    return `${name} supports recordings up to ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
  }
  if ((provider.id === 'elevenlabs' || provider.id === 'soniox') && provider.canReceiveLongRecordings === false
    && duration > MANAGED_TRANSCRIPTION_PROVIDERS.gemini.maximumAudioSeconds) {
    return `${name} isn’t set up for long recordings.`;
  }
}

/** Only offer manual choices. A saved automatic fallback never authorizes a manual submission. */
export function manualTranscriptionChoices(providers: AvailableProvider[], duration: number) {
  const choices: AvailableProvider[] = [];
  const reasons: string[] = [];
  for (const provider of providers) {
    const problem = durationProblem(provider, duration);
    if (problem) reasons.push(problem);
    else choices.push(provider);
  }
  if (reasons.length) {
    const priority = ({ id }: AvailableProvider) => id === 'elevenlabs' ? 0 : id === 'soniox' ? 1 : 2;
    choices.sort((a, b) => priority(a) - priority(b));
  }
  return { choices, reasons };
}
