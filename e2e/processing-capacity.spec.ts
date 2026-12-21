import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('active and advanced capacity edits save independently under live provider pressure', async ({ page }) => {
    const require = createRequire(import.meta.url);
    const esbuild = createRequire(require.resolve('tsx/package.json'))('esbuild') as { build(options: object): Promise<{ outputFiles: { text: string }[] }> };
    type Plugin = {
        onResolve(options: { filter: RegExp }, callback: () => { path: string; namespace: string }): void;
        onLoad(options: { filter: RegExp; namespace: string }, callback: () => { contents: string; loader: string }): void;
    };
    const { outputFiles } = await esbuild.build({
        stdin: { sourcefile: 'capacity-fixture.tsx', loader: 'tsx', resolveDir: process.cwd(), contents: `
            import { createRoot } from 'react-dom/client';
            import { ProcessingQueueSettings } from './src/components/admin/processing-queue-settings';
            createRoot(document.getElementById('root')).render(<ProcessingQueueSettings />);
        ` },
        bundle: true, write: false, format: 'esm', jsx: 'automatic', logLevel: 'silent',
        define: { 'process.env.NODE_ENV': '"development"' },
        plugins: [{ name: 'capacity-fixture', setup(plugin: Plugin) {
            plugin.onResolve({ filter: /^@\/app\/actions\/processing-queue$/ }, () => ({ path: 'capacity', namespace: 'fixture' }));
            plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ loader: 'js', contents: `
                export async function getProcessingQueueStatus() { return (await fetch('/fixture-capacity')).json(); }
                export async function saveProcessingQueueLimits(changes) {
                    const response = await fetch('/fixture-capacity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes) });
                    if (!response.ok) throw new Error('Could not save');
                }
                export async function reconcileProcessingQueueReview() {}
            ` }));
        } }],
    });
    const body = `<div id="root"></div><script type="module">${outputFiles[0].text}</script>`;
    let limits = { active: 2, asyncGlobal: 6, asyncPerProvider: 3, asyncPerOwner: 2 };
    const writes: unknown[] = [];
    await page.route('**/*', async route => {
        const request = route.request();
        if (new URL(request.url()).pathname === '/fixture-capacity') {
            if (request.method() === 'POST') {
                const changes = request.postDataJSON();
                writes.push(changes);
                limits = { ...limits, ...changes };
                return route.fulfill({ json: { success: true } });
            }
            const atCapacity = limits.asyncPerProvider <= 3;
            return route.fulfill({ json: { limits, configuredLimits: limits, ceilings: { active: 8, async: 20 }, active: 2, waiting: 3, review: 1,
                reviews: [{ jobId: 'job-fixture', attemptId: 'attempt-fixture', recordingId: 'recording-fixture', owner: 'owner-fixture', transcriptIssue: 'transcript_envelope_exceeded' }],
                backlog: { count: 1000, more: true, oldestAt: new Date(Date.now() - 30 * 60_000).toISOString() },
                deletions: { count: 2, more: false, oldestAt: new Date(Date.now() - 10 * 60_000).toISOString() },
                schedules: [{ task: 'ingestion', state: 'overdue', lastSucceededAt: '2026-11-01T12:00:00Z', lastFailedAt: null },
                    { task: 'retention', state: 'unknown', lastSucceededAt: null, lastFailedAt: null }],
                providerCapacity: [{ provider: 'soniox', waiting: 3, limit: limits.asyncPerProvider, atCapacity,
                    ...(atCapacity ? { cooldownUntil: '2099-01-01T00:00:00Z' } : {}) }] } });
        }
        return route.fulfill({ contentType: 'text/html', body });
    });

    await page.goto('/__processing-capacity-fixture');
    const active = page.getByRole('spinbutton', { name: 'Active processing jobs' });
    const provider = page.getByRole('spinbutton', { name: 'Awaiting one provider' });
    await expect(active).toHaveAttribute('max', '8');
    await expect(page.getByText(/queued\. Oldest job queued/)).toBeVisible();
    const scheduled = page.getByRole('region', { name: 'Scheduled jobs' });
    await expect(scheduled.getByText('Overdue', { exact: true })).toBeVisible();
    await expect(scheduled.getByText('No run recorded', { exact: true })).toBeVisible();
    await expect(scheduled.getByText(/2 recording deletions pending\. Oldest deletion requested/)).toBeVisible();
    await expect(page.getByText(/Soniox.*is at capacity/)).toBeVisible();
    await expect(page.getByText(/New submissions can resume after/)).toBeVisible();
    await expect(page.getByText(/The transcript exceeded the processing limits/)).toBeVisible();
    await expect(page.getByText(/provider may charge again for a retry/)).toBeVisible();
    const confirmReview = page.getByRole('button', { name: 'Confirm failure and release lock' });
    await expect(confirmReview).toBeDisabled();
    await page.getByRole('checkbox', { name: /Callery saved no usable transcript/ }).check();
    await expect(confirmReview).toBeEnabled();
    await expect(provider).toBeHidden();
    await active.fill('9');
    await expect(page.getByRole('button', { name: 'Save active limit' })).toBeDisabled();

    await page.getByText('Advanced provider limits', { exact: true }).click();
    await provider.fill('5');
    await active.fill('4');
    limits = { ...limits, asyncGlobal: 3 };
    await page.getByRole('button', { name: 'Save active limit' }).click();
    await expect(page.getByText('Active limit saved.', { exact: true })).toBeVisible();
    await expect(provider).toHaveValue('5');
    await expect(page.getByText(/The shared provider limit is full/)).toBeVisible();
    expect(writes).toEqual([{ active: 4 }]);

    limits = { ...limits, asyncGlobal: 9 };
    await page.getByRole('button', { name: 'Save provider limits' }).click();
    await expect(page.getByText('Provider limits saved.', { exact: true })).toBeVisible();
    await expect(page.getByRole('spinbutton', { name: 'Total awaiting providers' })).toHaveValue('9');
    await expect(active).toHaveValue('4');
    await expect(page.getByText(/Soniox.*is at capacity/)).toBeHidden();
    await expect(page.getByText(/The shared provider limit is full/)).toBeHidden();
    expect(writes).toEqual([{ active: 4 }, { asyncPerProvider: 5 }]);
});
