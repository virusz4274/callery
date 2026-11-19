import { useEffect, useState } from 'react';
import { Button, Spinner } from '@heroui/react';
import { authFetch } from '@/lib/api-client';
import type { UsageStatementEntry, UsageStatementResponse } from '@/lib/billing/public-types';

const titles: Record<UsageStatementEntry['kind'], string> = {
    wallet_funded: 'Usage credit added',
    wallet_refunded: 'Usage credit refunded',
    storage: 'Storage usage',
    transcription: 'Transcription usage',
    transcription_released: 'Transcription hold released',
};

function usd(micros: number) {
    const remainder = String(micros % 1_000_000).padStart(6, '0');
    const fraction = remainder.slice(0, 2) + remainder.slice(2).replace(/0+$/, '');
    return `$${Math.floor(micros / 1_000_000).toLocaleString()}.${fraction}`;
}

function statementAmount(entry: UsageStatementEntry) {
    const sign = entry.kind === 'wallet_funded' ? '+' : entry.kind === 'transcription_released' ? '' : '−';
    return `${sign}${usd(entry.amountMicros)}`;
}

function StatementEntry({ entry }: { entry: UsageStatementEntry }) {
    const date = new Date(entry.date).toLocaleDateString();
    const windowDate = (value: string) => new Date(value).toLocaleDateString(undefined, { timeZone: 'UTC' });
    return <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-3">
        <div>
            <p className="font-medium">{titles[entry.kind]}</p>
            <p className="text-sm text-muted">
                {entry.kind === 'storage' ? <><time dateTime={entry.date}>{windowDate(entry.date)}</time> to <time dateTime={entry.periodEnd}>{windowDate(entry.periodEnd)}</time> (UTC)</> : <time dateTime={entry.date}>{date}</time>}
                {'weightedSeconds' in entry && ` · ${Math.floor(entry.weightedSeconds / 60)}m ${entry.weightedSeconds % 60}s weighted`}
            </p>
            {entry.kind === 'wallet_funded' && entry.otherReversedMicros !== undefined &&
                <p className="text-sm text-muted">{usd(entry.otherReversedMicros)} of this credit was reversed.</p>}
        </div>
        <p className="text-right font-medium tabular-nums">{statementAmount(entry)}</p>
    </li>;
}

export function UsageStatementCard() {
    const [pages, setPages] = useState<string[]>([]);
    const [expanded, setExpanded] = useState(false);
    const [refresh, setRefresh] = useState(0);
    const [result, setResult] = useState<{ cursor?: string; refresh: number; data?: UsageStatementResponse; error?: true }>();
    const cursor = pages.at(-1);
    const active = result?.cursor === cursor && result?.refresh === refresh ? result : undefined;
    const reloadRecent = () => {
        setPages([]);
        setRefresh(value => value + 1);
    };

    useEffect(() => {
        if (!expanded) return;
        const controller = new AbortController();
        const query = cursor ? `?${new URLSearchParams({ cursor })}` : '';
        void authFetch(`/api/billing/usage-statement${query}`, { signal: controller.signal }).then(async response => {
            if (!response.ok) throw new Error('Usage statement unavailable.');
            const data: UsageStatementResponse = await response.json();
            if (!controller.signal.aborted) setResult({ cursor, refresh, data });
        }).catch(() => {
            if (!controller.signal.aborted) setResult({ cursor, refresh, error: true });
        });
        return () => controller.abort();
    }, [cursor, expanded, refresh]);

    return <section aria-labelledby="usage-statement-title" className="space-y-4 rounded-xl border border-border p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
            <h4 id="usage-statement-title" className="font-semibold">Usage statement</h4>
            <Button variant="secondary" aria-expanded={expanded} onPress={() => {
                if (!expanded) reloadRecent();
                setExpanded(value => !value);
            }}>{expanded ? 'Hide statement' : 'View statement'}</Button>
        </div>
        {expanded && (
            !active ? <div className="flex justify-center py-4" role="status"><Spinner aria-label="Loading usage statement" /></div>
                : active.error ? <div className="flex flex-wrap items-center justify-between gap-3 text-sm" role="status">
                    <p>The usage statement could not load.</p>
                    <Button variant="secondary" onPress={reloadRecent}>Reload recent activity</Button>
                </div>
                : active.data && <>
                    <p className="text-sm tabular-nums"><span className="font-medium">{usd(active.data.availableMicros)}</span> available · <span className="font-medium">{usd(active.data.reservedMicros)}</span> reserved</p>
                    {active.data.migratedWallet && <p className="text-sm text-muted">Recording and storage deductions start with your move to prepaid billing. Earlier provider documents are in Billing history.</p>}
                    {active.data.entries.length
                        ? <>
                            <p className="text-sm text-muted">Recording dates show when work was accepted. Storage is grouped by usage window.</p>
                            <ul aria-label="Usage statement entries" className="divide-y divide-border border-y border-border">
                                {active.data.entries.map(entry => <StatementEntry key={entry.id} entry={entry} />)}
                            </ul>
                        </>
                        : <p className="text-sm text-muted">No prepaid usage activity on this page.</p>}
                    {(pages.length > 0 || active.data.nextCursor) && <nav aria-label="Usage statement pages" className="flex flex-wrap gap-2">
                        {pages.length > 0 && <Button variant="secondary" onPress={() => setPages(value => value.slice(0, -1))}>Newer activity</Button>}
                        {active.data.nextCursor && <Button variant="secondary" onPress={() => {
                            const nextCursor = active.data?.nextCursor;
                            if (nextCursor) setPages(value => value.at(-1) === nextCursor ? value : [...value, nextCursor]);
                        }}>Older activity</Button>}
                    </nav>}
                </>
        )}
    </section>;
}
