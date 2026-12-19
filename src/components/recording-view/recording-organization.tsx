'use client';

import { useState } from 'react';
import { Button } from '@heroui/react';
import { Archive, ArchiveRestore, Star } from 'lucide-react';
import type { Recording } from '@/lib/types';
import { useRecordingOrganization } from '@/hooks/use-recording-organization';
import { TagsSchema } from '@/lib/recording-metadata';

export function RecordingOrganization({ recording, onUpdated }: { recording: Recording; onUpdated: (recording: Recording) => void | Promise<void> }) {
    const { canEdit, pending, update } = useRecordingOrganization(recording, onUpdated);
    const [editing, setEditing] = useState(false);
    const [originalTags, setOriginalTags] = useState<string[]>([]);
    const [tags, setTags] = useState('');
    const [error, setError] = useState('');
    if (!canEdit) return null;
    return <div className="space-y-3 border-b border-border px-4 py-3 md:rounded-lg md:border">
        <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" className="min-h-11" aria-pressed={recording.isStarred} isDisabled={pending} onPress={() => void update({ isStarred: !recording.isStarred })}><Star className={`size-4 ${recording.isStarred ? 'fill-current text-warning' : ''}`} />{recording.isStarred ? 'Starred' : 'Star'}</Button>
            <Button variant="ghost" className="min-h-11" isDisabled={pending} onPress={() => void update({ isArchived: !recording.isArchived })}>{recording.isArchived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}{recording.isArchived ? 'Unarchive' : 'Archive'}</Button>
            <Button variant="ghost" className="min-h-11" isDisabled={pending} onPress={() => { setOriginalTags(recording.tags); setTags(recording.tags.join('\n')); setError(''); setEditing(!editing); }}>Edit tags</Button>
            {recording.tags.map(tag => <span key={tag} className="rounded-md bg-surface-secondary px-2 py-1 text-sm">{tag}</span>)}
        </div>
        {editing && <form className="space-y-2" onSubmit={event => {
            event.preventDefault();
            const parsed = TagsSchema.safeParse(tags.split('\n').map(tag => tag.trim()).filter(Boolean));
            if (!parsed.success) { setError('Use up to 50 tags, each no longer than 64 characters.'); return; }
            void update({ tags: parsed.data, expectedTags: originalTags }).then(saved => { if (saved) setEditing(false); });
        }}>
            <label className="block space-y-1 text-sm"><span>Tags, one per line</span><textarea rows={4} disabled={pending} value={tags} onChange={event => setTags(event.target.value)} maxLength={3250} className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base" /></label>
            {error && <p role="alert" className="text-sm text-danger">{error}</p>}
            <div className="flex gap-2"><Button type="submit" isDisabled={pending} className="min-h-11">Save tags</Button><Button variant="ghost" className="min-h-11" onPress={() => setEditing(false)}>Cancel</Button></div>
        </form>}
    </div>;
}
