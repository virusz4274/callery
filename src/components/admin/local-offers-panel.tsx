'use client';

import { useState, useTransition } from 'react';
import { Button, Card } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { publishLocalOffers, schedulePublishedLocalUsageRates, type getLocalOfferReview } from '@/app/actions/admin-local-offers';

type Review = NonNullable<Awaited<ReturnType<typeof getLocalOfferReview>>>;
const template = JSON.stringify({
    offers: [{
        key: 'standard', name: 'Standard', description: 'For regular usage', features: ['Email support'],
        interval: 'month', amountMinor: 1000, storageBytes: 2147483648, weightedSeconds: 3600,
        storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.125',
        meterIds: { storage: 'replace-with-storage-meter', transcription: 'replace-with-transcription-meter' },
    }],
    bindings: [{ key: 'standard', productId: 'replace-with-dodo-product' }],
}, null, 2);
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function LocalOffersPanel({ review }: { review: Review }) {
    const router = useRouter();
    const [input, setInput] = useState(review.source ?? template);
    const [reviewed, setReviewed] = useState(false);
    const [rolloutApproval, setRolloutApproval] = useState<string | null>(null);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [pending, startTransition] = useTransition();

    return <Card className="space-y-5 p-5 sm:p-6">
        <div>
            <h2 className="text-lg font-semibold">Dodo {review.environment} catalog</h2>
            <p className="mt-2 max-w-3xl text-sm text-muted">Bind the Dodo product and both usage meters for each offer. Lifetime also needs a separate zero-base monthly usage product. Live orders require launch approval for the published catalog.</p>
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
            <p id="local-offers-help" className="text-sm text-muted">{review.source ? 'Review each product binding and rate before publishing.' : 'Replace the example product and meter IDs and review the rates before publishing.'}</p>
            <label className="flex items-start gap-3 text-sm">
                <input type="checkbox" className="mt-1" checked={reviewed} onChange={event => setReviewed(event.target.checked)} disabled={pending} />
                I reviewed the offer amounts, allowances, usage rates and product bindings.
            </label>
            <Button type="submit" variant="primary" isDisabled={!reviewed || pending}>Verify and publish {review.environment} catalog</Button>
        </form>
        {review.activeId && review.offers.some(offer => !offer.metered) && <div className="space-y-2 border-t border-border pt-4">
            <p className="text-sm text-muted">Existing customers keep their paid terms. A tariff rollout gives matching accounts at least 30 days’ notice before applying the published usage rates.</p>
            <label className="flex items-start gap-3 text-sm">
                <input type="checkbox" className="mt-1" checked={rolloutApproval === review.activeId} disabled={pending}
                    onChange={event => setRolloutApproval(event.target.checked ? review.activeId : null)} />
                I reviewed the published usage rates shown above for existing customers.
            </label>
            <Button variant="secondary" isDisabled={rolloutApproval !== review.activeId || pending} onPress={() => {
                setError(''); setMessage('');
                startTransition(async () => {
                    try {
                        await schedulePublishedLocalUsageRates(review.activeId!, review.reviewScope);
                        setRolloutApproval(null);
                        setMessage('Usage-rate notices queued for existing customers.');
                    } catch (failure) {
                        setError(failure instanceof Error ? failure.message : 'Could not schedule usage-rate notices.');
                    }
                });
            }}>Schedule rollout of published usage rates</Button>
        </div>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {message && <p role="status" className="text-sm text-success">{message}</p>}
    </Card>;
}
