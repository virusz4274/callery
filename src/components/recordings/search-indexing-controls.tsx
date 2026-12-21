'use client';

import { useRef, useState } from 'react';
import useSWR from 'swr';
import { Button } from '@heroui/react';
import { getSearchIndexingStatusAction, startSearchIndexingAction } from '@/app/actions/search-indexing';
import { useUser } from '@/lib/auth/client';
import type { SearchIndexingScope } from '@/lib/search/types';

export function SearchIndexingControls({ scope, onUpdated }: { scope: SearchIndexingScope; onUpdated: () => void }) {
    const { user } = useUser();
    const [confirmation, setConfirmation] = useState<{ key: string; maximum: number }>();
    const [requests, setRequests] = useState<Record<string, { pending: boolean; error?: string; message?: string }>>({});
    const inFlight = useRef(new Set<string>());
    const awaitingCompletion = useRef(new Set<string>());
    const key = JSON.stringify([user?.id, scope]);
    const { data, error, mutate, isLoading } = useSWR(user ? ['search-indexing', key] : null, async () => {
        const result = await getSearchIndexingStatusAction(scope, user?.id);
        if (!result.success) throw new Error(result.error);
        return result.status;
    }, { shouldRetryOnError: false, refreshInterval: status => status && (status.queued || status.running) ? 5000 : 0,
        onSuccess: status => {
            // Changing filters already runs a search. Idle queue checks must
            // only refresh results once after indexing work in this scope.
            if (status.queued || status.running) awaitingCompletion.current.add(key);
            else if (awaitingCompletion.current.delete(key)) onUpdated();
        } });
    const active = requests[key];
    const confirming = confirmation?.key === key;
    const available = data?.available ?? data?.eligible ?? 0;
    const begin = async () => {
        if (!user || !confirmation || !confirming || inFlight.current.has(key)) return;
        inFlight.current.add(key);
        const update = (result: { pending: boolean; error?: string; message?: string }) =>
            setRequests(previous => ({ ...previous, [key]: result }));
        update({ pending: true });
        try {
            const result = await startSearchIndexingAction(scope, user.id, confirmation.maximum);
            if (!result.success) update({ pending: false, error: result.error });
            else {
                // A short batch may finish before the first status poll.
                if (result.queued || result.alreadyReady) awaitingCompletion.current.add(key);
                update({ pending: false, message: [
                    `${result.queued} recording${result.queued === 1 ? '' : 's'} queued for indexing.`,
                    result.alreadyReady && `${result.alreadyReady} already indexed.`,
                    result.needsReview && `${result.needsReview} ${result.needsReview === 1 ? 'needs' : 'need'} administrator review before retrying.`,
                ].filter(Boolean).join(' ') });
            }
            setConfirmation(current => current?.key === key ? undefined : current);
        } catch {
            update({ pending: false, error: 'Could not confirm indexing. Refresh the queue status before retrying.' });
        } finally {
            inFlight.current.delete(key);
            void mutate().catch(() => {});
        }
    };
    if (!user) return null;
    return <div className="space-y-2 rounded-lg border border-border p-3 text-sm">
        <p className="font-medium">Index saved transcripts</p>
        <p className="text-muted">Make existing recordings searchable by meaning without transcribing audio again. Your contact, date, archive, star and tag filters apply. Search terms do not limit indexing.</p>
        {isLoading && <p role="status">Checking indexing status…</p>}
        {data && <>
            <p role="status">{data.eligible} recordings need indexing in this view. Your workspace queue: {data.queued} waiting, {data.running} running.</p>
            {data.needsReview > 0 && <p role="status" className="text-warning">{data.needsReview} indexing jobs need administrator review. Uncertain provider requests are not repeated automatically.</p>}
            {!data.ready && <p role="status" className="text-muted">{data.message}</p>}
            {confirming ? <div className="space-y-2">
                <p>Index up to {confirmation.maximum} of the newest eligible saved transcripts matching these filters using the configured embedding provider? Provider charges may apply. Original audio, transcripts and summaries stay unchanged.</p>
                <div className="flex flex-wrap gap-2"><Button className="min-h-11" isPending={active?.pending} isDisabled={active?.pending || !data.ready} onPress={begin}>Start indexing</Button>
                    <Button variant="ghost" className="min-h-11" isDisabled={active?.pending} onPress={() => setConfirmation(undefined)}>Cancel</Button></div>
            </div> : <Button variant="secondary" className="min-h-11" isDisabled={!data.ready || !available || Boolean(active?.pending)}
                onPress={() => setConfirmation({ key, maximum: Math.min(available, data.batchSize) })}>Index next {Math.min(available, data.batchSize)} recordings</Button>}
        </>}
        {(error || active?.error) && <p role="alert" className="text-danger">{active?.error || (error instanceof Error ? error.message : 'Could not check indexing.')}</p>}
        {active?.message && <p role="status">{active.message}</p>}
        <Button variant="ghost" className="min-h-11" onPress={() => { void mutate(); }} isDisabled={active?.pending}>Refresh indexing status</Button>
    </div>;
}
