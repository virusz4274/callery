'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { Button, Surface } from '@heroui/react';
import { getProcessingQueueStatus, reconcileProcessingQueueReview, saveProcessingQueueLimits } from '@/app/actions/processing-queue';
import { ClientFormattedDate } from '@/components/client-formatted-date';
import type { ProcessingLimits } from '@/lib/processing-coordinator';
import { formatDistanceToNow } from 'date-fns';

export function ProcessingQueueSettings() {
    const { data, error, mutate } = useSWR('admin-processing-queue', () => getProcessingQueueStatus(), { refreshInterval: 10_000, shouldRetryOnError: false });
    const refresh = async () => { await mutate(); };
    const blockedProviders = data?.providerCapacity.filter(provider => provider.atCapacity || provider.cooldownUntil) ?? [];
    const sharedProviderCapacityReached = data && data.waiting >= data.limits.asyncGlobal;
    return <Surface variant="default" className="space-y-4 rounded-xl border border-border p-5">
        <h2 className="text-lg font-semibold">Processing capacity</h2>
        {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-danger">Could not refresh processing status.<Button variant="secondary" onPress={() => void refresh().catch(() => {})}>Retry</Button></div>}
        {data ? <>
            <p role="status" className="text-sm tabular-nums text-muted">{data.active} of {data.limits.active} active slots in use. {data.waiting} awaiting providers. {data.review} needing review.</p>
            {data.backlog ? <p className="text-sm tabular-nums text-muted">
                {data.backlog.count.toLocaleString()}{data.backlog.more ? '+' : ''} queued.
                {data.backlog.oldestAt && <> Oldest job queued {formatDistanceToNow(new Date(data.backlog.oldestAt), { addSuffix: true })}.</>}
            </p> : <p className="text-sm text-muted">Queue age unavailable.</p>}
            <ActiveLimitForm live={data.limits.active} configured={data.configuredLimits.active} max={data.ceilings.active} onSaved={refresh} />
            {(sharedProviderCapacityReached || blockedProviders.length > 0) && <div role="status" className="space-y-2 rounded-lg border border-warning/30 p-3 text-sm">
                <h3 className="font-medium">Provider availability</h3>
                {sharedProviderCapacityReached && <p>The shared provider limit is full. New submissions wait for a slot to open.</p>}
                {blockedProviders.length > 0 && <ul className="space-y-1.5">
                    {blockedProviders.map(provider => <li key={provider.provider}>
                        <div><strong>{providerNames[provider.provider] ?? provider.provider}</strong> {provider.atCapacity ? 'is at capacity.' : 'has paused new submissions.'} {provider.waiting} of {provider.limit} outstanding slots in use.</div>
                        {provider.cooldownUntil && <p className="text-muted">New submissions can resume after <ClientFormattedDate date={provider.cooldownUntil} formatString="PPp" />.</p>}
                    </li>)}
                </ul>}
            </div>}
            <details className="border-t border-border pt-2">
                <summary className="min-h-11 cursor-pointer rounded py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-accent">Advanced provider limits</summary>
                <ProviderLimitsForm live={data.limits} configured={data.configuredLimits} max={data.ceilings.async} onSaved={refresh} />
            </details>
            {data.reviews.length > 0 && <div className="space-y-3 border-t border-border pt-4">
                <h3 className="font-medium">Provider outcomes needing review</h3>
                <p className="text-sm text-muted">Check the provider dashboard before confirming. Confirmation releases any unused audio allowance and lets the user retry. The provider may charge again for a retry. Leave uncertain requests here.</p>
                {data.review > data.reviews.length && <p className="text-sm text-muted">Showing {data.reviews.length} of {data.review} reviews.</p>}
                {data.reviews.map(item => <ReviewCapacity key={`${item.jobId}:${item.attemptId}:${item.transcriptIssue ?? ''}`} item={item} onSaved={refresh} />)}
            </div>}
            <ScheduledJobs schedules={data.schedules} deletions={data.deletions} />
        </> : !error && <p role="status" className="text-sm text-muted">Loading processing limits…</p>}
    </Surface>;
}

type ScheduleStatus = Pick<Awaited<ReturnType<typeof getProcessingQueueStatus>>, 'schedules' | 'deletions'>;

const scheduleNames = { ingestion: 'Recording recovery', uploads: 'Upload and deletion recovery', retention: 'Retention cleanup' };
const scheduleStates = { healthy: 'On schedule', overdue: 'Overdue', failed: 'Latest run had errors', unknown: 'No run recorded' };

function ScheduledJobs({ schedules, deletions }: ScheduleStatus) {
    return <section className="space-y-2 border-t border-border pt-4" aria-labelledby="processing-scheduled-jobs">
        <h3 id="processing-scheduled-jobs" className="font-medium">Scheduled jobs</h3>
        {schedules ? <dl className="space-y-2 text-sm">
            {schedules.map(({ task, state, lastSucceededAt, lastFailedAt }) => (
                <div key={task} className="grid gap-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] sm:gap-3">
                    <dt>{scheduleNames[task]}</dt>
                    <dd className="text-muted">
                        <span className={state === 'failed' || state === 'overdue' ? 'font-semibold text-foreground' : 'font-medium'}>{scheduleStates[state]}</span>
                        {state === 'failed' && lastFailedAt && <> on <ClientFormattedDate date={lastFailedAt} formatString="PPp" /></>}
                        {lastSucceededAt && <div>Last success <ClientFormattedDate date={lastSucceededAt} formatString="PPp" /></div>}
                    </dd>
                </div>
            ))}
        </dl> : <p className="text-sm text-muted">Scheduled job history unavailable.</p>}
        {deletions ? <p className="text-sm tabular-nums text-muted">
            {deletions.count.toLocaleString()}{deletions.more ? '+' : ''} recording {deletions.count === 1 ? 'deletion' : 'deletions'} pending.
            {deletions.oldestAt && <> Oldest deletion requested {formatDistanceToNow(new Date(deletions.oldestAt), { addSuffix: true })}.</>}
        </p> : <p className="text-sm text-muted">Recording deletion backlog unavailable.</p>}
    </section>;
}

const providerNames: Record<string, string> = { soniox: 'Soniox', elevenlabs: 'ElevenLabs', gemini: 'Gemini', openai_compat: 'OpenAI-compatible' };

function ReviewCapacity({ item, onSaved }: { item: Awaited<ReturnType<typeof getProcessingQueueStatus>>['reviews'][number]; onSaved: () => Promise<void> }) {
    const [checked, setChecked] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    return <div className="space-y-2 rounded-lg border border-warning/30 p-3">
        <p className="break-all text-sm">Recording {item.recordingId}</p>
        {item.transcriptIssue && <p className="text-sm">{item.transcriptIssue === 'empty_transcript'
            ? 'The provider returned no transcript text.' : 'The transcript exceeded the processing limits.'} Callery could not save a transcript for this attempt.</p>}
        <details className="text-sm text-muted"><summary className="cursor-pointer py-2">Request identifiers</summary><p className="break-all">Account: {item.owner}<br />Job: {item.jobId}<br />Attempt: {item.attemptId}</p></details>
        <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />
            {item.transcriptIssue ? 'I verified that Callery saved no usable transcript for this attempt.'
                : 'I verified with the provider that this request failed without delivering a result.'}
        </label>
        <Button variant="secondary" className="min-h-11" isDisabled={!checked || pending} onPress={() => {
            setPending(true); setError('');
            void reconcileProcessingQueueReview({ jobId: item.jobId, attemptId: item.attemptId, verifiedNoDelivery: true }).then(onSaved).catch(() => setError('The review changed or could not be saved. Reload before trying again.')).finally(() => setPending(false));
        }}>Confirm failure and release lock</Button>{error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </div>;
}

const numberInputClassName = 'min-h-11 rounded-lg border border-border bg-background px-3 text-base tabular-nums focus-visible:outline-2 focus-visible:outline-accent';

function useLimitSave(onSaved: () => Promise<void>) {
    const [status, setStatus] = useState<'idle' | 'pending' | 'saved' | 'error'>('idle');
    return { status, clear: () => setStatus('idle'), save: async (changes: Partial<ProcessingLimits>) => {
        setStatus('pending');
        try {
            await saveProcessingQueueLimits(changes);
        } catch {
            setStatus('error');
            return false;
        }
        await onSaved().catch(() => {});
        setStatus('saved');
        return true;
    } };
}

function ActiveLimitForm({ live, configured, max, onSaved }: { live: number; configured: number; max: number; onSaved: () => Promise<void> }) {
    const [draft, setDraft] = useState<string | null>(null);
    const { status, clear, save } = useLimitSave(onSaved);
    const value = draft ?? String(live);
    const active = Number(value);
    const canSave = Number.isInteger(active) && active >= 1 && active <= max && active !== configured;
    return <form className="space-y-2" onSubmit={event => {
        event.preventDefault();
        if (canSave && status !== 'pending') void save({ active }).then(saved => { if (saved) setDraft(null); });
    }}>
        <label htmlFor="processing-active-limit" className="block text-sm font-medium">Active processing jobs</label>
        <div className="flex flex-wrap items-center gap-2">
            <input id="processing-active-limit" required type="number" min={1} max={max} step={1} value={value} disabled={status === 'pending'}
                aria-describedby="processing-active-help" onChange={event => { setDraft(event.target.value); clear(); }} className={`${numberInputClassName} w-24`} />
            <Button type="submit" variant="primary" className="min-h-11" isPending={status === 'pending'} isDisabled={!canSave}>Save active limit</Button>
        </div>
        <p id="processing-active-help" className="text-sm text-muted">Safe range 1–{max} jobs. Changes apply as soon as you save. Running jobs can finish if you lower the limit.</p>
        {configured !== live && <p className="text-sm text-warning">The saved limit is {configured}. This runtime currently allows {live}.</p>}
        {status === 'saved' && <p role="status" className="text-sm text-muted">Active limit saved.</p>}
        {status === 'error' && <p role="alert" className="text-sm text-danger">Could not save the active limit. Check the safe range and try again.</p>}
    </form>;
}

const providerFields = [{ key: 'asyncGlobal', label: 'Total awaiting providers' },
    { key: 'asyncPerProvider', label: 'Awaiting one provider' }, { key: 'asyncPerOwner', label: 'Awaiting per account' }] as const;
type ProviderLimitKey = typeof providerFields[number]['key'];

function ProviderLimitsForm({ live, configured, max, onSaved }: { live: ProcessingLimits; configured: ProcessingLimits; max: number; onSaved: () => Promise<void> }) {
    const [draft, setDraft] = useState<Partial<Record<ProviderLimitKey, string>>>({});
    const { status, clear, save } = useLimitSave(onSaved);
    const changes: Partial<ProcessingLimits> = {};
    let valid = true;
    for (const { key } of providerFields) {
        if (draft[key] === undefined) continue;
        const value = Number(draft[key]);
        if (!Number.isInteger(value) || value < 1 || value > max) valid = false;
        if (value !== configured[key]) changes[key] = value;
    }
    const canSave = valid && Object.keys(changes).length > 0;
    return <form className="space-y-3 pb-1" onSubmit={event => {
        event.preventDefault();
        if (canSave && status !== 'pending') void save(changes).then(saved => { if (saved) setDraft({}); });
    }}>
        <p id="processing-provider-help" className="text-sm text-muted">Safe range 1–{max} per field. Provider limits apply while Callery waits for transcription results.</p>
        <div className="grid gap-3 sm:grid-cols-3">
            {providerFields.map(({ key, label }) => <div key={key} className="space-y-1 text-sm">
                <label htmlFor={`processing-${key}`} className="block font-medium">{label}</label>
                <input id={`processing-${key}`} required type="number" min={1} max={max} step={1} value={draft[key] ?? String(live[key])} disabled={status === 'pending'}
                    aria-describedby="processing-provider-help" onChange={event => { setDraft(previous => ({ ...previous, [key]: event.target.value })); clear(); }} className={`${numberInputClassName} w-full`} />
                {configured[key] !== live[key] && <span className="block text-muted">Saved limit {configured[key]}, currently allowing {live[key]}.</span>}
            </div>)}
        </div>
        <Button type="submit" variant="secondary" className="min-h-11" isPending={status === 'pending'} isDisabled={!canSave}>Save provider limits</Button>
        {status === 'saved' && <p role="status" className="text-sm text-muted">Provider limits saved.</p>}
        {status === 'error' && <p role="alert" className="text-sm text-danger">Could not save provider limits. Check the safe range and try again.</p>}
    </form>;
}
