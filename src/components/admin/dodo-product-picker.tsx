'use client';

import { useState, useTransition } from 'react';
import { Button } from '@heroui/react';
import { z } from 'zod';
import { discoverDodoProducts } from '@/app/actions/admin-local-offers';
import { formatBytes } from '@/components/settings/billing/format';
import type { DodoProductRole } from '@/lib/billing/offer-catalog';
import { MANAGED_LAUNCH_OFFERS } from '../../../shared/managed-launch-pricing';

type Product = { id: string; name: string; role: DodoProductRole };
const labels = { standard: 'Standard', pro: 'Pro', lifetime: 'Founder access', lifetimeUsage: 'Founder usage' };
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });

// Preserve every advanced field. The server verifies the complete catalog, including product evidence.
const draft = z.looseObject({
    offers: z.array(z.looseObject({
        key: z.enum(['standard', 'pro', 'lifetime']), amountMinor: z.int().positive(), storageBytes: z.int().nonnegative(),
        weightedSeconds: z.int().nonnegative(), lifetimeUsageProductId: z.string().optional(),
        transcriptionCentsPerWeightedBlock: z.string(), storageCentsPerMilliGiB: z.string(),
    })).min(1),
    bindings: z.array(z.looseObject({ key: z.string(), productId: z.string() })),
    storageAddons: z.array(z.looseObject({ storageBytes: z.int().positive(), amountMinor: z.int().positive() })).optional(),
});

export function parseCatalogEditor(source: string) {
    try { return draft.safeParse(JSON.parse(source)).data; }
    catch { return undefined; }
}

export function DodoProductPicker({ catalog, scope, disabled, onChange }: {
    catalog: z.infer<typeof draft>;
    scope: string;
    disabled: boolean;
    onChange: (value: string) => void;
}) {
    const [products, setProducts] = useState<Product[]>();
    const [error, setError] = useState('');
    const [loading, startLoading] = useTransition();

    function loadProducts() {
        setError('');
        startLoading(async () => {
            try {
                const result = await discoverDodoProducts(scope);
                setProducts(result.products);
                if (result.error) setError(result.error);
            } catch {
                setProducts(undefined);
                setError('Dodo products could not be loaded. Please try again.');
            }
        });
    }

    function select(role: DodoProductRole, id: string) {
        const updated = role === 'lifetimeUsage'
            ? { ...catalog, offers: catalog.offers.map(row => row.key === 'lifetime' ? { ...row, lifetimeUsageProductId: id } : row) }
            : { ...catalog, bindings: catalog.bindings.map(row => row.key === role ? { ...row, productId: id } : row) };
        onChange(JSON.stringify(updated, null, 2));
    }

    const slots = catalog.offers.flatMap(offer => {
        const binding = catalog.bindings.find(row => row.key === offer.key);
        const monthly = offer.key !== 'lifetime';
        const terms = monthly ? formatBytes(offer.storageBytes) + ' · ' + offer.weightedSeconds / 60 + ' weighted minutes'
            : 'One-time app access';
        const rates = usd.format(Number(offer.transcriptionCentsPerWeightedBlock) / 25) + ' per weighted minute · '
            + usd.format(Number(offer.storageCentsPerMilliGiB) * 10) + ' per GiB-month';
        const amount = usd.format(offer.amountMinor / 100) + (monthly ? '/month' : ' once');
        const standardAmount = MANAGED_LAUNCH_OFFERS.find(row => row.key === offer.key)!.price * 100;
        return [
            { role: offer.key, current: binding?.productId, amount, terms, rates, supported: standardAmount === offer.amountMinor && !!binding },
            ...(monthly ? [] : [{ role: 'lifetimeUsage' as const, current: offer.lifetimeUsageProductId, amount: '$0 at setup',
                terms: 'Monthly authorization for usage', rates: 'Usage settles quarterly or earlier at the threshold.', supported: true }]),
        ];
    });
    return <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-sm font-semibold">Connect products</h3>
            <Button type="button" variant="secondary" isDisabled={disabled || loading} isPending={loading} onPress={loadProducts}>
                {products ? 'Refresh Dodo products' : 'Load Dodo products'}
            </Button>
        </div>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="divide-y divide-border border-y border-border">
            {slots.map(({ role, current, amount, terms, rates, supported }) => {
                const choices = products?.filter(product => product.role === role) ?? [];
                const missing = products && supported && !choices.length;
                return <div key={role} className="grid min-w-0 items-center gap-3 py-4 text-sm md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                    <div className="space-y-1">
                        <p className="font-medium">{labels[role]} · <span className="tabular-nums">{amount}</span></p>
                        <p className="text-muted">{terms}</p>
                        <p className="text-xs leading-5 text-muted">{rates}</p>
                    </div>
                    <div className="min-w-0 space-y-1">
                        <select aria-label={labels[role] + ' product'} value={current ?? ''}
                            className="min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-2"
                            disabled={!supported || disabled || loading || !choices.length}
                            onChange={event => select(role, event.currentTarget.value)}>
                            <option value="">{missing ? 'No compatible product' : 'Select a product'}</option>
                            {current && !choices.some(item => item.id === current) && <option value={current}>{current}</option>}
                            {choices.map(item => <option key={item.id} value={item.id}>{item.name} · {item.id}</option>)}
                        </select>
                        {!supported ? <p className="text-xs text-muted">Edit custom pricing and bindings in the advanced editor.</p>
                            : missing ? <p className="text-xs text-warning">Check this product’s price, billing interval and brand in Dodo.</p>
                            : current && <p className="break-all font-mono text-xs text-muted">{current}</p>}
                    </div>
                </div>;
            })}
        </div>
        {!!catalog.storageAddons?.length && <p className="text-sm leading-6 text-muted">
            <span className="font-medium text-foreground">Monthly storage packs</span>{' '}
            {catalog.storageAddons.map(pack => formatBytes(pack.storageBytes) + ' for ' + usd.format(pack.amountMinor / 100)).join(' · ')}
        </p>}
    </div>;
}
