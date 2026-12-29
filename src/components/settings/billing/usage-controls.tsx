import { useId, useState } from 'react';
import { Button, Switch } from '@heroui/react';
import type { PostpaidOverageStatus } from '@/lib/billing/public-types';
import type { UsagePreferences } from '@/lib/billing/usage-preferences';
import type { UsagePricePresentation } from '@/lib/billing/usage-presentation';
import { FOUNDER_STORAGE_MAX_MINOR } from '../../../../shared/postpaid-terms';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from '@/lib/billing/amounts';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

function parseLimit(text: string) {
    if (!/^\d{1,8}(?:\.\d{1,2})?$/.test(text)) return;
    const [dollars, cents = ''] = text.split('.');
    const value = Number(dollars) * 100 + Number(cents.padEnd(2, '0'));
    if (value > 0 && value <= MAX_PAYMENT_PRINCIPAL_MINOR) return value;
}

export function UsageControls({ status, pricing, lifetime, pending, onSave }: {
    status: PostpaidOverageStatus;
    pricing?: UsagePricePresentation;
    lifetime: boolean;
    pending: boolean;
    onSave: (usage: UsagePreferences, storageQuoteId?: string) => void;
}) {
    const fieldId = useId();
    const [transcription, setTranscription] = useState(status.usage.transcription);
    const [storage, setStorage] = useState(status.usage.storage);
    const [limit, setLimit] = useState(status.usage.monthlyLimitMinor ? String(status.usage.monthlyLimitMinor / 100) : '');
    const enabled = transcription || storage;
    const minor = parseLimit(limit);
    const invalid = enabled && !minor;
    const committed = status.monthlyCommittedMinor ?? 0;
    const setup = status.requiresSetup;
    const locked = pending || status.setupPending;
    const resume = status.setupPending && status.canResumeSetup;
    const preview = status.storagePreview;
    const changed = transcription !== status.usage.transcription || storage !== status.usage.storage
        || (enabled && minor !== status.usage.monthlyLimitMinor);
    const canSubmit = !pending && !invalid && (status.setupPending ? resume : setup ? enabled : changed);
    const price = (micros: number) => micros > 0 && micros < 10_000 ? 'under $0.01' : usd.format(micros / 1_000_000);
    const rows = [
        { label: 'Allow extra transcription', checked: transcription, change: setTranscription,
            detail: pricing?.transcriptionUsdPerWeightedMinute ? '$' + pricing.transcriptionUsdPerWeightedMinute + ' per weighted minute' : 'Charged per weighted minute' },
        { label: 'Allow extra storage', checked: storage, change: setStorage,
            detail: (pricing?.storageUsdPerGiB ? '$' + pricing.storageUsdPerGiB + ' per GiB' : 'Billed per GiB') + ' of monthly peak storage' },
    ];
    return <form className="space-y-3 border-t border-border pt-5" onSubmit={event => {
        event.preventDefault();
        if (canSubmit) onSave({ transcription, storage, monthlyLimitMinor: minor ?? 0 }, storage ? preview?.id : undefined);
    }}>
        <h4 className="font-semibold">{lifetime ? 'Pay for usage' : 'Pay for extra usage'}</h4>
        <p className="text-sm leading-6 text-muted">{lifetime
            ? 'Founder includes app access. Storage and transcription are billed from the first unit.'
            : 'Included usage comes first. You can save recordings without transcribing them.'}</p>
        <div className="divide-y divide-border">
            {rows.map(row => <div key={row.label} className="flex items-center justify-between gap-4 py-2">
                <div>
                    <div className="text-sm font-medium">{lifetime ? row.label.replace('extra ', 'paid ') : row.label}</div>
                    <div className="text-sm text-muted">{row.detail}</div>
                </div>
                <Switch aria-label={lifetime ? row.label.replace('extra ', 'paid ') : row.label}
                    isSelected={row.checked} onChange={row.change} isDisabled={locked}>
                    <Switch.Content className="min-h-11 min-w-11 justify-center">
                        <Switch.Control><Switch.Thumb /></Switch.Control>
                    </Switch.Content>
                </Switch>
            </div>)}
        </div>
        {preview && <p className="rounded-lg bg-surface-secondary p-3 text-sm leading-6" role="status">
            {storage ? <>Existing files add <strong>{price(preview.currentMicros)}</strong> this month and{' '}
                <strong>{price(preview.monthlyMicros)}</strong> next month if pending uploads complete and usage stays the same. Prices exclude tax.</>
                : 'Files above your included storage need paid coverage. Remove the excess or enable paid storage to keep them.'}
        </p>}
        {enabled && <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <label htmlFor={fieldId} className="text-sm font-medium">Monthly usage limit (USD)</label>
                <input id={fieldId} type="text" inputMode="decimal" value={limit} placeholder="e.g. 20"
                    className="min-h-11 w-32 rounded-lg border border-input bg-background px-3 text-right tabular-nums focus-visible:outline-2 focus-visible:outline-primary"
                    onChange={event => setLimit(event.target.value)} required disabled={locked}
                    aria-invalid={invalid && !!limit} aria-describedby={fieldId + '-details'} />
            </div>
            <p id={fieldId + '-details'} className="text-sm leading-6 text-muted">
                {invalid && limit ? 'Enter a positive USD amount with up to two decimal places.' :
                    usd.format(committed / 100) + ' used or reserved this month. '}
                {' '}Both services share this pre-tax limit. Early payments do not reset it.
                {!lifetime && ' Your plan and storage pack are separate.'}
                {minor && minor < committed ? ' New paid work will pause. Existing charges still apply.' : ''}
            </p>
        </div>}
        <p className="text-sm leading-6 text-muted">Files count every month until deleted.
            {lifetime ? ' Founder storage is capped at ' + usd.format(FOUNDER_STORAGE_MAX_MINOR / 100) + ' per month.'
                : ' You can exceed your plan and pack by up to 20 GiB.'} Existing charges remain due.</p>
        <Button type="submit" isPending={pending} isDisabled={!canSubmit}>
            {resume ? 'Continue payment setup' : status.setupPending ? 'Payment setup pending' : setup ? 'Set up usage billing' : 'Save usage settings'}
        </Button>
    </form>;
}
