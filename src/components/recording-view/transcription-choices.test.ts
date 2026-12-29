import assert from 'node:assert/strict';
import test from 'node:test';
import type { AvailableProvider } from '@/app/actions/transcription-providers';
import { manualTranscriptionChoices } from './transcription-choices';

const gemini: AvailableProvider = { id: 'gemini', name: 'Gemini', description: '', multiplier: 2, maximumAudioSeconds: 1800 };
const soniox: AvailableProvider = { id: 'soniox', name: 'Soniox', description: '', multiplier: 1, maximumAudioSeconds: 18000, canReceiveLongRecordings: true };
const elevenlabs: AvailableProvider = { id: 'elevenlabs', name: 'ElevenLabs', description: '', multiplier: 2, maximumAudioSeconds: 36000, canReceiveLongRecordings: true };

test('each provider remains available through its exact duration limit', () => {
  const providers = [gemini, soniox, elevenlabs];
  const { choices, reasons } = manualTranscriptionChoices(providers, 1800);
  assert.deepEqual(choices, providers);
  assert.deepEqual(reasons, []);
  assert.deepEqual(manualTranscriptionChoices(providers, 1800.1).choices, [elevenlabs, soniox]);
  assert.deepEqual(manualTranscriptionChoices(providers, 18000).choices, [elevenlabs, soniox]);
  assert.deepEqual(manualTranscriptionChoices(providers, 18001).choices, [elevenlabs]);
  assert.deepEqual(manualTranscriptionChoices(providers, 36000).choices, [elevenlabs]);
  assert.deepEqual(manualTranscriptionChoices(providers, 36001).choices, []);
  assert.deepEqual(providers, [gemini, soniox, elevenlabs]);
});

test('manual self-host transcription keeps synchronous options and respects model-specific caps', () => {
  const synchronous = { ...soniox, maximumAudioSeconds: undefined, canReceiveLongRecordings: false };
  const customGemini = { ...gemini, maximumAudioSeconds: undefined };
  const local: AvailableProvider = { id: 'openai_compat', name: 'Local', description: '', multiplier: 0.5 };
  const providers = [customGemini, local, synchronous];
  assert.deepEqual(manualTranscriptionChoices(providers, 40000), { choices: providers, reasons: [] });
  assert.deepEqual(manualTranscriptionChoices([gemini, synchronous, local], 1801).choices, [synchronous, local]);
  assert.deepEqual(manualTranscriptionChoices([{ ...soniox, canReceiveLongRecordings: false }], 1801).choices, []);
  assert.deepEqual(manualTranscriptionChoices([{ ...gemini, maximumAudioSeconds: 60 }], 61).reasons,
    ['Gemini supports recordings up to 1 minute.']);
});
