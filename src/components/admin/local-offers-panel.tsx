'use client';

import { useState, useTransition } from 'react';
import { Button, Card } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { publishLocalOffers, type getLocalOfferReview } from '@/app/actions/admin-local-offers';
import { formatBytes } from '@/components/settings/billing/format';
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

    return <Card className="space-y-5 p-5 sm:p-6">
        <div>
            <h2 className="text-lg font-semibold">Dodo {review.environment} catalog</h2>
            <p className="mt-2 max-w-3xl text-sm text-muted">Link each Callery plan to its Dodo product, then verify and publish the terms to approve them for checkout. Lifetime uses a separate zero-price monthly product to save a payment method. Checkout opens when collection is enabled.</p>
        </div>
        {review.offers.length > 0 ? <div className="space-y-2">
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
        </div> : <p className="text-sm text-muted">The editor contains a starter draft. Published terms appear here after verification and publication.</p>}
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
            <label htmlFor="local-offers" className="block text-sm font-medium">Offer terms, product bindings, and storage packs</label>
            <textarea id="local-offers" aria-describedby="local-offers-help" rows={12} value={input}
                onChange={event => { setInput(event.target.value); setReviewed(false); }}
                className="w-full rounded-xl border border-border bg-default p-3 font-mono text-xs" spellCheck={false} disabled={pending} />
            <div id="local-offers-help" className="space-y-1 text-sm text-muted">
                <p>{review.activeId ? 'Review each product binding and rate before publishing.' : 'Replace all four example product IDs and review the rates before publishing.'}</p>
                <p>For Standard and Pro packs, add a <code>storageAddons</code> array with a <code>key</code>, <code>name</code>, <code>storageBytes</code>, and monthly <code>amountMinor</code> in USD cents for each pack.</p>
            </div>
            <label className="flex items-start gap-3 text-sm">
                <input type="checkbox" className="mt-1" checked={reviewed} onChange={event => setReviewed(event.target.checked)} disabled={pending} />
                I reviewed the offer amounts, allowances, usage rates, product bindings, and storage pack terms.
            </label>
            <Button type="submit" variant="primary" isDisabled={!reviewed || pending}>Verify and publish {review.environment} catalog</Button>
        </form>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {message && <p role="status" className="text-sm text-success">{message}</p>}
    </Card>;
}
