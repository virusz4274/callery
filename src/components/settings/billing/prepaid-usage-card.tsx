'use client';

import { useState } from 'react';
import { Button } from '@heroui/react';
import { authFetch } from '@/lib/api-client';
import { useToast } from '@/components/toast-provider';
import { automaticTopupDefaults } from '@/lib/billing/automatic-topup';
import type { AutomaticTopUpPreferences, BillingAccountStatus } from '@/lib/billing/public-types';
import { UsagePriceExamples } from '@/components/usage-price-examples';

const usd = (micros: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(micros / 1_000_000);
export function PrepaidUsageCard({ status, refreshBillingStatus }: { status: BillingAccountStatus; refreshBillingStatus?: () => void }) {
    const { toast } = useToast();
    const [busy, setBusy] = useState(false);
    const [amount, setAmount] = useState('10');
    const [autoDraft, setAutoDraft] = useState<AutomaticTopUpPreferences>();
    const auto = autoDraft ?? status.prepaid.autoTopup ?? automaticTopupDefaults;
    const lifetime = status.usagePricing?.tier === 'lifetime';
    const topup = async () => {
        setBusy(true);
        try {
            const response = await authFetch('/api/billing/usage-topup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ amountMinor: Math.round(Number(amount) * 100), currency: 'usd' }) });
            const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not start top-up.');
            if (typeof data.url === 'string' && data.url) window.location.href = data.url;
            else if (typeof data.operationId === 'string' && data.operationId) {
                window.history.replaceState(window.history.state, '', `/settings?tab=billing&paymentOperation=${encodeURIComponent(data.operationId)}`);
                setBusy(false);
            } else throw new Error('Could not start top-up.');
        } catch (error) { toast({ title: 'Top-up needs attention', description: error instanceof Error ? error.message : 'Please try again.', status: 'danger' }); setBusy(false); }
    };
    const saveAuto = async () => {
        setBusy(true);
        try {
            const { enabled, thresholdMinor, amountMinor, dailyCapMinor, monthlyCapMinor, coverRequestedUsage, coverStorageUploads } = auto;
            const response = await authFetch('/api/billing/usage-topup', { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled, thresholdMinor, amountMinor, dailyCapMinor, monthlyCapMinor, coverRequestedUsage, coverStorageUploads }) });
            const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not update automatic top-ups.');
            if (typeof data.url === 'string' && data.url) {
                window.location.href = data.url;
                return;
            }
            setAutoDraft(data.autoTopup ?? auto);
            refreshBillingStatus?.();
            toast({ title: enabled ? 'Automatic top-up settings saved' : 'Automatic top-ups disabled', status: 'success' });
        } catch (error) { toast({ title: 'Could not save top-up limits', description: error instanceof Error ? error.message : 'Please try again.', status: 'danger' }); }
        finally { setBusy(false); }
    };
    const cancelPending = async (id?: string) => {
        if (!id) return;
        setBusy(true);
        try {
            const response = await authFetch('/api/billing/plan-change', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previewId: id }) });
            const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not cancel this pending change.');
            window.location.reload();
        } catch (error) { toast({ title: 'Plan change needs attention', description: error instanceof Error ? error.message : 'Please try again.', status: 'danger' }); setBusy(false); }
    };
    return <div className="space-y-4 rounded-xl border border-border p-5">
        <h4 className="font-semibold">Prepaid usage credit</h4>
        <p>{usd(status.prepaid.availableMicros)} available · {usd(status.prepaid.reservedMicros)} reserved for accepted work</p>
        <p className="text-sm text-muted">Credit pays for usage beyond included allowances and all Lifetime usage. Credit is added after payment confirmation. Base plan fees are separate.</p>
        {status?.usagePricing && <UsagePriceExamples pricing={status.usagePricing} />}
        <p className="text-xs text-muted">Audio rounds up to 15 seconds before provider weighting. {lifetime ? 'Lifetime has no included usage or per-recording minimum. ' : 'Your included allowance is used first; the displayed minimum applies only to successful recordings with positive overage. '}Enrichment retries reuse the original transcription charge. Deleting files does not reduce the current period’s storage peak.</p>
        {status?.scheduledUsagePricing && <div className="space-y-2 rounded border border-border p-3"><p className="text-sm">New usage prices start {new Date(status.scheduledUsagePricing.effectiveAt).toLocaleDateString()}.</p><UsagePriceExamples pricing={status.scheduledUsagePricing.pricing} /></div>}
        {status?.fundingHeld && <p role="status" className="text-sm">Usage funding is being reconciled. New paid processing will resume after verification.</p>}
        {status?.processing?.ready === false && <p role="status" className="text-sm">AI processing is temporarily paused by the operator. Saved recordings and your billing entitlement remain available.</p>}
        {status?.billingSyncPending && <p role="status" className="text-sm">Your scheduled billing change is being verified. Retry new usage shortly.</p>}
        {status?.scheduledChange && <div role="status" className="space-y-2 text-sm"><p>Plan change to {status.scheduledChange.targetPlanKey} at renewal{status.scheduledChange.effectiveAt ? ` on ${new Date(status.scheduledChange.effectiveAt).toLocaleString()}` : ''}. Your current plan remains active until then.</p><Button variant="secondary" onPress={() => cancelPending(status.scheduledChange?.id)} isPending={busy}>Cancel scheduled change</Button></div>}
        {status?.capabilities?.manualTopUps === false ? <p className="text-sm">Usage credit purchases are unavailable for this account.</p> : <div className="flex flex-wrap items-end gap-3"><label className="space-y-1 text-sm">Top-up amount (USD)<input className="block w-28 rounded border border-border bg-background p-2" type="number" min="5" max="1000" step="1" value={amount} onChange={event => setAmount(event.target.value)} /></label><Button onPress={topup} isPending={busy} isDisabled={!status || !Number.isFinite(Number(amount)) || Number(amount) < 5}>Add usage credit</Button></div>}
        {status && (status.capabilities?.automaticTopUps !== false || status.prepaid.autoTopup?.enabled) && <details className="space-y-3"><summary className="cursor-pointer text-sm font-medium">Automatic top-up settings</summary>
            <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={auto.enabled} onChange={event => setAutoDraft({ ...auto, enabled: event.target.checked })} />I authorize charging my saved payment method at or below my balance threshold, within the limits below.</label>
            {status.prepaid.autoTopup?.coverRequestedUsage !== undefined && auto.enabled && <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" checked={auto.coverRequestedUsage === true} onChange={event => setAutoDraft({ ...auto, coverRequestedUsage: event.target.checked })} />
                I also authorize top-ups for queued transcription, even above my balance threshold. Each charge uses the amount and limits below.
            </label>}
            {status.prepaid.autoTopup?.coverStorageUploads !== undefined && auto.enabled && <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" checked={auto.coverStorageUploads === true} onChange={event => setAutoDraft({ ...auto, coverStorageUploads: event.target.checked })} />
                I also authorize top-ups for new file uploads, even above my balance threshold. Each charge uses the amount and limits below.
            </label>}
            {status.capabilities && <p className="text-xs text-muted">Top-up amounts and limits are for usage credit before applicable tax. Turning off automatic top-ups stops new charges. Pending payments may still complete.</p>}
            {status.prepaid.autoTopup?.authorization === 'pending' && <p role="status" className="text-sm">Confirm your payment method with Dodo to activate automatic top-ups.</p>}
            {status.prepaid.autoTopup?.authorization === 'action_required' && <p role="status" className="text-sm">Automatic top-ups need attention. Check your payment method and any pending charge before enabling them again.</p>}
            {status.prepaid.autoTopup?.paymentPending && <p role="status" className="text-sm">An automatic top-up is being verified.</p>}
            {status.prepaid.autoTopup?.funding && <p role="status" className="text-sm">{status.prepaid.autoTopup.funding.kind === 'storage_upload' ? 'An upload' : 'A transcription request'} is waiting for {usd(status.prepaid.autoTopup.funding.requiredAvailableMicros)} in available wallet credit.</p>}
            <div className="grid grid-cols-2 gap-3">{(['thresholdMinor', 'amountMinor', 'dailyCapMinor', 'monthlyCapMinor'] as const).map((key, index) => <label className="text-sm" key={key}>{['Balance threshold (USD)', 'Top-up amount (USD)', 'Daily cap (USD)', 'Monthly cap (USD)'][index]}<input className="block w-full rounded border border-border bg-background p-2" type="number" min={key === 'thresholdMinor' ? 0 : 5} step="1" value={auto[key] / 100} onChange={event => setAutoDraft({ ...auto, [key]: Math.round(Number(event.target.value) * 100) })} /></label>)}</div>
            <Button variant="secondary" onPress={saveAuto} isPending={busy} isDisabled={status.capabilities?.automaticTopUps === false && auto.enabled}>Save automatic top-up settings</Button>
        </details>}
        {status?.operation && <p role="status" className="text-sm">Change to {status.operation.targetPlanKey}: {status.operation.state.replaceAll('_', ' ')}. {status.operation.sourcePlanUsable ? 'Your current paid plan stays available while you confirm this change.' : 'New usage resumes after this change finishes.'}</p>}
        {status?.operation && (['draining', 'quoted'].includes(status.operation.state) || status.operation.state === 'awaiting_payment' && status.operation.sourcePlanUsable) && <Button variant="secondary" onPress={() => cancelPending(status.operation?.id)} isPending={busy}>Cancel pending plan change</Button>}
        {status?.operation?.paymentUrl && <a className="text-sm underline" href={status.operation.paymentUrl}>Complete your pending plan payment</a>}
        {status?.operation?.error && <p role="status" className="text-sm">{status.operation.error}</p>}
        {status?.automaticTopupIssue && <p role="status" className="text-sm">{status.automaticTopupIssue}</p>}
    </div>;
}
