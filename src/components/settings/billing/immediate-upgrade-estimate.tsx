import { Button } from '@heroui/react';
import type { PlanChangeQuote } from '@/lib/billing/public-types';

export function ImmediateUpgradeEstimate({ quote, busy, onRenewal, onDismiss }: {
    quote: PlanChangeQuote;
    busy: boolean;
    onRenewal?: () => void;
    onDismiss: () => void;
}) {
    const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: quote.currency });
    return <section aria-label="Immediate upgrade estimate" className="space-y-3 rounded-xl border border-border p-5">
        <h4 className="font-semibold">Immediate upgrade estimate for {quote.estimate?.targetName ?? quote.targetPlanKey}</h4>
        <p className="text-sm">Immediate checkout is unavailable. {quote.estimate && <>This estimate covers the paid period through {new Date(quote.estimate.paidThrough).toLocaleDateString()}.</>}</p>
        <ul className="space-y-1 text-sm">{quote.lines.map(line => <li key={line.description}>{line.description}: {money.format(line.amountMinor / 100)}</li>)}</ul>
        <p className="font-medium">Estimated total: {money.format(quote.amountDueMinor / 100)}</p>
        {quote.estimate && <p className="text-sm">Full renewal price before tax: {money.format(quote.estimate.renewalPriceMinor / 100)}</p>}
        <div className="flex flex-wrap gap-2">
            {onRenewal && <Button variant="secondary" isPending={busy} onPress={onRenewal}>Review change at renewal</Button>}
            <Button variant="ghost" isDisabled={busy} onPress={onDismiss}>Close estimate</Button>
        </div>
    </section>;
}
