import { useEffect, useState } from 'react';
import { Button, Spinner } from '@heroui/react';
import { UsagePriceExamples } from '@/components/usage-price-examples';
import { authFetch } from '@/lib/api-client';
import type { LifetimeConversionQuote, LifetimeConversionView } from '@/lib/billing/public-types';

const endpoint = '/api/billing/lifetime-conversion';
const date = (value: string) => new Date(value).toLocaleDateString();

function LifetimeOffer({ quote, busy, submit }: { quote: LifetimeConversionQuote; busy: boolean; submit: (quote: LifetimeConversionQuote) => void }) {
    const [accepted, setAccepted] = useState(false);
    const currency = new Intl.NumberFormat(undefined, { style: 'currency', currency: quote.currency });
    const usage = new Intl.NumberFormat(undefined, { style: 'currency', currency: quote.currency, maximumFractionDigits: 6 });
    return <div className="space-y-3 rounded-lg border border-border p-4">
        <h5 className="font-semibold">{quote.name} · {currency.format(quote.priceMinor / 100)} plus applicable tax</h5>
        <p className="text-sm">Keep your current plan through {date(quote.coverageEnd)}. If a renewal is already collected before cancellation is confirmed, you keep that paid period too. Lifetime starts after your final paid period. No subscription credit or refund applies.</p>
        <UsagePriceExamples pricing={quote.usagePricing} />
        <p className="text-sm text-muted">{quote.overageBilling === 'metered'
            ? 'After conversion, set up monthly billing for stored recordings and weighted transcription. Lifetime has no recurring base fee.'
            : 'Lifetime bills stored recordings and weighted transcription from prepaid credit. Your wallet credit carries forward. Automatic top-ups turn off at conversion.'}{' '}
            At today’s storage, the first usage window is estimated at {usage.format(quote.storageMicros / 1_000_000)} for storage.</p>
        <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />
            I accept the one-time price, the switch after my final paid period, and the Lifetime storage and transcription rates.
        </label>
        <Button isPending={busy} isDisabled={!accepted} onPress={() => submit(quote)}>Continue to Lifetime checkout</Button>
    </div>;
}

export function LifetimeConversionCard({ onApplied, metered = false }: { onApplied?: () => void; metered?: boolean }) {
    const [opened, setOpened] = useState(false);
    const [reload, setReload] = useState(0);
    const [state, setState] = useState<{ view?: LifetimeConversionView; error?: string }>();
    const [pending, setPending] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        const fromCheckout = new URLSearchParams(window.location.search).has('lifetimeConversion');
        if (!opened && !fromCheckout) return;
        void authFetch(endpoint, { signal: controller.signal }).then(async response => {
            if (!response.ok) throw new Error('Could not load Lifetime conversion.');
            const view: LifetimeConversionView = await response.json();
            if (!controller.signal.aborted) setState({ view });
        }).catch(() => {
            if (!controller.signal.aborted) setState({ error: 'Could not load Lifetime conversion. Try checking again.' });
        });
        return () => controller.abort();
    }, [opened, reload]);

    const checkAgain = () => { setOpened(true); setReload(value => value + 1); };
    const submit = async (quote: LifetimeConversionQuote) => {
        setPending(true);
        try {
            const response = await authFetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...quote, acceptStorageAndTerms: true }) });
            const purchase = await response.json();
            if (!response.ok) throw new Error(purchase.error || 'Could not start Lifetime checkout.');
            if (purchase.url) window.location.assign(purchase.url);
            else setState({ view: { quotes: [], purchase } });
        } catch (error) { setState({ error: error instanceof Error ? error.message : 'Could not start Lifetime checkout.' }); }
        finally { setPending(false); }
    };
    const view = state?.view, purchase = view?.purchase;
    return <section aria-labelledby="lifetime-conversion-title" className="space-y-3 rounded-xl border border-border p-5">
        <h4 id="lifetime-conversion-title" className="font-semibold">Switch to Lifetime</h4>
        {state?.error && <p role="alert" className="text-sm text-danger">{state.error}</p>}
        {opened && !state && <Spinner aria-label="Loading Lifetime quote" />}
        {view?.state === 'applied' && <p role="status" className="text-sm">{metered
            ? 'Lifetime is active. Review your usage billing above.'
            : 'Lifetime is active. Your prepaid wallet balance is available for usage.'}</p>}
        {view?.state === 'payment_review' && <p role="status" className="text-sm">The Lifetime payment needs review. Your existing subscription is available through its paid period. Contact support for help.</p>}
        {view?.state === 'paid' && <p role="status" className="text-sm">
            {view.cancelAtPeriodEnd ? 'Lifetime payment confirmed. Your subscription is set to stop renewing.' : 'Lifetime payment confirmed. We’re verifying that your subscription stops renewing.'}{' '}
            {view.coverageEnd && `Lifetime will start after your paid period ending ${date(view.coverageEnd)}.`}
        </p>}
        {purchase && <div className="space-y-2">
            <p role="status" className="text-sm">{purchase.status === 'failed' || purchase.status === 'canceled'
                ? 'Checkout did not complete. Your current subscription stays in place.'
                : purchase.status === 'needs_review' ? 'The checkout needs review. Your current subscription stays in place.'
                : 'Finish paying for Lifetime or check the status of your open checkout.'}</p>
            {purchase.url && <Button onPress={() => window.location.assign(purchase.url!)}>Continue Lifetime checkout</Button>}
        </div>}
        {view?.quotes.map(quote => <LifetimeOffer key={JSON.stringify([quote.catalogVersion, quote.coverageEnd, quote.storageBytes, quote.storageMicros])}
            quote={quote} busy={pending} submit={value => { void submit(value); }} />)}
        {view && !view.state && !purchase && !view.quotes.length && <p className="text-sm text-muted">Lifetime conversion is unavailable for your subscription right now.</p>}
        {(!view || (!view.quotes.length && view.state !== 'applied')) && <Button variant="secondary" onPress={checkAgain}>{opened || state ? 'Check status' : 'Review Lifetime offer'}</Button>}
        {view?.state === 'applied' && onApplied && <Button variant="secondary" onPress={onApplied}>Refresh plan details</Button>}
    </section>;
}
