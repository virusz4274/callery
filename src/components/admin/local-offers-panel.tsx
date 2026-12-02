'use client';

import { useState, useTransition } from 'react';
import { Button, Card } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { publishLocalOffers, type getLocalOfferReview } from '@/app/actions/admin-local-offers';

type Review = NonNullable<Awaited<ReturnType<typeof getLocalOfferReview>>>;
const template = JSON.stringify({
    offers: [{
        key: 'standard', name: 'Standard', description: 'For regular usage', features: ['Email support'],
        interval: 'month', amountMinor: 1000, storageBytes: 2147483648, weightedSeconds: 3600,
        storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.125',
        postpaid: true,
    }],
    bindings: [{ key: 'standard', productId: 'replace-with-dodo-product' }],
}, null, 2);
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function LocalOffersPanel({ review }: { review: Review }) {
    const router = useRouter();
    const [input, setInput] = useState(review.source ?? template);
    const [reviewed, setReviewed] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [pending, startTransition] = useTransition();

    return <Card className="space-y-5 p-5 sm:p-6">
        <div>
            <h2 className="text-lg font-semibold">Dodo {review.environment} catalog</h2>
            <p className="mt-2 max-w-3xl text-sm text-muted">Bind each monthly postpaid offer to its Dodo recurring product. Lifetime pairs a one-time purchase with a separate zero-price monthly product for card authorization. Live orders require launch approval for the published catalog.</p>
        </div>
        {review.offers.length > 0 && <ul className="divide-y divide-border border-y border-border text-sm">
            {review.offers.map(offer => <li key={offer.key} className="grid gap-1 py-2 sm:grid-cols-[1fr_auto]">
                <span className="font-medium">{offer.name}</span>
                <span>{usd.format(offer.amountMinor / 100)} {offer.interval === 'lifetime' ? 'once' : `per ${offer.interval}`}</span>
                <span className="text-muted">{offer.storageBytes / 1024 ** 3} GiB and {offer.weightedSeconds / 60} weighted minutes</span>
                <span className="text-muted">USD cents per unit · {offer.transcriptionRate} per weighted 15 seconds · {offer.storageRate} per milliGiB</span>
            </li>)}
        </ul>}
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
            <label htmlFor="local-offers" className="block text-sm font-medium">Offer terms and product bindings</label>
            <textarea id="local-offers" aria-describedby="local-offers-help" rows={12} value={input}
                onChange={event => { setInput(event.target.value); setReviewed(false); }}
                className="w-full rounded-xl border border-border bg-default p-3 font-mono text-xs" spellCheck={false} disabled={pending} />
            <p id="local-offers-help" className="text-sm text-muted">{review.source ? 'Review each product binding and rate before publishing.' : 'Replace the example product ID and review the rates before publishing.'}</p>
            <label className="flex items-start gap-3 text-sm">
                <input type="checkbox" className="mt-1" checked={reviewed} onChange={event => setReviewed(event.target.checked)} disabled={pending} />
                I reviewed the offer amounts, allowances, usage rates and product bindings.
            </label>
            <Button type="submit" variant="primary" isDisabled={!reviewed || pending}>Verify and publish {review.environment} catalog</Button>
        </form>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {message && <p role="status" className="text-sm text-success">{message}</p>}
    </Card>;
}
