import { expect, test } from '@playwright/test';
import { mockRecordings, profile, recording } from './fixtures/recordings';
import type { AvailableProvider } from '../src/app/actions/transcription-providers';
test.use({ serviceWorkers: 'block' });

const gemini: AvailableProvider = { id: 'gemini', name: 'Gemini', description: '', multiplier: 2, maximumAudioSeconds: 1800 };
const soniox: AvailableProvider = { id: 'soniox', name: 'Soniox', description: '', multiplier: 1, maximumAudioSeconds: 18000, canReceiveLongRecordings: true };
const elevenlabs: AvailableProvider = { id: 'elevenlabs', name: 'ElevenLabs', description: '', multiplier: 2, maximumAudioSeconds: 36000, canReceiveLongRecordings: true };
const longRecording = { ...recording, duration: 1801, processingStatus: {
    stage: 'transcription', state: 'blocked', code: 'automatic_duration_limit', retryAction: 'retry_transcription', providerOutcome: 'not_started',
} } as const;

for (const width of [1280, 390]) {
    test(`a long recording needs an explicit weighted alternative at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        const submits: unknown[] = [];
        const unexpected = await mockRecordings(page, {
            profile: { ...profile, transcriptionSettings: { ...profile.transcriptionSettings, longRecordingProvider: 'soniox' } },
            providers: [gemini, soniox, { ...elevenlabs, multiplier: 4 }],
            recording: longRecording, transcription: 'fail', onTranscription: options => submits.push(options),
        });
        await expect(page.getByText(/Audio saved\. This recording exceeds your automatic transcription limit/)).toBeVisible();
        const transcribe = page.getByRole('button', { name: 'Transcribe', exact: true });
        await transcribe.click();
        const picker = page.getByRole('dialog', { name: 'Choose transcription model' });
        await expect(picker.getByText('Gemini supports recordings up to 30 minutes.')).toBeVisible();
        await expect(picker.getByRole('button', { name: /^Use / })).toHaveText(['Use ElevenLabs · 4× weight', 'Use Soniox · 1× weight']);
        await picker.getByRole('button', { name: 'Cancel' }).click();
        await transcribe.click();
        await expect(picker).toBeVisible();
        expect(submits).toEqual([]);
        await picker.getByRole('button', { name: /^Use ElevenLabs/ }).click();
        await expect.poll(() => submits).toEqual([{ provider: 'elevenlabs' }]);
        expect(unexpected).toEqual([]);
    });
}

test('a single over-limit company provider cannot transcribe or suggest another service', async ({ page }) => {
    const unexpected = await mockRecordings(page, {
        team: { enabled: true, companyName: 'Fixture', retentionPolicy: 'never', transcriptionMode: 'manual', transcriptionProvider: 'gemini' },
        providers: [gemini], recording: longRecording,
    });
    await page.getByRole('button', { name: 'Transcribe', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'Choose transcription model' });
    await expect(picker.getByText('Gemini supports recordings up to 30 minutes.')).toBeVisible();
    await expect(picker.getByText(/Try splitting it into shorter files/)).toBeVisible();
    await expect(picker.getByRole('button', { name: /^Use / })).toHaveCount(0);
    await picker.getByRole('button', { name: 'Cancel' }).click();
    expect(unexpected).toEqual([]);
});

test('the only eligible alternative still requires a choice and replacement confirmation', async ({ page }) => {
    const submits: unknown[] = [];
    await mockRecordings(page, {
        open: false, recording: { ...longRecording, transcriptRevision: 'fixture', transcriptEditVersion: 2,
            fullTranscript: [{ speakerId: 'A', text: 'Edited', words: [] }], transcriptionStatus: 'completed' },
        providers: [gemini, soniox, { ...elevenlabs, canReceiveLongRecordings: false }],
        transcription: 'fail', onTranscription: options => submits.push(options),
    });
    await page.getByRole('button', { name: recording.contactName!, exact: true }).click();
    await page.getByRole('button', { name: 'Transcribe again' }).click();
    const picker = page.getByRole('dialog', { name: 'Choose transcription model' });
    await expect(picker.getByText(/ElevenLabs isn’t set up for long recordings/)).toBeVisible();
    const choice = picker.getByRole('button', { name: /^Use / });
    await expect(choice).toHaveText(['Use Soniox · 1× weight']);
    page.once('dialog', dialog => dialog.dismiss());
    await choice.click();
    await expect(picker).toBeVisible();
    expect(submits).toEqual([]);
    page.once('dialog', dialog => dialog.accept());
    await choice.click();
    await expect.poll(() => submits).toEqual([{ provider: 'soniox', replaceTranscriptEdits: { expectedRevision: 'fixture', expectedVersion: 2 } }]);
});

test('resuming enrichment of a long transcript submits no audio provider or edit replacement', async ({ page }) => {
    const submits: unknown[] = [];
    await mockRecordings(page, {
        open: false, recording: { ...longRecording, transcriptEditVersion: 1, transcriptionStatus: 'failed',
            fullTranscript: [{ speakerId: 'A', text: 'Saved', words: [] }],
            processingStatus: { stage: 'summary', state: 'failed', retryAction: 'resume_enrichment' } },
        providers: [gemini], transcription: 'fail', onTranscription: options => submits.push(options),
    });
    await page.getByRole('button', { name: recording.contactName!, exact: true }).click();
    await page.getByRole('button', { name: 'Resume enrichment' }).click();
    await expect.poll(() => submits).toEqual([{}]);
    await expect(page.getByRole('dialog', { name: 'Choose transcription model' })).toHaveCount(0);
});

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    test(`manual transcription choices render and dismiss at ${viewport.width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize(viewport);
        const pressWarnings: string[] = [];
        page.on('console', message => {
            if (message.text().includes('PressResponder')) pressWarnings.push(message.text());
        });
        const transcriptionRequests = await mockRecordings(page);
        const transcribe = page.getByRole('button', { name: 'Transcribe', exact: true });
        await page.locator('audio').evaluate(element => { element.dataset.identity = 'provider-retained'; });
        await transcribe.click();
        const picker = page.getByRole('dialog', { name: 'Choose transcription model', exact: true });
        await expect(picker).toBeVisible();
        await expect(picker.getByRole('button', { name: /^Use / })).toHaveCount(4);
        for (const label of ['Soniox · 1× weight', 'ElevenLabs · 2× weight', 'Gemini · 3× weight', 'Compatible server · 0.5× weight']) {
            await expect(picker.getByText(label, { exact: true })).toBeVisible();
        }
        await expect(picker.getByText('Gemini', { exact: true }).locator('..').getByText('Default')).toBeVisible();
        const compatible = picker.getByRole('button', { name: 'Use Local or compatible server', exact: true });
        await compatible.scrollIntoViewIfNeeded();
        await expect(compatible).toBeInViewport();
        const cancel = picker.getByRole('button', { name: 'Cancel', exact: true });
        await expect(cancel).toBeInViewport();
        await page.screenshot({ path: testInfo.outputPath('provider-picker.png') });
        await cancel.click();
        await expect(picker).toHaveCount(0);
        expect(await page.locator('audio').getAttribute('data-identity')).toBe('provider-retained');
        if (viewport.width >= 768) await expect(transcribe).toBeFocused();

        await transcribe.click();
        await expect(picker).toBeVisible();
        await page.keyboard.press('Tab');
        await expect(picker).toContainText('Choose transcription model');
        await expect.poll(() => picker.evaluate(element => element.contains(document.activeElement))).toBe(true);
        await page.keyboard.press('Escape');
        await expect(picker).toHaveCount(0);
        if (viewport.width >= 768) await expect(transcribe).toBeFocused();
        const recordingTitle = recording.contactName!;
        await expect(page.getByRole('dialog', { name: recordingTitle })).toBeVisible();
        await page.getByRole('dialog', { name: recordingTitle }).getByRole('button', { name: viewport.width < 768 ? 'Back to list' : 'Close', exact: true }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        if (viewport.width < 768) {
            const more = page.getByRole('button', { name: 'More', exact: true });
            if (await more.count()) {
                await more.click();
                const tools = page.getByRole('dialog', { name: 'More tools', exact: true });
                await expect(tools.getByRole('link', { name: 'Settings', exact: true })).toBeVisible();
                await page.keyboard.press('Escape');
                await expect(tools).toHaveCount(0);
                await expect(more).toBeFocused();
            } else {
                const menu = page.getByRole('button', { name: 'Toggle navigation menu', exact: true });
                await menu.click();
                const navigation = page.getByRole('navigation', { name: 'Mobile workspace', exact: true });
                await expect(navigation.getByRole('link', { name: 'Settings', exact: true })).toBeVisible();
                await page.keyboard.press('Escape');
                await expect(navigation).toHaveCount(0);
                await expect(menu).toBeFocused();
            }
        }
        expect(pressWarnings).toEqual([]);
        expect(transcriptionRequests).toEqual([]);
    });
}

for (const result of ['complete', 'fail'] as const) {
    test(`mobile transcription preserves provider choice and handles ${result}`, async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        const unexpected = await mockRecordings(page, { transcription: result });
        const requests: string[] = [];
        page.on('request', request => { if (request.method() === 'POST') requests.push(request.postData() || ''); });
        await page.getByRole('button', { name: 'Transcribe', exact: true }).click();
        await page.getByRole('button', { name: 'Use Gemini', exact: true }).click();
        await expect(page.getByRole('dialog', { name: recording.contactName!, exact: true })).toBeVisible();
        if (result === 'complete') {
            await expect(page.getByText('Waiting in the processing queue…', { exact: true })).toBeVisible();
            await expect(page.getByText('Mocked transcription completed.', { exact: true })).toBeVisible({ timeout: 12000 });
            await expect(page.getByRole('button', { name: 'Transcribe again', exact: true })).toBeEnabled();
        } else {
            await expect(page.locator('[data-slot="alert-description"]').filter({ hasText: 'Fixture transcription failed. Try again.' })).toBeVisible();
            await expect(page.getByRole('button', { name: 'Transcribe', exact: true })).toBeEnabled();
        }
        expect(requests.some(body => body.includes('"provider":"gemini"'))).toBe(true);
        expect(unexpected).toEqual([]);
    });
}
