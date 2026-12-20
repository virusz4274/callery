'use client';

import { useState } from 'react';
import { Button } from '@heroui/react';
import { ChevronLeft, ChevronRight, Pencil, RefreshCw } from 'lucide-react';
import type { Recording } from '@/lib/types';
import { getTranscriptEditorAction, refreshCorrectedTranscriptAction, saveTranscriptCorrectionsAction } from '@/app/actions/transcript-corrections';
import { getRecordingDetailsAction } from '@/app/actions/recordings';
import { MAX_SEGMENT_CHANGES, segmentIndexFromInput } from '@/lib/transcript-edit-limits';
import { speakerLabel } from '@/lib/transcript-content';

export function TranscriptEditor({ recording, actor, onUpdated }: { recording: Recording; actor: string; onUpdated: (recording: Recording) => void | Promise<void> }) {
    const [base, setBase] = useState<Recording | null>(null);
    const [drafts, setDrafts] = useState<Record<number, string>>({});
    const [resets, setResets] = useState<number[]>([]);
    const [names, setNames] = useState<Record<string, string>>({});
    const [originals, setOriginals] = useState<Record<string, string>>({});
    const [index, setIndex] = useState(0);
    const [segmentInput, setSegmentInput] = useState<string | null>(null);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [refresh, setRefresh] = useState(false);
    const [refreshMode, setRefreshMode] = useState<'search' | 'all'>('all');
    const busy = recording.transcriptionStatus !== 'completed' || Boolean(recording.processingStatus?.state === 'running');
    const stale = Object.values(recording.derivedContentStale ?? {}).some(Boolean);
    const resume = recording.canResumeTranscriptRefresh && recording.transcriptionStatus === 'failed' && Boolean(recording.transcriptRevision);
    const start = async () => {
        setPending(true); setError(''); setMessage('');
        try {
            const result = await getTranscriptEditorAction(recording.id, actor);
            if (!result.success) { setError(result.error); return; }
            if (result.version !== (recording.transcriptEditVersion ?? 0)) { setError('The transcript changed. Reload the recording before editing.'); return; }
            setBase(recording); setDrafts({}); setResets([]); setNames(recording.speakerNames ?? {}); setOriginals(result.originalTexts); setIndex(0); setSegmentInput(null);
        } catch { setError('The editor could not connect. Try opening it again.'); } finally { setPending(false); }
    };
    const reload = async () => {
        const result = await getRecordingDetailsAction(recording.id);
        if ('recording' in result && result.recording) await onUpdated(result.recording);
    };
    const changes = Object.entries(drafts)
        .filter(([key, text]) => resets.includes(Number(key)) || text !== base?.fullTranscript?.[Number(key)]?.text)
        .map(([key, text]) => ({ index: Number(key), ...(resets.includes(Number(key)) ? { reset: true as const } : { text }) }));
    const save = async () => {
        if (!base?.transcriptRevision || pending || changes.length > MAX_SEGMENT_CHANGES) return;
        setPending(true); setError('');
        try {
            const result = await saveTranscriptCorrectionsAction(base.id, { expectedActor: actor, expectedRevision: base.transcriptRevision,
                expectedVersion: base.transcriptEditVersion ?? 0, speakerNames: names,
                changes });
            if (!result.success) { setError(result.error); return; }
            await onUpdated(result.recording); setBase(null); setMessage('Corrections saved.');
        } catch { setError('Corrections could not be saved. Your draft is retained; try again.'); } finally { setPending(false); }
    };
    const transcript = base?.fullTranscript ?? [];
    const segment = transcript[index];
    const atLimit = changes.length >= MAX_SEGMENT_CHANGES && !changes.some(change => change.index === index);
    const draftCopy = () => JSON.stringify({ speakerNames: names, changes }, null, 2);
    const speakers = [...new Set(transcript.map(item => item.speakerId).filter(Boolean))];
    const changed = base && (base.transcriptRevision !== recording.transcriptRevision || base.transcriptEditVersion !== recording.transcriptEditVersion);
    return <div className="mb-4 space-y-3 rounded-lg border border-border bg-background p-3" data-testid="transcript-editor">
        {!base && <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" className="min-h-11" isDisabled={pending || busy || !recording.fullTranscript?.length} onPress={() => void start()}><Pencil className="size-4" />Edit transcript</Button>
            {(stale || resume) && <Button variant="secondary" className="min-h-11" isDisabled={pending || (busy && !resume)} onPress={() => { setRefresh(!refresh); setError(''); }}><RefreshCw className="size-4" />{resume ? 'Resume AI refresh' : 'Refresh AI outputs'}</Button>}
            {busy && <span className="text-sm text-muted">Editing is available when processing finishes.</span>}
        </div>}
        {base && segment && <div className="space-y-4">
            <div><h3 className="font-semibold">Correct transcript</h3><p className="text-sm text-muted">Timing stays the same. Your original text is retained. Saving does not start AI processing.</p></div>
            <p role="status" className="text-sm text-muted">{changes.length} of {MAX_SEGMENT_CHANGES} segments changed.{atLimit && ' Save these changes before editing another segment.'}</p>
            {changed && <p role="alert" className="text-sm text-warning">A newer revision is available. Your draft is retained; copy it before closing and reopening the editor.</p>}
            <div className="grid gap-2 sm:grid-cols-2">{speakers.map(id => <label key={id} className="space-y-1 text-sm"><span>{speakerLabel(id, speakers)}</span><input disabled={pending} aria-label={`Name for ${speakerLabel(id, speakers)}`} maxLength={100} value={names[id] ?? ''} placeholder={speakerLabel(id, speakers)} onChange={event => setNames({ ...names, [id]: event.target.value })} className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base" /></label>)}</div>
            <div className="flex items-center gap-2">
                <Button isIconOnly variant="ghost" className="min-h-11 min-w-11" aria-label="Previous segment to edit" isDisabled={index === 0} onPress={() => setIndex(index - 1)}><ChevronLeft className="size-4" /></Button>
                <label className="flex items-center gap-2 text-sm">Segment<input aria-label="Segment number" type="number" min={1} max={transcript.length} step={1}
                    value={segmentInput ?? index + 1} onBlur={() => setSegmentInput(null)} onChange={event => {
                        setSegmentInput(event.target.value);
                        setIndex(segmentIndexFromInput(event.target.value, transcript.length, index));
                    }} className="min-h-11 w-20 rounded-lg border border-border bg-background px-2 text-base" />of {transcript.length}</label>
                <Button isIconOnly variant="ghost" className="min-h-11 min-w-11" aria-label="Next segment to edit" isDisabled={index === transcript.length - 1} onPress={() => setIndex(index + 1)}><ChevronRight className="size-4" /></Button>
            </div>
            <label className="block space-y-1 text-sm"><span>{speakerLabel(segment.speakerId, speakers, names)} — corrected text</span><textarea disabled={pending || atLimit} aria-label="Corrected segment text" value={drafts[index] ?? segment.text} maxLength={100_000} rows={5} onChange={event => { setDrafts({ ...drafts, [index]: event.target.value }); setResets(resets.filter(item => item !== index)); }} className="w-full rounded-lg border border-border bg-background p-3 text-base leading-7" /></label>
            <details className="text-sm"><summary className="min-h-11 cursor-pointer py-3">Original text</summary><p className="whitespace-pre-wrap break-words py-2 text-muted">{originals[index] ?? segment.text}</p><Button variant="ghost" className="min-h-11" isDisabled={pending || atLimit} onPress={() => { setDrafts({ ...drafts, [index]: originals[index] ?? segment.text }); setResets([...resets.filter(item => item !== index), index]); }}>Reset segment to original</Button></details>
            <div className="flex flex-wrap gap-2"><Button className="min-h-11" isDisabled={pending || Boolean(changed)} onPress={() => void save()}>Save corrections</Button><Button variant="ghost" className="min-h-11" isDisabled={pending} onPress={() => { setBase(null); setError(''); }}>Close editor</Button><Button variant="ghost" className="min-h-11" onPress={() => void navigator.clipboard.writeText(draftCopy()).catch(() => setError('The clipboard is unavailable. Keep the editor open.'))}>Copy draft</Button></div>
        </div>}
        {refresh && !base && (!busy || resume) && <div className="space-y-3 border-t border-border pt-3">
            <p className="text-sm">Refreshing uses your configured AI providers and can incur processing charges. It uses the saved corrected transcript.</p>
            {resume ? <p className="text-sm">Continue the unfinished steps from the last refresh. The audio will not be transcribed again.</p> :
                <label className="block space-y-1 text-sm"><span>Outputs to refresh</span><select value={refreshMode} onChange={event => setRefreshMode(event.target.value as 'search' | 'all')} className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base"><option value="all">All stale AI outputs</option><option value="search">Search indexing only</option></select></label>}
            <div className="flex gap-2"><Button isDisabled={pending} className="min-h-11" onPress={() => {
                setPending(true); setError('');
                void refreshCorrectedTranscriptAction(recording.id, { expectedActor: actor, expectedRevision: recording.transcriptRevision!, mode: resume ? 'resume' : refreshMode }).then(async result => {
                    if (!result.success) setError(result.error);
                    else { setRefresh(false); setMessage(result.message); await reload(); }
                }).catch(() => setError('AI refresh could not connect. Try again.')).finally(() => setPending(false));
            }}>Confirm AI refresh</Button><Button variant="ghost" className="min-h-11" onPress={() => setRefresh(false)}>Cancel</Button></div>
        </div>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}{message && <p role="status" className="text-sm text-muted">{message}</p>}
    </div>;
}
