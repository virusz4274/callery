'use client';

import { useState, useTransition } from 'react';
import { Button, Card } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { publishLocalOffers, type getLocalOfferReview } from '@/app/actions/admin-local-offers';
import { formatBytes } from '@/components/settings/billing/format';
import { DodoProductPicker, parseCatalogEditor } from './dodo-product-picker';
import { formatUsageUsd } from '@/lib/marketing-pricing';

type Review = NonNullable<Awaited<ReturnType<typeof getLocalOfferReview>>>;
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function LocalOffersPanel({ review }: { review: Review }) {
    const router = useRouter();
    const [input, setInput] = useState(review.source);
    const [reviewed, setReviewed] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [pending, startTransition] = useTransition();
    const catalog = parseCatalogEditor(input);
    const complete = catalog && catalog.offers.every(offer => catalog.bindings.some(row => row.key === offer.key && row.productId.trim())
        && (offer.key !== 'lifetime' || offer.lifetimeUsageProductId?.trim()));
    function edit(value: string) {
        setInput(value);
        setReviewed(false);
        setError('');
        setMessage('');
    }

    return <Card className="space-y-5 p-5 sm:p-6">
        <div>
            <h2 className="text-lg font-semibold">Dodo {review.environment} catalog</h2>
            <p className="mt-2 max-w-3xl text-sm text-muted">Load compatible products from the connected brand. Choose a product for each plan and a separate payment authorization for Founder usage. Publishing verifies each selection with Dodo.</p>
        </div>
        {review.offers.length > 0 && <div className="space-y-2">
            <h3 className="text-sm font-semibold">Published offer terms</h3>
            <ul className="divide-y divide-border border-y border-border text-sm">
                {review.offers.map(offer => <li key={offer.key} className="grid gap-x-4 gap-y-1 py-3 sm:grid-cols-[1fr_auto]">
                    <span className="font-medium">{offer.name}</span>
                    <span>{usd.format(offer.amountMinor / 100)} {offer.interval === 'lifetime' ? 'once + usage' : `per ${offer.interval}`}</span>
                    <span className="text-muted">{offer.interval === 'lifetime' ? 'No included storage or transcription'
                        : `${formatBytes(offer.storageBytes, 2)} and ${offer.weightedSeconds / 60} weighted minutes included`}</span>
                    <span className="text-muted">{offer.interval === 'lifetime' ? 'Rates apply to all usage' : 'Rates apply above allowances'}</span>
                    <span>{formatUsageUsd(offer.transcriptionUsdPerWeightedMinute)} per weighted transcription minute</span>
                    <span>{formatUsageUsd(offer.storageUsdPerGiB)} per GiB-month of storage</span>
                    <span className="text-xs text-muted sm:col-span-2">Catalog units in USD cents · {offer.transcriptionRate} per weighted 15 seconds · {offer.storageRate} per milliGiB</span>
                </li>)}
            </ul>
        </div>}
        {review.storageAddons.length > 0 && <div className="space-y-2">
            <h3 className="text-sm font-semibold">Published storage packs</h3>
            <ul className="divide-y divide-border border-y border-border text-sm">
                {review.storageAddons.map(pack => <li key={pack.version} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2">
                    <span><span className="font-medium">{pack.name}</span> · {formatBytes(pack.storageBytes)} extra</span>
                    <span className="tabular-nums">{usd.format(pack.amountMinor / 100)} per month</span>
                </li>)}
            </ul>
        </div>}
        <form className="space-y-3" onSubmit={event => {
            event.preventDefault();
            if (!complete || !reviewed || pending) return;
            setError(''); setMessage('');
            startTransition(async () => {
                try {
                    await publishLocalOffers(input, review.activeId, reviewed, review.reviewScope);
                    setReviewed(false);
                    setMessage('Catalog published.');
                    router.refresh();
                } catch (failure) {
                    setError(failure instanceof Error ? failure.message : 'Could not publish the catalog.');
                }
            });
        }}>
            {catalog ? <DodoProductPicker catalog={catalog} scope={review.reviewScope} disabled={pending} onChange={edit} />
                : <p className="text-sm text-danger" role="alert">Check the catalog format in the advanced editor.</p>}
            <details className="py-2">
                <summary className="cursor-pointer text-sm font-medium">Advanced catalog settings</summary>
                <label htmlFor="local-offers" className="mt-3 block text-sm font-medium">Offer terms, product bindings, and storage packs</label>
                <p id="local-offers-help" className="my-2 text-sm text-muted">Prices use USD cents. Storage uses bytes. Editing this draft updates the selections above.</p>
                <textarea id="local-offers" aria-describedby="local-offers-help" rows={12} value={input}
                    onChange={event => edit(event.target.value)}
                    className="w-full rounded-xl border border-border bg-default p-3 font-mono text-xs" spellCheck={false} disabled={pending} />
            </details>
            <label className="flex items-start gap-3 text-sm">
                <input type="checkbox" className="mt-1" checked={reviewed} onChange={event => setReviewed(event.target.checked)} disabled={!complete || pending} />
                I reviewed the offer amounts, allowances, usage rates, product bindings, and storage pack terms.
            </label>
            <Button type="submit" variant="primary" isDisabled={!complete || !reviewed || pending} isPending={pending}>Verify and publish {review.environment} catalog</Button>
        </form>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {message && <p role="status" className="text-sm text-success">{message}</p>}
    </Card>;
}
