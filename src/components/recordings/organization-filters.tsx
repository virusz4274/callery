'use client';

import { useState } from 'react';
import { Button } from '@heroui/react';
import { encodeTags } from '@/lib/recording-filter-values';
import { TagsSchema, type ArchiveState } from '@/lib/recording-metadata';

export function OrganizationFilters({ archiveState, isStarred, tags, onChange }: {
    archiveState: ArchiveState; isStarred?: boolean; tags: string[];
    onChange: (updates: Record<string, string | undefined>) => void;
}) {
    const [draft, setDraft] = useState(tags.join('\n'));
    const [error, setError] = useState('');
    return <div className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-surface p-3">
        <label className="min-w-36 space-y-1 text-sm"><span>Recordings</span><select aria-label="Archive view" value={archiveState} onChange={event => onChange({ archive: event.target.value === 'active' ? undefined : event.target.value })} className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base"><option value="active">Active</option><option value="archived">Archived</option><option value="all">All</option></select></label>
        <Button variant={isStarred ? 'secondary' : 'ghost'} className="min-h-11" aria-pressed={Boolean(isStarred)} onPress={() => onChange({ starred: isStarred ? undefined : 'true' })}>Starred only</Button>
        <form className="flex w-full min-w-0 flex-1 basis-full flex-wrap items-end gap-2 sm:w-auto sm:basis-auto" onSubmit={event => {
            event.preventDefault();
            const parsed = TagsSchema.safeParse(draft.split('\n').map(tag => tag.trim()).filter(Boolean));
            if (!parsed.success) { setError('Use up to 50 tags of 64 characters each.'); return; }
            setError(''); onChange({ tags: encodeTags(parsed.data) });
        }}>
            <label className="min-w-40 flex-1 space-y-1 text-sm"><span>Match all tags, one per line</span><textarea rows={1} aria-label="Filter tags" value={draft} onChange={event => setDraft(event.target.value)} placeholder="Work" maxLength={3250} className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base" /></label><Button variant="secondary" className="min-h-11" type="submit">Apply tags</Button>
            {error && <p role="alert" className="w-full text-sm text-danger">{error}</p>}
        </form>
    </div>;
}
