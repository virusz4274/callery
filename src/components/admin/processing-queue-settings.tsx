'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { Button, Surface } from '@heroui/react';
import { getProcessingQueueStatus, reconcileProcessingQueueReview, saveProcessingQueueLimits } from '@/app/actions/processing-queue';
import type { ProcessingLimits } from '@/lib/processing-coordinator';

export function ProcessingQueueSettings() {
    const { data, error, mutate } = useSWR('admin-processing-queue', () => getProcessingQueueStatus(), { refreshInterval: 10_000, shouldRetryOnError: false });
    return <Surface variant="default" className="space-y-4 rounded-xl border border-border p-5">
        <div><h2 className="text-lg font-semibold">Processing capacity</h2><p className="mt-1 text-sm text-muted">Control concurrent processing across this instance. Reducing a limit lets existing work finish.</p></div>
        {error ? <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-danger">Processing status is unavailable.<Button variant="secondary" onPress={() => void mutate()}>Retry</Button></div> : data ? <>
            <p role="status" className="text-sm text-muted">{data.active} active · {data.waiting} awaiting providers · {data.review} needing review</p>
            <LimitsForm key={JSON.stringify(data.limits)} initial={data.limits} onSaved={async () => { await mutate(); }} />
            {data.reviews.length > 0 && <div className="space-y-3 border-t border-border pt-4"><h3 className="font-medium">Provider outcomes needing review</h3><p className="text-sm text-muted">Check the provider dashboard before releasing capacity. A release does not retry processing or change billing.</p>{data.reviews.map(item => <ReviewCapacity key={`${item.jobId}:${item.attemptId}`} item={item} onSaved={async () => { await mutate(); }} />)}</div>}
        </> : <p role="status" className="text-sm text-muted">Loading processing limits…</p>}
    </Surface>;
}

function ReviewCapacity({ item, onSaved }: { item: { jobId: string; attemptId: string; recordingId: string; owner: string }; onSaved: () => Promise<void> }) {
    const [checked, setChecked] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    return <div className="space-y-2 rounded-lg border border-warning/30 p-3">
        <p className="break-all text-sm">Recording {item.recordingId}</p>
        <details className="text-sm text-muted"><summary className="cursor-pointer py-2">Request identifiers</summary><p className="break-all">Account: {item.owner}<br />Job: {item.jobId}<br />Attempt: {item.attemptId}</p></details>
        <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} />I checked the provider; this request has stopped.</label>
        <Button variant="secondary" className="min-h-11" isDisabled={!checked || pending} onPress={() => {
            setPending(true); setError('');
            void reconcileProcessingQueueReview({ jobId: item.jobId, attemptId: item.attemptId, providerStopped: true }).then(onSaved).catch(() => setError('The review changed or could not be saved. Reload before trying again.')).finally(() => setPending(false));
        }}>Release capacity</Button>{error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </div>;
}

function LimitsForm({ initial, onSaved }: { initial: ProcessingLimits; onSaved: () => Promise<void> }) {
    const [limits, setLimits] = useState(initial);
    const [pending, setPending] = useState(false);
    const [feedback, setFeedback] = useState('');
    const fields = [{ key: 'active', label: 'Active jobs', max: 4 }, { key: 'asyncGlobal', label: 'Waiting for providers, total', max: 8 },
        { key: 'asyncPerProvider', label: 'Waiting per provider', max: 8 }, { key: 'asyncPerOwner', label: 'Waiting per account', max: 8 }] as const;
    return <form className="space-y-3" onSubmit={event => {
        event.preventDefault(); setPending(true); setFeedback('');
        void saveProcessingQueueLimits(limits).then(async () => { setFeedback('Processing limits saved.'); await onSaved(); }).catch(() => setFeedback('Limits could not be saved. Use active jobs 1–4 and waiting limits 1–8, then try again.')).finally(() => setPending(false));
    }}><div className="grid gap-3 sm:grid-cols-2">{fields.map(field => <label key={field.key} className="space-y-1 text-sm"><span>{field.label}</span><input required type="number" min={1} max={field.max} value={limits[field.key]} onChange={event => setLimits({ ...limits, [field.key]: Number(event.target.value) })} className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base" /></label>)}</div>
        <Button type="submit" className="min-h-11" isDisabled={pending}>Save processing limits</Button>{feedback && <p role="status" className="text-sm text-muted">{feedback}</p>}
    </form>;
}
