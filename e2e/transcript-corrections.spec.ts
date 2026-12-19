import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { expect, test, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });
test.setTimeout(90_000);
const id = '507f1f77bcf86cd799439011';
const privateOriginal = 'Provider-only synthetic original retained in the editor history.';
const originalText = 'Send the fictional shipment on Fridey.';
const correctedText = 'Send the fictional shipment on Friday. Café മലയാളം.';
let assets: Promise<Map<string, string>> | undefined;
type Call = { name: string; args: unknown[] };
type FixtureRecording = ReturnType<typeof recordingFixture>;

function recordingFixture() {
    return { id, authSubject: 'owner-a', contactName: 'Synthetic customer', phoneNumber: '', r2Key: 'synthetic/audio.wav',
        fileName: 'synthetic-conversation.wav', standardizedDisplayName: 'Synthetic conversation', fileSize: 8044,
        mimeType: 'audio/wav', duration: 1, recordedAt: '2030-01-01T10:00:00Z', createdAt: '2030-01-01T10:00:00Z', updatedAt: '2030-01-01T10:00:00Z',
        transcriptionStatus: 'completed', transcriptionProvider: 'soniox', transcriptionModel: 'synthetic',
        summary: 'A synthetic summary generated before the latest corrections.',
        tags: [] as string[], isStarred: false, isArchived: false, transcriptRevision: 'a'.repeat(64), transcriptEditVersion: 1,
        speakerNames: {} as Record<string, string>, derivedContentStale: {} as Record<string, boolean>,
        fullTranscript: [
            { speakerId: 'A', text: originalText, start: 0, end: 0.5 },
            { speakerId: 'B', text: 'The fictional customer confirms the delivery address.', start: 0.5, end: 1 },
        ] };
}

async function fixtureAssets() {
    assets ??= (async () => {
        const require = createRequire(import.meta.url);
        const esbuild = createRequire(require.resolve('tsx/package.json'))('esbuild') as { build(options: object): Promise<{ outputFiles: { text: string }[] }> };
        type Plugin = {
            onResolve(options: { filter: RegExp }, callback: (args: { path: string }) => { path: string; namespace: string }): void;
            onLoad(options: { filter: RegExp; namespace: string }, callback: (args: { path: string }) => { contents: string; loader: string; resolveDir: string }): void;
        };
        const modules = {
            auth: `export function useUser(){return{user:{id:'owner-a'}}}`,
            profile: `export function useUserProfile(){return{userProfile:{role:'user'}}}`,
            team: `export function useTeamPolicy(){return{enabled:false}}`,
            actions: `async function call(name,args){const response=await fetch('/__correction-action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,args})});return response.json()}
                export const getTranscriptEditorAction=(...args)=>call('getTranscriptEditorAction',args);
                export const saveTranscriptCorrectionsAction=(...args)=>call('saveTranscriptCorrectionsAction',args);
                export const refreshCorrectedTranscriptAction=(...args)=>call('refreshCorrectedTranscriptAction',args);
                export const getRecordingDetailsAction=(...args)=>call('getRecordingDetailsAction',args);
                export const updateRecordingAction=(...args)=>call('updateRecordingAction',args);`,
        };
        const bundle = await esbuild.build({
            stdin: { resolveDir: process.cwd(), sourcefile: 'correction-fixture.tsx', loader: 'tsx', contents: `
                import React,{useState}from'react';import{createRoot}from'react-dom/client';import{SWRConfig}from'swr';
                import{ToastProvider}from'./src/components/toast-provider';
                import{RecordingContent}from'./src/components/recording-view/recording-content';
                import{RecordingOrganization}from'./src/components/recording-view/recording-organization';
                import{TranscriptEditor}from'./src/components/recording-view/transcript-editor';
                import{OrganizationFilters}from'./src/components/recordings/organization-filters';
                function App(){const[recording,setRecording]=useState(window.initialCorrectionRecording);
                    const[filters,setFilters]=useState({archiveState:'active',tags:[]});
                    window.correctionRecording=recording;window.correctionFilters=filters;
                    const filter=updates=>{window.correctionFilterChanges.push(updates);setFilters(current=>({...current,
                        ...('archive'in updates?{archiveState:updates.archive||'active'}:{}),
                        ...('starred'in updates?{isStarred:updates.starred==='true'?true:undefined}:{}),
                        ...('tags'in updates?{tags:updates.tags?.split(',')||[]}:{})}))};
                    return <SWRConfig value={{provider:()=>new Map(),revalidateOnFocus:false,shouldRetryOnError:false}}><ToastProvider>
                        <main className="mx-auto flex h-screen max-w-5xl flex-col gap-3 p-3 md:p-6">
                            <h1 className="shrink-0 text-xl font-semibold">Conversation workspace</h1>
                            <section aria-label="Archive filters" className="shrink-0"><OrganizationFilters {...filters} onChange={filter}/></section>
                            <div className="min-h-0 flex-1"><RecordingContent recording={recording} playbackUrl={null} playbackOwnerId="owner-a" workspace
                                transcriptTools={<><RecordingOrganization recording={recording} onUpdated={setRecording}/><TranscriptEditor recording={recording} actor="owner-a" onUpdated={setRecording}/></>}/></div>
                        </main></ToastProvider></SWRConfig>}
                createRoot(document.getElementById('root')).render(<App/>);` },
            bundle: true, write: false, format: 'esm', jsx: 'automatic', logLevel: 'silent', alias: { '@': path.resolve('src') },
            define: { 'process.env.NODE_ENV': '"development"', 'process.env': '{}' },
            plugins: [{ name: 'correction-fixture', setup(plugin: Plugin) {
                plugin.onResolve({ filter: /^(?:@\/lib\/auth\/client|@\/app\/actions\/(?:recordings|transcript-corrections)|\.\/use-user-profile|\.\/use-team-policy)$/ }, ({ path: module }) => ({
                    path: module.includes('/actions/') ? 'actions' : module.endsWith('use-user-profile') ? 'profile' : module.endsWith('use-team-policy') ? 'team' : 'auth', namespace: 'corrections',
                }));
                plugin.onLoad({ filter: /.*/, namespace: 'corrections' }, ({ path: module }) => ({ contents: modules[module as keyof typeof modules], loader: 'js', resolveDir: process.cwd() }));
            } }],
        });
        const css = await postcss([tailwind({ base: path.resolve('src'), optimize: false })]).process(await readFile('src/app/globals.css', 'utf8'), { from: path.resolve('src/app/globals.css') });
        return new Map([['fixture.js', bundle.outputFiles[0].text], ['fixture.css', css.css]]);
    })();
    return assets;
}

async function mockCorrections(page: Page, options: { rejectSave?: boolean } = {}) {
    const files = await fixtureAssets(), calls: Call[] = [], unexpected: string[] = [];
    let recording = recordingFixture();
    const audio = Buffer.alloc(8044, 128);
    audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVEfmt ', 8);
    audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
    audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(8000, 28); audio.writeUInt16LE(1, 32); audio.writeUInt16LE(8, 34);
    audio.write('data', 36); audio.writeUInt32LE(8000, 40);
    await page.addInitScript(() => { (window as unknown as { correctionFilterChanges: object[] }).correctionFilterChanges = []; });
    await page.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.pathname.startsWith('/__correction-assets/')) {
            const name = url.pathname.slice('/__correction-assets/'.length);
            return route.fulfill({ contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript', body: files.get(name)! });
        }
        if (url.pathname === `/api/recordings/${id}/play`) return route.fulfill({ json: { playbackUrl: '/__correction-audio.wav', expiresAt: Date.now() + 3600_000 } });
        if (url.pathname === '/__correction-audio.wav') return route.fulfill({ contentType: 'audio/wav', body: audio });
        if (url.pathname === '/__correction-action') {
            const call = request.postDataJSON() as Call; calls.push(call);
            let result: object;
            if (call.name === 'getTranscriptEditorAction') result = { success: true, version: recording.transcriptEditVersion, originalTexts: { 0: privateOriginal } };
            else if (call.name === 'saveTranscriptCorrectionsAction') {
                const patch = call.args[1] as { changes: { index: number; text?: string; reset?: boolean }[]; speakerNames: Record<string, string> };
                if (options.rejectSave) result = { success: false, error: 'This transcript changed. Keep your draft and reload before saving.' };
                else {
                    recording = structuredClone(recording);
                    for (const change of patch.changes) recording.fullTranscript[change.index].text = change.reset ? privateOriginal : change.text!;
                    recording.speakerNames = patch.speakerNames;
                    recording.transcriptEditVersion++; recording.transcriptRevision = 'b'.repeat(64);
                    recording.derivedContentStale = { summary: true, transliteration: true, embedding: true };
                    recording.updatedAt = '2030-01-01T10:01:00Z';
                    result = { success: true, recording };
                }
            } else if (call.name === 'refreshCorrectedTranscriptAction') result = { success: true, message: 'AI refresh queued.' };
            else if (call.name === 'getRecordingDetailsAction') result = { recording };
            else if (call.name === 'updateRecordingAction') {
                recording = { ...recording, ...call.args[1] as Partial<FixtureRecording> };
                result = { success: true, recording };
            } else { unexpected.push(call.name); return route.abort(); }
            return route.fulfill({ json: result });
        }
        if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/__correction-assets/fixture.css"></head><body><div id="root"></div><script>window.initialCorrectionRecording=${JSON.stringify(recording)}</script><script type="module" src="/__correction-assets/fixture.js"></script></body></html>` });
        unexpected.push(url.pathname); return route.abort();
    });
    await page.goto('/__correction-fixture');
    return { calls, unexpected };
}

async function expectNoOverflow(page: Page) {
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
        wide: [...document.querySelectorAll<HTMLElement>('main *')].filter(element => element.getBoundingClientRect().right > innerWidth + 1)
            .slice(0, 8).map(element => ({ tag: element.tagName, className: element.className, right: element.getBoundingClientRect().right })) }));
    expect(layout.scrollWidth <= layout.width, JSON.stringify(layout)).toBe(true);
}

for (const width of [375, 1280]) {
    test(`canonical corrections, speaker names and explicit AI refresh remain usable at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        const fixture = await mockCorrections(page);
        const viewer = page.getByTestId('transcript-content');
        await expect(viewer).toContainText(originalText);
        await expect(page.getByText(privateOriginal, { exact: true })).toHaveCount(0);
        await page.getByRole('button', { name: 'Edit transcript', exact: true }).click();
        await page.getByRole('textbox', { name: 'Name for Speaker 1', exact: true }).fill('Fictional customer');
        await page.getByRole('textbox', { name: 'Corrected segment text', exact: true }).fill(correctedText);
        await page.getByText('Original text', { exact: true }).click();
        await expect(page.getByText(privateOriginal, { exact: true })).toBeVisible();
        await page.getByText('Original text', { exact: true }).click();
        await page.getByRole('button', { name: 'Save corrections', exact: true }).click();
        await expect(page.getByText('Corrections saved.', { exact: true })).toBeVisible();
        await expect(viewer).toContainText(correctedText);
        await expect(viewer.getByText('Fictional customer', { exact: true })).toBeVisible();
        await expect(page.getByText('The summary was generated before the latest corrections. Refresh AI outputs to update it.', { exact: true })).toBeVisible();
        expect(fixture.calls.filter(call => call.name === 'refreshCorrectedTranscriptAction')).toEqual([]);
        const save = fixture.calls.find(call => call.name === 'saveTranscriptCorrectionsAction')!;
        expect(save.args).toEqual([id, { expectedActor: 'owner-a', expectedRevision: 'a'.repeat(64), expectedVersion: 1,
            speakerNames: { A: 'Fictional customer' }, changes: [{ index: 0, text: correctedText }] }]);
        await page.screenshot({ path: `/tmp/callery-corrections-${width}.png`, fullPage: true, animations: 'disabled' });
        await expectNoOverflow(page);
        await page.getByRole('button', { name: 'Refresh AI outputs', exact: true }).click();
        await page.getByRole('combobox', { name: 'Outputs to refresh', exact: true }).selectOption('search');
        expect(fixture.calls.filter(call => call.name === 'refreshCorrectedTranscriptAction')).toHaveLength(0);
        await page.getByRole('button', { name: 'Confirm AI refresh', exact: true }).click();
        await expect(page.getByText('AI refresh queued.', { exact: true })).toBeVisible();
        await page.getByRole('button', { name: 'Refresh AI outputs', exact: true }).click();
        await page.getByRole('combobox', { name: 'Outputs to refresh', exact: true }).selectOption('all');
        expect(fixture.calls.filter(call => call.name === 'refreshCorrectedTranscriptAction')).toHaveLength(1);
        await page.getByRole('button', { name: 'Confirm AI refresh', exact: true }).click();
        await expect.poll(() => fixture.calls.filter(call => call.name === 'refreshCorrectedTranscriptAction').length).toBe(2);
        expect(fixture.calls.filter(call => call.name === 'refreshCorrectedTranscriptAction').map(call => call.args)).toEqual([
            [id, { expectedActor: 'owner-a', expectedRevision: 'b'.repeat(64), mode: 'search' }],
            [id, { expectedActor: 'owner-a', expectedRevision: 'b'.repeat(64), mode: 'all' }],
        ]);
        expect(fixture.unexpected).toEqual([]);
    });

    test(`stale saves retain the draft and current transcript at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        const fixture = await mockCorrections(page, { rejectSave: true });
        await page.getByRole('button', { name: 'Edit transcript', exact: true }).click();
        const draft = page.getByRole('textbox', { name: 'Corrected segment text', exact: true });
        await draft.fill('Keep this unpublished synthetic draft.');
        if (width < 768) {
            await page.getByRole('tab', { name: 'Summary' }).click();
            await page.getByRole('tab', { name: 'Transcript' }).click();
            await expect(draft).toHaveValue('Keep this unpublished synthetic draft.');
            await page.setViewportSize({ width: 1280, height: 900 });
            await expect(draft).toHaveValue('Keep this unpublished synthetic draft.');
            await page.setViewportSize({ width, height: 900 });
        }
        await page.getByRole('button', { name: 'Save corrections', exact: true }).click();
        await expect(page.getByRole('alert')).toHaveText('This transcript changed. Keep your draft and reload before saving.');
        await expect(draft).toHaveValue('Keep this unpublished synthetic draft.');
        await expect(page.getByTestId('transcript-content')).toContainText(originalText);
        await expect(page.getByTestId('transcript-content')).not.toContainText('Keep this unpublished synthetic draft.');
        expect(fixture.calls.filter(call => call.name === 'refreshCorrectedTranscriptAction')).toEqual([]);
        expect(fixture.unexpected).toEqual([]);
    });

    test(`tags, stars, archive and combined all-tag filters work at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        const fixture = await mockCorrections(page);
        await page.getByRole('button', { name: 'Edit tags', exact: true }).click();
        await page.getByLabel('Tags, one per line', { exact: true }).fill('work\nWORK\nfollow-up');
        await page.getByRole('button', { name: 'Save tags', exact: true }).click();
        await expect.poll(() => fixture.calls.filter(call => call.name === 'updateRecordingAction').length).toBe(1);
        expect(fixture.calls.find(call => call.name === 'updateRecordingAction')!.args).toEqual([id, { tags: ['WORK', 'follow-up'], expectedTags: [] }, 'owner-a']);
        await page.getByRole('button', { name: 'Star', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Starred', exact: true })).toHaveAttribute('aria-pressed', 'true');
        await page.getByRole('button', { name: 'Archive', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Unarchive', exact: true })).toBeVisible();
        const filters = page.getByRole('region', { name: 'Archive filters', exact: true });
        await filters.getByLabel('Archive view', { exact: true }).selectOption('archived');
        await filters.getByRole('button', { name: 'Starred only', exact: true }).click();
        await filters.getByLabel('Filter tags', { exact: true }).fill('Work\nwork\nfollow-up');
        await filters.getByRole('button', { name: 'Apply tags', exact: true }).click();
        expect(await page.evaluate(() => (window as unknown as { correctionFilters: object }).correctionFilters)).toEqual({ archiveState: 'archived', isStarred: true, tags: ['work', 'follow-up'] });
        await filters.getByLabel('Archive view', { exact: true }).selectOption('all');
        await filters.getByRole('button', { name: 'Starred only', exact: true }).click();
        await filters.getByLabel('Filter tags', { exact: true }).fill('');
        await filters.getByRole('button', { name: 'Apply tags', exact: true }).click();
        expect(await page.evaluate(() => (window as unknown as { correctionFilters: object }).correctionFilters)).toEqual({ archiveState: 'all', isStarred: undefined, tags: [] });
        await expectNoOverflow(page);
        expect(fixture.unexpected).toEqual([]);
    });
}
