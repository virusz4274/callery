import { Button } from '@heroui/react';
import { useState } from 'react';
import { authFetchJson } from '@/lib/api-client';
import type { BillingAccountStatus } from '@/lib/billing/public-types';
import { formatBytes } from './format';

type StorageAddons = NonNullable<BillingAccountStatus['storageAddons']>;
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const monthlyPrice = (minor: number) => `${usd.format(minor / 100)}/month`;
const dateLabel = (date: string) => new Date(date).toLocaleDateString();
function packLabel(pack: StorageAddons['tiers'][number]) {
    const size = formatBytes(pack.storageBytes);
    return pack.name === size ? `${size} extra` : `${pack.name} · ${size} extra`;
}

export function StorageAddonCard({ addons, storageUsed, onRefresh }: {
    addons: StorageAddons;
    storageUsed: number;
    onRefresh?: () => void;
}) {
    const { active, scheduled, tiers, renewalAt, canSelect, canManage } = addons;
    const [version, setVersion] = useState('');
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [error, setError] = useState('');
    const scheduledVersion = scheduled ? scheduled.tier?.version ?? null : active?.version ?? null;
    const choices = canSelect ? tiers.filter(tier => tier.version !== active?.version && tier.version !== scheduledVersion) : [];
    const selected = choices.find(tier => tier.version === version);
    const busy = saving || saved;
    const selectedCapacity = selected && addons.baseBytes + selected.storageBytes;
    const tooSmall = selectedCapacity !== undefined && selectedCapacity < addons.effectiveBytes && storageUsed > selectedCapacity;
    const scheduledLimit = scheduled ? addons.baseBytes + (scheduled.tier?.storageBytes ?? 0) : undefined;

    async function changePack(nextVersion: string | null) {
        setSaving(true);
        setError('');
        try {
            await authFetchJson('/api/billing/storage-addon', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ version: nextVersion, expectedRenewalAt: renewalAt, expectedChangeId: scheduled?.id ?? null }),
            });
            setSaved(true);
            onRefresh?.();
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Could not update your storage pack.');
        } finally {
            setSaving(false);
        }
    }

    return <section aria-label="Storage packs" className="space-y-4 rounded-xl border border-border p-5">
        <div className="space-y-1">
            <h4 className="font-semibold">Storage packs</h4>
            <p className="text-sm text-muted">
                {formatBytes(addons.effectiveBytes)} total storage, including {formatBytes(addons.baseBytes)} from your plan.
            </p>
            {active && <p className="text-sm">
                <span className="font-medium">{packLabel(active)}</span> · {monthlyPrice(active.amountMinor)} before tax
            </p>}
        </div>

        {scheduled && <div className="space-y-1 border-t border-border pt-3 text-sm" role="status">
            {scheduled.tier ? <p>
                <span className="font-medium">{scheduled.tier.name}</span> is scheduled for renewal on{' '}
                <time dateTime={scheduled.effectiveAt}>{dateLabel(scheduled.effectiveAt)}</time>.{' '}
                {formatBytes(scheduled.tier.storageBytes)} extra · {monthlyPrice(scheduled.tier.amountMinor)} before tax.
            </p> : <p>
                Your storage pack is scheduled to end at renewal on{' '}
                <time dateTime={scheduled.effectiveAt}>{dateLabel(scheduled.effectiveAt)}</time>.
            </p>}
            {scheduledLimit !== undefined && storageUsed > scheduledLimit && <p className="text-muted">
                Your files exceed your scheduled capacity. Free up space or keep your current pack before renewal.
            </p>}
        </div>}

        {choices.length > 0 && <form className="space-y-3 border-t border-border pt-3" onSubmit={event => {
            event.preventDefault();
            if (selected && !tooSmall && !busy) void changePack(selected.version);
        }}>
            <fieldset className="space-y-1" disabled={busy}>
                <legend className="text-sm font-medium">Choose a pack for your next renewal</legend>
                <div className="divide-y divide-border">
                    {choices.map(tier => <label key={tier.version} className="flex min-h-11 items-center gap-3 py-2 text-sm">
                        <input type="radio" name="storage-pack" checked={version === tier.version} value={tier.version}
                            onChange={() => setVersion(tier.version)} className="size-4 shrink-0 accent-accent" />
                        <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                            <span className="min-w-0 break-words font-medium">{packLabel(tier)}</span>
                            <span className="tabular-nums">{monthlyPrice(tier.amountMinor)}</span>
                        </span>
                    </label>)}
                </div>
            </fieldset>
            <p className="text-sm text-muted">
                Capacity starts after payment on renewal. Prices are before tax and renew monthly with your plan.
            </p>
            {selectedCapacity !== undefined && <p role="status" className="text-sm">
                {formatBytes(selectedCapacity)} total at renewal. {tooSmall && 'Free up space before selecting this smaller pack.'}
            </p>}
            <Button type="submit" variant="primary" isDisabled={!selected || tooSmall || busy} isPending={saving}>Schedule pack</Button>
        </form>}

        {canManage && (scheduled || active) && <div className="flex flex-wrap gap-2">
            {scheduled && <Button variant="secondary" isDisabled={busy} onPress={() => void changePack(active?.version ?? null)}>
                Undo scheduled change
            </Button>}
            {active && (!scheduled || scheduled.tier) && storageUsed > addons.baseBytes && <p className="text-sm text-muted">
                To remove this pack, reduce storage to {formatBytes(addons.baseBytes)} including pending uploads.
            </p>}
            {active && (!scheduled || scheduled.tier) && <Button variant="secondary" isDisabled={busy || storageUsed > addons.baseBytes} onPress={() => void changePack(null)}>
                Remove at renewal
            </Button>}
        </div>}
        {saved && <p className="text-sm" role="status">Storage pack change saved.</p>}
        {error && <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm text-danger" role="alert">{error}</p>
            {onRefresh && <Button variant="secondary" size="sm" onPress={onRefresh}>Refresh billing</Button>}
        </div>}
    </section>;
}
