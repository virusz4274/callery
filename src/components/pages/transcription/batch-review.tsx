import { Button, ListBox, Select } from '@heroui/react';
import { providerUsageLabel } from '@/lib/processing-preferences';
import { recordingCount, type planBatchSelection } from '@/lib/transcription/batch-plan';
import { formatWeightedMinutes } from '@/lib/utils/billing';

type ReviewProps = {
    plan: ReturnType<typeof planBatchSelection>;
    pending: boolean;
    onChoose: (id: string) => void;
    onExclude: (ids: string[]) => void;
};

export function BatchReview({ plan, pending, onChoose, onExclude }: ReviewProps) {
    const { primary, longer, alternatives, alternate, groups, blocked } = plan;
    if (!primary) return null;
    return <div className="space-y-3 text-sm">
        {blocked.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="alert">Check {recordingCount(blocked.length)} with file issues before saving.</p>
            <Button size="sm" variant="secondary" isDisabled={pending} onPress={() => onExclude(blocked.map(item => item.id))}>Leave flagged files waiting</Button>
        </div>}
        {longer.length > 0 && primary.maximumAudioSeconds !== undefined && <div className="space-y-2 border-l-2 border-accent pl-3">
            <p className="font-medium">{recordingCount(longer.length)} {longer.length === 1 ? 'exceeds' : 'exceed'} the {primary.maximumAudioSeconds / 60}-minute limit for {primary.name}.</p>
            {alternatives.length > 0
                ? <p className="text-muted">Choose a provider for the longer recordings. You’ll start each saved batch separately.</p>
                : <p className="text-muted">No other available provider can take all these recordings. Deselect the longest files or leave them waiting.</p>}
            <div className="flex flex-wrap items-center gap-2">
                {alternatives.length > 0 && <Select className="w-full sm:w-72" aria-label="Long recording provider" placeholder="Choose a provider" selectedKey={alternate?.id ?? null}
                    onSelectionChange={key => onChoose(key ? String(key) : '')} isDisabled={pending}>
                    <Select.Trigger className="min-h-11"><Select.Value /><Select.Indicator /></Select.Trigger>
                    <Select.Popover><ListBox>{alternatives.map(item => <ListBox.Item key={item.id} id={item.id} textValue={providerUsageLabel(item)}>{providerUsageLabel(item)}</ListBox.Item>)}</ListBox></Select.Popover>
                </Select>}
                <Button variant="ghost" size="sm" className="min-h-11" isDisabled={pending} onPress={() => onExclude(longer.map(item => item.id))}>Leave longer recordings waiting</Button>
            </div>
        </div>}
        <div aria-live="polite" className="divide-y divide-border">
            {groups.map(({ provider, recordingIds, weightedSeconds }) => <div key={provider.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5">
                <span className="font-medium">{providerUsageLabel(provider)}</span>
                <span className="tabular-nums text-muted">{recordingCount(recordingIds.length)} · {formatWeightedMinutes(weightedSeconds)} weighted</span>
            </div>)}
        </div>
    </div>;
}
