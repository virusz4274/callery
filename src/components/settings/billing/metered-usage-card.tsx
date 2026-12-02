import type { BillingAccountStatus, MeteredOverageStatus } from '@/lib/billing/public-types';
import { UsagePriceExamples } from '@/components/usage-price-examples';
import { Button } from '@heroui/react';

function formatUsageCharge(micros: number, currency: MeteredOverageStatus['currency']) {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 6 }).format(micros / 1_000_000);
}

export function MeteredUsageCard({ status, overage, lifetime, onRefresh, onPortal, isOpeningPortal }: {
    status: BillingAccountStatus;
    overage: MeteredOverageStatus;
    lifetime: boolean;
    onRefresh?: () => void;
    onPortal?: () => void;
    isOpeningPortal?: boolean;
}) {
    const { availableMicros, reservedMicros } = status.prepaid;
    return <section aria-label="Metered overage" className="space-y-3 rounded-xl border border-border p-5">
        <h4 className="font-semibold">{lifetime ? 'Metered usage' : 'Metered overage'}</h4>
        {overage.setupPending && <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
            <p>Usage billing setup is awaiting confirmation.</p>
            {onRefresh && <Button size="sm" variant="secondary" onPress={onRefresh}>Check setup status</Button>}
        </div>}
        {overage.usageNeedsAttention && <div className="space-y-2 text-sm" role="status">
            <p>Lifetime usage billing needs attention before new uploads or transcription. {onPortal ? 'Review your payment method and invoices in the billing portal.' : 'Contact support for help restoring usage billing.'}</p>
            <div className="flex flex-wrap gap-2">
                {onPortal && <Button size="sm" variant="secondary" onPress={onPortal} isPending={isOpeningPortal}>Open billing portal</Button>}
                {onRefresh && <Button size="sm" variant="secondary" onPress={onRefresh}>Check billing status</Button>}
            </div>
        </div>}
        {!overage.requiresSetup && (overage.accruedMicros === undefined
            ? <p role="status" className="text-sm text-muted">The current usage estimate is temporarily unavailable.</p>
            : <p className="tabular-nums"><span className="font-medium">{formatUsageCharge(overage.accruedMicros, overage.currency)}</span> estimated {lifetime ? 'usage' : 'extra usage'} recorded for your allowance windows before tax</p>)}
        {overage.renewalAt && <p className="text-sm text-muted">
            {lifetime ? 'Current usage is billed on' : 'Extra usage is added to your renewal bill on'} <time dateTime={overage.renewalAt}>{new Date(overage.renewalAt).toLocaleDateString()}</time>.
        </p>}
        {!overage.requiresSetup && <p className="text-sm text-muted">Recordings that finish after the billing date can appear on a later invoice. Your Dodo invoice shows the final amount.</p>}
        <p className="text-sm text-muted">{!lifetime && 'Callery applies included allowances first. '}Deleting recordings does not lower the storage peak already reached this usage window.</p>
        {status.usagePricing && <UsagePriceExamples pricing={status.usagePricing} />}
        {status.scheduledUsagePricing && <div className="space-y-2 rounded border border-border p-3">
            <p className="text-sm">New usage prices start {new Date(status.scheduledUsagePricing.effectiveAt).toLocaleDateString()}.</p>
            <UsagePriceExamples pricing={status.scheduledUsagePricing.pricing} />
        </div>}
        {status.processing?.ready === false && <p role="status" className="text-sm">AI processing is temporarily paused by the operator. Saved recordings and your billing entitlement remain available.</p>}
        {(availableMicros > 0 || reservedMicros > 0) && <p className="text-sm text-muted">
            Previous prepaid credit remains on your account. {formatUsageCharge(availableMicros, overage.currency)} available · {formatUsageCharge(reservedMicros, overage.currency)} reserved for earlier work.
        </p>}
    </section>;
}
