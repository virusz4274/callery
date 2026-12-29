import { useId, useMemo, useState } from 'react';
import { Button } from '@heroui/react';
import { ApiError, authFetchJson } from '@/lib/api-client';
import { protectedRecordingIds } from '@/lib/billing/storage-recovery-selection';
import { formatBytes } from './format';

type Recording = { id: string; name: string; bytes: number; createdAt: string; pinned: boolean; keep: boolean };
type Review = { version: string; deadline: string; capacityBytes: number; files: Recording[] };
const endpoint = '/api/billing/storage-recovery';
const dateTime = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const size = (bytes: number) => bytes < 1024 ? formatBytes(bytes) : formatBytes(bytes, 2) + ' (' + bytes.toLocaleString('en-US') + ' bytes)';
const pageSize = 8;

/** Never offer a different removal preview from the one the server calculated for the saved pins. */
export async function requestStorageReview(change?: { version: string; pinned: string[] }) {
    const review = await authFetchJson<Review>(endpoint, {
        cache: 'no-store',
        ...(change ? { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) } : { method: 'GET' }),
    });
    const { files, capacityBytes, deadline, version } = review;
    if (!version || typeof version !== 'string' || !Number.isFinite(Date.parse(deadline)) || !Array.isArray(files)
        || files.some(file => !file.id || typeof file.id !== 'string' || typeof file.name !== 'string' || !Number.isFinite(Date.parse(file.createdAt))
            || typeof file.pinned !== 'boolean' || typeof file.keep !== 'boolean')) throw new Error('Invalid storage review.');
    const pins = files.filter(file => file.pinned).map(file => file.id);
    const kept = protectedRecordingIds(files, capacityBytes, pins);
    if (change && (pins.length !== change.pinned.length || change.pinned.some(id => !pins.includes(id)))) {
        throw new Error('Storage priorities changed.');
    }
    if (files.some(file => kept.has(file.id) !== file.keep)) throw new Error('Storage review changed.');
    return review;
}

export function StorageRecovery({ deadline, onRefresh }: { deadline: string; onRefresh?: () => void }) {
    const sectionId = useId();
    const [review, setReview] = useState<Review>();
    const [pending, setPending] = useState<'loading' | 'saving'>();
    const [error, setError] = useState('');
    const [saved, setSaved] = useState(false);
    const due = review?.deadline ?? deadline;

    async function update(change?: { version: string; pinned: string[] }) {
        if (pending) return;
        setPending(change ? 'saving' : 'loading');
        setError('');
        try {
            setReview(await requestStorageReview(change));
            setSaved(Boolean(change));
        } catch (cause) {
            setReview(undefined);
            if (cause instanceof ApiError && [404, 409, 410].includes(cause.status)) {
                setError('Your recordings or storage coverage changed. Reload the list to check which files still need attention.');
                onRefresh?.();
            } else {
                setError(change ? 'We couldn’t confirm your changes. Reload the list to check your saved priorities.'
                    : 'We couldn’t load your recordings. Please try again.');
            }
        } finally {
            setPending(undefined);
        }
    }

    return <div className="space-y-3 text-sm leading-6">
        <p role="status">Your files exceed your covered storage. Add storage or download recordings before
            your 30-day recovery deadline on <time className="font-medium" dateTime={due}>{dateTime.format(new Date(due))}</time>.</p>
        <Button type="button" variant="secondary" size="sm" aria-expanded={Boolean(review)} aria-controls={sectionId}
            isPending={pending === 'loading'} isDisabled={pending === 'saving'} onPress={() => review ? setReview(undefined) : void update()}>
            {review ? 'Close review' : error ? 'Reload recordings' : 'Review recordings'}
        </Button>
        <div id={sectionId} hidden={!review && !error}>
            {error && <p role="alert">{error}</p>}
            {review && <StorageRecoveryChoices key={review.version} review={review} saving={pending === 'saving'} saved={saved}
                onSave={pinned => void update({ version: review.version, pinned })} />}
        </div>
    </div>;
}

export function StorageRecoveryChoices({ review, onSave, saving, saved }: {
    review: Review; onSave: (pinned: string[]) => void; saving: boolean; saved: boolean;
}) {
    const { files, capacityBytes } = review;
    const [pinned, setPinned] = useState(() => files.filter(file => file.pinned).map(file => file.id));
    const [expired] = useState(() => Date.parse(review.deadline) <= Date.now());
    const [filter, setFilter] = useState('all');
    const [search, setSearch] = useState('');
    const [page, setPage] = useState(0);
    const selection = useMemo(() => {
        const pins = new Set(pinned);
        const kept = protectedRecordingIds(files, capacityBytes, pinned);
        const prioritized = files.filter(file => pins.has(file.id));
        const removed = files.filter(file => !kept.has(file.id));
        const total = (rows: Recording[]) => rows.reduce((sum, row) => sum + row.bytes, 0);
        return { pins, kept, prioritized, removed, pinnedBytes: total(prioritized), removedBytes: total(removed),
            changed: files.some(file => file.pinned !== pins.has(file.id)) };
    }, [files, capacityBytes, pinned]);
    const { pins, kept, prioritized, removed, pinnedBytes, removedBytes, changed } = selection;
    const filtered = filter === 'removal' ? removed : filter === 'pinned' ? prioritized : files;
    const query = search.trim().toLowerCase();
    const rows = query ? filtered.filter(file => file.name.toLowerCase().includes(query)) : filtered;
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    const current = Math.min(page, pages - 1);
    const canPin = capacityBytes > 0 && !expired;
    return <section aria-label="Recording priorities" className="space-y-3 border-y border-border py-4">
        <h5 className="font-semibold">{canPin ? 'Choose recordings to keep' : 'Recordings at risk'}</h5>
        {expired ? <p>The recovery deadline has passed. You can no longer change your priorities.</p>
            : canPin ? <p>Pin your first choices. Callery fills the remaining space with the newest uploads that fit.</p>
            : <p>You have 0 B of covered storage. You’ll need paid storage to keep any recordings in Callery.</p>}
        <div role="status" className="font-medium tabular-nums">
            {canPin && <p>{formatBytes(pinnedBytes, 2)} pinned out of {formatBytes(capacityBytes, 2)} covered</p>}
            <p>{kept.size} kept · {removed.length} marked for removal · {size(removedBytes)}</p>
            {changed ? <p>Preview only. Save to apply these priorities.</p> : saved && <p>Recording priorities saved.</p>}
        </div>
        {removed.length > 0 && <p>Callery permanently deletes files still marked for removal after the deadline.
            {canPin && ' Saving priorities won’t delete anything now.'}</p>}
        <div className="flex flex-wrap gap-2">
            {canPin && files.length > 0 && <select aria-label="Filter recordings" value={filter}
                className="min-h-11 max-w-full rounded-lg border border-input bg-background px-3"
                onChange={event => { setFilter(event.target.value); setPage(0); }}>
                <option value="all">All recordings ({files.length})</option>
                <option value="removal">Marked for removal ({removed.length})</option>
                <option value="pinned">Pinned ({pinned.length})</option>
            </select>}
            {files.length > pageSize && <input type="search" aria-label="Search by file name" placeholder="Search by file name"
                value={search} onChange={event => { setSearch(event.target.value); setPage(0); }}
                className="min-h-11 min-w-0 flex-1 basis-48 rounded-lg border border-input bg-background px-3" />}
        </div>
        {rows.length ? <ul aria-label="Recording review" className="divide-y divide-border border-y border-border">
            {rows.slice(current * pageSize, (current + 1) * pageSize).map(file => {
                const selected = pins.has(file.id);
                const reason = !canPin || selected ? '' : file.bytes > capacityBytes ? 'Larger than your covered storage'
                    : pinned.length >= 1000 ? 'You can pin up to 1,000 recordings'
                    : file.bytes > capacityBytes - pinnedBytes ? 'Unpin another recording to make room' : '';
                return <li key={file.id}>
                    <label className="flex min-h-11 items-start gap-3 py-3">
                        {canPin && <input type="checkbox" checked={selected} disabled={saving || Boolean(reason)}
                            className="mt-1 size-4 shrink-0 accent-primary" aria-label={'Pin ' + file.name}
                            onChange={() => setPinned(selected ? pinned.filter(id => id !== file.id) : [...pinned, file.id])} />}
                        <span className="min-w-0 grow">
                            <span className="flex flex-wrap justify-between gap-x-3 font-medium">
                                <bdi className="min-w-0 wrap-anywhere">{file.name}</bdi>
                                <span className={kept.has(file.id) ? 'text-muted' : 'text-red-700 dark:text-red-300'}>
                                    {selected ? 'Pinned' : kept.has(file.id) ? 'Kept automatically' : 'Marked for removal'}
                                </span>
                            </span>
                            <span className="block text-muted tabular-nums">
                                {size(file.bytes)} · Uploaded <time dateTime={file.createdAt}>{dateTime.format(new Date(file.createdAt))}</time>
                            </span>
                            {reason && <span className="block">{reason}</span>}
                        </span>
                    </label>
                </li>;
            })}
        </ul> : <p className="text-muted">{query ? 'No matching recordings. Try another name or filter.' : !files.length ? 'No recordings to review.' :
            filter === 'pinned' ? 'No recordings pinned. Choose All recordings to pin one.' : 'No recordings are marked for removal.'}</p>}
        {pages > 1 && <nav className="flex flex-wrap items-center gap-2" aria-label="Recording review pages">
            <Button type="button" variant="secondary" size="sm" isDisabled={!current} onPress={() => setPage(current - 1)}>Previous</Button>
            <span className="tabular-nums" aria-live="polite">Page {current + 1} of {pages}</span>
            <Button type="button" variant="secondary" size="sm" isDisabled={current + 1 === pages} onPress={() => setPage(current + 1)}>Next</Button>
        </nav>}
        {canPin && files.length > 0 && <Button type="button" isDisabled={!changed} isPending={saving}
            onPress={() => onSave(pinned)}>Save priorities</Button>}
    </section>;
}
