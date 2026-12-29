import { expect, test, type Page } from '@playwright/test';
import { mockRecordings } from './fixtures/recordings';
import type { BatchProgress, BatchResponse, TranscriptionWorkspace, WaitingRecording } from '../src/lib/transcription/batch-types';

test.use({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles' });
test.setTimeout(60_000);

function waitingRecording(id: string, dateKey: string | null, duration = 60): WaitingRecording {
    return {
        id, fileName: dateKey ? `Call caller_${dateKey.replaceAll('-', '')}_003000.wav` : 'voice-note.wav',
        displayName: `Recording ${id}`, duration, recordedAt: dateKey ? `${dateKey}T00:30:00Z` : '2026-10-18T01:00:00Z',
        dateKey, importId: 'import-fixture',
    };
}

async function mockBatchWorkspace(page: Page, options: { batches?: BatchResponse[]; pageSize?: number; longRecording?: boolean; rejectAlternateOnce?: boolean } = {}) {
    const unexpected = await mockRecordings(page, { url: 'about:blank', open: false });
    const state: TranscriptionWorkspace = {
        waiting: [waitingRecording('new-first', '2026-10-17', 90), { ...waitingRecording('new-second', '2026-10-17', 30), fileName: 'Call second_20261017_003100.wav' }, waitingRecording('older', '2026-10-16'), waitingRecording('unknown', null)],
        batches: options.batches ?? [],
        providers: [{ id: 'gemini', name: 'Gemini', description: 'Fixture provider', multiplier: 3 }],
        waitingTotal: 4, batchesTotal: 0, waitingNextCursor: null, batchesNextCursor: null,
    };
    if (options.longRecording) {
        state.waiting[0].duration = 1800;
        state.waiting[1].duration = 1801;
        state.providers = [
            { id: 'gemini', name: 'Gemini', description: '', multiplier: 2, maximumAudioSeconds: 1800 },
            { id: 'soniox', name: 'Soniox', description: '', multiplier: 1, maximumAudioSeconds: 18_000, canReceiveLongRecordings: true },
            { id: 'elevenlabs', name: 'ElevenLabs', description: '', multiplier: 2, maximumAudioSeconds: 36_000, canReceiveLongRecordings: false },
        ];
    }
    let rejectAlternate = options.rejectAlternateOnce;
    const writes: Array<{ provider?: string; id?: string; action?: string; recordingIds?: string[]; acknowledgeProviderOutcome?: boolean }> = [];
    const workspaceReads: string[] = [];
    const progressReads: string[][] = [];
    let importsCreated = 0;
    await page.route('**/api/transcription/**', async route => {
        const request = route.request();
        const { pathname: path, searchParams } = new URL(request.url());
        if (path === '/api/transcription/workspace' && request.method() === 'GET') {
            const after = searchParams.get('batchesAfter');
            workspaceReads.push(after || 'first');
            const start = Number(after) || 0;
            const end = options.pageSize ? start + options.pageSize : state.batches.length;
            state.waitingTotal = state.waiting.length;
            state.batchesTotal = state.batches.length;
            return route.fulfill({ json: {
                ...structuredClone(state), waiting: start ? [] : state.waiting, batches: state.batches.slice(start, end),
                batchesNextCursor: end < state.batches.length ? String(end) : null,
            } });
        }
        if (path === '/api/transcription/workspace/progress' && request.method() === 'GET') {
            const ids = searchParams.getAll('batch');
            progressReads.push(ids);
            const batches: BatchProgress[] = state.batches.filter(batch => ids.includes(batch.id)).map(batch => ({
                id: batch.id, status: batch.status, updatedAt: batch.updatedAt,
                completedCount: batch.completedCount, failedCount: batch.failedCount, error: batch.error,
                recordings: batch.recordings.map(recording => ({ id: recording.id, status: recording.status, jobState: recording.jobState })),
            }));
            return route.fulfill({ json: { batches } });
        }
        if (path === '/api/transcription/imports') {
            importsCreated++;
            return route.fulfill({ json: { importId: 'import-fixture' } });
        }
        const body = request.postDataJSON();
        if (path === '/api/transcription/batches' && request.method() === 'POST') {
            writes.push(body);
            if (body.forLongRecordings && rejectAlternate) {
                rejectAlternate = false;
                return route.fulfill({ status: 409, json: { error: 'Please review the second selection.' } });
            }
            const items = state.waiting.filter(recording => body.recordingIds.includes(recording.id));
            const batch: BatchResponse = {
                id: `batch-${state.batches.length + 1}`, name: body.name || 'Saved calls', dateKey: items[0]?.dateKey || null,
                provider: body.provider, model: options.longRecording && body.provider === 'gemini' ? 'gemini-3.5-transcribe' : 'fixture-model', status: 'draft', recordingIds: body.recordingIds,
                recordings: items.map(recording => ({ ...recording, status: 'pending' })),
                totalDuration: items.reduce((sum, recording) => sum + recording.duration, 0), completedCount: 0, failedCount: 0,
                createdAt: '2026-10-18T00:00:00Z', updatedAt: '2026-10-18T00:00:00Z',
            };
            state.waiting = state.waiting.filter(recording => !body.recordingIds.includes(recording.id));
            state.batches.unshift(batch);
            return route.fulfill({ json: { batch } });
        }
        const id = path.split('/').at(-1);
        const batch = state.batches.find(item => item.id === id);
        if (!batch) return route.fulfill({ status: 404, json: { error: 'Batch unavailable' } });
        writes.push({ id, ...body });
        if (body.action === 'edit') {
            const candidates = [...batch.recordings, ...state.waiting];
            const next = candidates.filter(recording => body.recordingIds.includes(recording.id));
            state.waiting = [...state.waiting.filter(recording => !body.recordingIds.includes(recording.id)), ...batch.recordings.filter(recording => !body.recordingIds.includes(recording.id))];
            batch.recordingIds = body.recordingIds;
            batch.recordings = next.map(recording => ({ ...recording, status: 'pending' }));
            batch.totalDuration = next.reduce((sum, recording) => sum + recording.duration, 0);
            batch.name = body.name || batch.name;
            batch.provider = body.provider || batch.provider;
        } else if (body.action === 'remove') {
            state.waiting.push(...batch.recordings);
            state.batches = state.batches.filter(item => item.id !== id);
            return route.fulfill({ json: { success: true } });
        } else if (body.action === 'start' || body.action === 'resume' || body.action === 'retry') {
            batch.status = 'running';
            batch.error = undefined;
        } else if (body.action === 'pause') {
            batch.status = 'paused';
        }
        return route.fulfill({ json: { batch } });
    });
    await page.goto('/transcription');
    await expect(page.getByRole('heading', { name: 'Transcription', exact: true })).toBeVisible();
    await expect(page.getByText('Recording new-first', { exact: true })).toBeVisible();
    return { state, writes, workspaceReads, progressReads, unexpected, importsCreated: () => importsCreated };
}

test('polls an active batch on a loaded page without fetching history again', async ({ page }) => {
    const recording = waitingRecording('active-recording', '2026-10-17');
    const active: BatchResponse = {
        id: 'batch-active', name: 'Older running batch', dateKey: recording.dateKey, provider: 'gemini',
        recordingIds: [recording.id], recordings: [{ ...recording, status: 'pending', jobState: 'pending' }],
        totalDuration: 60, completedCount: 0, failedCount: 0, status: 'running',
        createdAt: '2026-10-17T13:00:00Z', updatedAt: '2026-10-17T13:01:00Z',
    };
    const historical: BatchResponse = { ...active, id: 'batch-history', name: 'Newer completed batch', status: 'completed', completedCount: 1,
        recordings: [{ ...recording, status: 'completed', jobState: 'completed' }], createdAt: '2026-10-18T13:00:00Z' };
    const fixture = await mockBatchWorkspace(page, { batches: [historical, active], pageSize: 1 });
    expect(fixture.progressReads).toEqual([]);
    await page.getByRole('tab', { name: /Saved batches/ }).click();
    await page.getByRole('button', { name: 'Load more batches' }).click();
    await expect(page.getByRole('heading', { name: active.name, exact: true })).toBeVisible();
    await expect.poll(() => fixture.progressReads.length).toBeGreaterThan(0);
    active.status = 'completed';
    active.updatedAt = '2026-10-17T13:02:00Z';
    active.completedCount = 1;
    active.recordings[0].status = 'completed';
    active.recordings[0].jobState = 'completed';
    await expect(page.getByRole('heading', { name: active.name, exact: true })).toBeHidden({ timeout: 12_000 });
    await page.getByRole('tab', { name: /History/ }).click();
    await expect(page.getByRole('heading', { name: active.name, exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: historical.name, exact: true })).toBeVisible();
    expect(fixture.workspaceReads).toEqual(['first', '1']);
    expect(fixture.progressReads.length).toBeGreaterThan(1);
    expect(fixture.progressReads.every(ids => ids.length === 1 && ids[0] === active.id)).toBe(true);
});

for (const width of [1280, 390]) {
    test(`save, reopen, edit, run and pause a date batch at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        const fixture = await mockBatchWorkspace(page);
        const dateHeadings = page.locator('main').getByRole('heading', { level: 2 });
        await expect(dateHeadings).toHaveText(['October 17, 2026', 'October 16, 2026', 'Recording date unavailable']);
        expect(fixture.writes).toEqual([]);

        await page.getByRole('checkbox', { name: 'Select October 17, 2026', exact: true }).press('Space');
        await expect(page.getByText('2 selected · 2m 0s', { exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Batch transcription provider' })).toContainText('Gemini · 3× weight');
        await expect(page.getByRole('checkbox', { name: 'Select October 16, 2026', exact: true })).toBeDisabled();
        await page.getByRole('textbox', { name: 'Batch name (optional)' }).fill('October calls');
        await page.getByRole('button', { name: 'Save batch', exact: true }).click();
        await expect(page.getByText('Saved for later', { exact: true })).toBeVisible();
        expect(fixture.writes).toHaveLength(1);
        expect(fixture.state.batches[0].status).toBe('draft');
        await page.reload();
        await page.getByRole('tab', { name: /Saved batches/ }).click();
        // The saved server-side fixture persists while the browser is reloaded.
        await expect(page.getByRole('heading', { name: 'October calls', exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Edit batch', exact: true }).click();
        await page.getByRole('checkbox', { name: 'Select Call second_20261017_003100.wav', exact: true }).press('Space');
        await page.getByRole('button', { name: 'Save changes', exact: true }).click();
        await expect(page.getByText('1 recording · 1m 30s · Gemini · 3× weight · fixture-model', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Start batch', exact: true }).click();
        await expect(page.getByText('Running', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Pause batch', exact: true }).click();
        await expect(page.getByText('Paused', { exact: true })).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath(`transcription-batch-${width}.png`) });
        await page.reload();
        await page.getByRole('tab', { name: /Saved batches/ }).click();
        await expect(page.getByText('Paused', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Resume batch', exact: true }).click();
        await expect(page.getByText('Running', { exact: true })).toBeVisible();
        fixture.state.batches[0].status = 'completed';
        fixture.state.batches[0].completedCount = 1;
        fixture.state.batches[0].recordings[0].status = 'completed';
        fixture.state.batches[0].recordings[0].jobState = 'completed';
        await page.reload();
        await page.getByRole('tab', { name: /History/ }).click();
        await expect(page.getByText('1 of 1 completed', { exact: true })).toBeVisible();
        await page.getByRole('tab', { name: /Waiting recordings/ }).click();
        await expect(page.getByText('Recording new-second', { exact: true })).toBeVisible();
        await expect(page.getByText('Recording older', { exact: true })).toBeVisible();
        expect(fixture.writes.filter(write => write.action === 'start')).toHaveLength(1);
        expect(fixture.unexpected).toEqual([]);
        await expect(page.locator('body')).toHaveJSProperty('scrollWidth', await page.locator('body').evaluate(element => element.clientWidth));
        await page.screenshot({ path: testInfo.outputPath(`transcription-${width}.png`) });
    });
}

test('removing an unstarted batch returns its recordings to Waiting', async ({ page }) => {
    const fixture = await mockBatchWorkspace(page);
    await page.getByRole('checkbox', { name: 'Select October 17, 2026', exact: true }).press('Space');
    await page.getByRole('button', { name: 'Save batch', exact: true }).click();
    await page.getByRole('button', { name: 'Remove batch Saved calls', exact: true }).click();
    await page.getByRole('tab', { name: /Waiting recordings/ }).click();
    await expect(page.getByText('Recording new-first', { exact: true })).toBeVisible();
    await expect(page.getByText('Recording new-second', { exact: true })).toBeVisible();
    expect(fixture.state.batches).toEqual([]);
    expect(fixture.writes.some(write => write.action === 'start')).toBe(false);
    expect(fixture.unexpected).toEqual([]);
});

test('uncertain provider work needs explicit review before retrying', async ({ page }) => {
    const fixture = await mockBatchWorkspace(page);
    await page.getByRole('checkbox', { name: 'Select October 17, 2026', exact: true }).press('Space');
    await page.getByRole('button', { name: 'Save batch', exact: true }).click();
    const batch = fixture.state.batches[0];
    batch.status = 'needs_review';
    batch.failedCount = 1;
    batch.error = 'Provider submission outcome is uncertain.';
    batch.recordings[0].jobState = 'needs_review';
    batch.recordings[0].error = batch.error;
    await page.reload();
    await page.getByRole('tab', { name: /Saved batches/ }).click();
    const retry = page.getByRole('button', { name: 'Retry unfinished recordings', exact: true });
    await expect(retry).toBeDisabled();
    await page.getByRole('button', { name: 'View recordings', exact: true }).click();
    await expect(page.getByText('Provider submission outcome is uncertain.', { exact: true })).toHaveCount(2);
    await page.getByRole('checkbox', { name: 'I checked the provider outcome; retrying may incur another charge.', exact: true }).press('Space');
    await retry.click();
    await expect(page.getByText('Running', { exact: true })).toBeVisible();
    expect(fixture.writes.at(-1)).toEqual({ id: batch.id, action: 'retry', recordingIds: [batch.recordings[0].id], acknowledgeProviderOutcome: true });
    expect(fixture.unexpected).toEqual([]);
});

test('dedicated bulk import creates the durable hold before upload initialization', async ({ page }) => {
    const fixture = await mockBatchWorkspace(page);
    const initializations: Array<{ fileName: string; bulkImportId?: string }> = [];
    await page.route('**/api/uploads', async route => {
        if (route.request().method() === 'POST') {
            const input = route.request().postDataJSON();
            initializations.push(input);
            expect(fixture.importsCreated()).toBe(1);
        }
        return route.fallback();
    });
    await page.getByRole('button', { name: 'Bulk import', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Bulk import recordings', exact: true })).toBeVisible();
    await expect(page.getByRole('note')).toContainText('No AI processing starts until you start a batch');
    await page.getByLabel('Audio files', { exact: true }).setInputFiles({ name: 'Call caller_20261017_003000.wav', mimeType: 'audio/wav', buffer: Buffer.from('mock audio') });
    await page.getByRole('button', { name: 'Upload All', exact: true }).click();
    await expect(page.getByText('Files uploaded successfully', { exact: true })).toBeVisible();
    expect(initializations).toHaveLength(1);
    expect(initializations[0].bulkImportId).toBe('import-fixture');
    expect(fixture.writes).toEqual([]);
    await page.getByRole('link', { name: 'Review waiting recordings', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Transcription', exact: true })).toBeVisible();
    expect(fixture.unexpected).toEqual([]);
});

test('separates longer calls only after reviewing both weights and starting neither batch', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    const fixture = await mockBatchWorkspace(page, { longRecording: true });
    await page.getByRole('checkbox', { name: 'Select October 17, 2026', exact: true }).press('Space');
    await expect(page.getByText('1 recording exceeds the 30-minute limit for Gemini.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save batch', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Start selected recordings' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Long recording provider' }).click();
    await expect(page.getByRole('option', { name: /ElevenLabs/ })).toHaveCount(0);
    await page.getByRole('option', { name: 'Soniox · 1× weight' }).click();
    await expect(page.getByText('1 recording · 60 min weighted')).toBeVisible();
    await expect(page.getByText('1 recording · 30.25 min weighted')).toBeVisible();
    expect(fixture.writes).toEqual([]);
    await page.getByRole('button', { name: 'Save 2 batches' }).click();
    await expect(page.getByText('Saved for later', { exact: true })).toHaveCount(2);
    expect(fixture.writes).toEqual([
        { provider: 'gemini', recordingIds: ['new-first'], reviewedMultiplier: 2 },
        { provider: 'soniox', recordingIds: ['new-second'], name: '2026-10-17 · Longer calls', reviewedMultiplier: 1, forLongRecordings: true },
    ]);
    expect(fixture.state.batches.every(batch => batch.status === 'draft')).toBe(true);
    expect(fixture.unexpected).toEqual([]);
});

test('a rejected second draft preserves the first and retries only unsaved longer calls', async ({ page }) => {
    const fixture = await mockBatchWorkspace(page, { longRecording: true, rejectAlternateOnce: true });
    await page.getByRole('checkbox', { name: 'Select October 17, 2026', exact: true }).press('Space');
    await page.getByRole('button', { name: 'Long recording provider' }).click();
    await page.getByRole('option', { name: 'Soniox · 1× weight' }).click();
    await page.getByRole('button', { name: 'Save 2 batches' }).click();
    await expect(page.getByText(/Could not confirm the second batch/)).toBeVisible();
    await expect(page.getByText('Recording new-first', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Select Call second_20261017_003100.wav' })).toBeChecked();
    await page.getByRole('button', { name: 'Save batch', exact: true }).click();
    await expect(page.getByText('Saved for later', { exact: true })).toHaveCount(2);
    expect(fixture.writes.map(write => [write.provider, write.recordingIds])).toEqual([
        ['gemini', ['new-first']], ['soniox', ['new-second']], ['soniox', ['new-second']],
    ]);
    expect(fixture.unexpected).toEqual([]);
});

test('an older saved batch over the provider limit can release longer recordings into a separate draft', async ({ page }) => {
    const dateKey = '2026-10-17';
    const recordings = [waitingRecording('short', dateKey, 60), waitingRecording('long', dateKey, 1801)];
    const fixture = await mockBatchWorkspace(page, { longRecording: true, batches: [{
        id: 'old', name: 'Saved calls', dateKey, provider: 'gemini', model: 'gemini-3.5-transcribe',
        recordingIds: ['short', 'long'], recordings: recordings.map(item => ({ ...item, status: 'pending' })),
        totalDuration: 1861, completedCount: 0, failedCount: 0, status: 'draft',
        createdAt: recordings[0].recordedAt, updatedAt: recordings[0].recordedAt,
    }] });
    await page.getByRole('tab', { name: /Saved batches/ }).click();
    await expect(page.getByRole('button', { name: 'Start batch' })).toBeDisabled();
    await page.getByRole('button', { name: 'Edit batch' }).click();
    await page.getByRole('button', { name: 'Long recording provider' }).click();
    await page.getByRole('option', { name: 'Soniox · 1× weight' }).click();
    await page.getByRole('button', { name: 'Save 2 batches' }).click();
    await expect(page.getByText('Saved for later', { exact: true })).toHaveCount(2);
    expect(fixture.writes.map(write => [write.action, write.provider, write.recordingIds])).toEqual([
        ['edit', 'gemini', ['short']], [undefined, 'soniox', ['long']],
    ]);
    expect(fixture.unexpected).toEqual([]);
});
