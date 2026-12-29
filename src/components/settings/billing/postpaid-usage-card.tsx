import { UsagePriceExamples } from '@/components/usage-price-examples';
import type { BillingAccountStatus, PostpaidOverageStatus } from '@/lib/billing/public-types';
import { Button } from '@heroui/react';
import { POSTPAID_MINIMUM_MINOR } from '../../../../shared/postpaid-terms';
import { StorageRecovery } from './storage-recovery';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = (minor: number) => usd.format(minor / 100);
const date = (value: string) => new Date(value).toLocaleDateString();

const issueMessages: Record<string, string> = {
    payment_failed: 'The last payment could not be completed. Review the payment options to resume extra usage.',
    payment_unverified: 'We are confirming the last payment. Extra usage is paused while we check.',
    payment_reversed: 'A previous payment was refunded or disputed. Extra usage is paused while the balance is reviewed.',
    authorization_unavailable: 'Your saved payment method needs attention.',
    billing_cycle_unverified: 'We could not confirm your billing period. Contact support for help.',
};

const receiptLabels = { threshold: 'Usage payment', renewal: 'Monthly payment', final: 'Final usage payment' };
const reversalLabels: Record<string, string> = { full: 'Refunded', partial: 'Partially refunded', disputed: 'Disputed', pending: 'Under review' };

export function PostpaidUsageCard({ status, overage, lifetime, onRefresh, onPortal, isOpeningPortal, onRetry, isRetrying }: {
    status: BillingAccountStatus;
    overage: PostpaidOverageStatus;
    lifetime: boolean;
    onRefresh?: () => void;
    onPortal?: () => void;
    isOpeningPortal?: boolean;
    onRetry: (retry: NonNullable<PostpaidOverageStatus['retry']>) => void;
    isRetrying: boolean;
}) {
    const { retry, actionUrl } = overage;
    const needsAttention = Boolean(overage.issue || overage.usageNeedsAttention || retry || actionUrl);
    const ending = status.subscription?.cancelAtPeriodEnd;
    const showEstimate = overage.nextChargeMinor > 0;
    return <section aria-label={lifetime ? 'Usage charges' : 'Extra usage charges'} className="space-y-4 rounded-xl border border-border p-5">
        <h4 className="font-semibold">{lifetime ? 'Usage charges' : 'Extra usage charges'}</h4>
        {overage.storageRecoveryDeadline && <StorageRecovery key={overage.storageRecoveryDeadline}
            deadline={overage.storageRecoveryDeadline} onRefresh={onRefresh} />}
        {overage.setupPending && <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
            <p>Usage billing setup is awaiting confirmation.</p>
            {onRefresh && <Button size="sm" variant="secondary" onPress={onRefresh}>Check setup status</Button>}
        </div>}
        {needsAttention && <div className="space-y-2 text-sm" role="status">
            <p>{actionUrl ? 'Your payment needs confirmation.' : issueMessages[overage.issue ?? ''] ?? 'Review your payment method to continue using paid features.'}</p>
            <div className="flex flex-wrap items-center gap-2">
                {actionUrl && <a href={actionUrl} className="inline-flex min-h-11 items-center font-medium underline underline-offset-4">Complete payment</a>}
                {retry && !actionUrl && <Button size="sm" onPress={() => onRetry(retry)} isPending={isRetrying}>
                    Retry {money(retry.amountMinor)} payment
                </Button>}
                {onPortal && !actionUrl && <Button size="sm" variant="secondary" onPress={onPortal} isPending={isOpeningPortal}>Open billing portal</Button>}
                {onRefresh && <Button size="sm" variant="secondary" onPress={onRefresh}>Check payment status</Button>}
            </div>
        </div>}
        {!overage.requiresSetup && <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
                <dt className="text-muted">Unpaid usage before tax</dt>
                <dd className="font-medium tabular-nums">{money(overage.unpaidMinor)}</dd>
            </div>
            {Boolean(overage.waivedMinor) && <div>
                <dt className="text-muted">Usage balance waived</dt>
                <dd className="font-medium tabular-nums">{money(overage.waivedMinor ?? 0)}</dd>
            </div>}
            {overage.pendingMinor !== undefined ? <div>
                <dt className="text-muted">{overage.issue === 'payment_failed' ? 'Payment to resolve before tax' : 'Payment awaiting confirmation before tax'}</dt>
                <dd className="font-medium tabular-nums">{money(overage.pendingMinor)}</dd>
            </div> : overage.nextChargeAt && <div>
                {showEstimate ? <>
                    <dt className="text-muted">Estimated payment on <time dateTime={overage.nextChargeAt}>{date(overage.nextChargeAt)}</time></dt>
                    <dd className="font-medium tabular-nums">{money(overage.nextChargeMinor)} before tax</dd>
                    {overage.baseMinor > 0 && <dd className="text-muted">Includes {money(overage.baseMinor)} base price</dd>}
                    {Boolean(overage.nextStorageAddonMinor) && <dd className="text-muted">Includes {money(overage.nextStorageAddonMinor ?? 0)} storage pack</dd>}
                </> : <>
                    <dt className="text-muted">{lifetime ? 'Next quarterly billing check' : ending ? 'Final usage check' : 'Next monthly billing check'}</dt>
                    <dd className="font-medium"><time dateTime={overage.nextChargeAt}>{date(overage.nextChargeAt)}</time></dd>
                </>}
            </div>}
        </dl>}
        <p className="text-sm text-muted">
            {lifetime ? 'You pay for the storage and transcription you use.' : 'Callery uses your included allowances first.'}{' '}
            We collect unpaid usage when it reaches {money(overage.thresholdMinor)} before tax.{' '}
            {lifetime
                ? `Remaining usage is due quarterly. Balances under ${money(POSTPAID_MINIMUM_MINOR)} carry forward. Large storage balances may be collected earlier to cover the next month.`
                : ending ? `Final balances below ${money(POSTPAID_MINIMUM_MINOR)} are waived.` : 'Remaining usage is added to your monthly plan payment.'}
        </p>
        {status.usagePricing && <div className="space-y-2">
            <h5 className="text-sm font-semibold">Your plan’s rates</h5>
            <UsagePriceExamples pricing={status.usagePricing} />
            {status.usagePricing.ready && <p className="text-sm text-muted">
                {lifetime ? 'Storage charges use your highest retained storage each month.' : 'Storage charges use your highest retained storage above your allowance during the billing period.'}
            </p>}
        </div>}
        {overage.receipts.length > 0 && <div className="space-y-1 border-t border-border pt-3">
            <h5 className="text-sm font-semibold">Recent usage payments</h5>
            <ul className="divide-y divide-border text-sm">
                {overage.receipts.map(receipt => <li key={receipt.operationId} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 py-2">
                    <div>
                        <p className="font-medium">{lifetime && receipt.kind === 'renewal' ? 'Usage settlement' : receiptLabels[receipt.kind]}</p>
                        <p className="text-muted"><time dateTime={receipt.paidAt}>{date(receipt.paidAt)}</time>{receipt.reversal && <> · {reversalLabels[receipt.reversal] ?? 'Under review'}</>}</p>
                    </div>
                    <p className="text-right font-medium tabular-nums">{money(receipt.grossMinor)}</p>
                    {(receipt.baseMinor > 0 || Boolean(receipt.previouslyPaidMinor)) && <div className="col-span-2 mt-1 tabular-nums sm:text-right">
                        {receipt.baseMinor > 0 && <p className="text-muted">
                            {money(receipt.baseMinor)} base
                            {Boolean(receipt.storageAddonMinor) && ` + ${money(receipt.storageAddonMinor ?? 0)} ${receipt.storageAddonName || 'storage pack'}`}
                            {' + '}{money(receipt.usageMinor)} usage before tax
                        </p>}
                        {Boolean(receipt.previouslyPaidMinor) && <p className="text-muted">
                            {money(receipt.usageMinor + (receipt.previouslyPaidMinor ?? 0))} total usage · {money(receipt.previouslyPaidMinor ?? 0)} paid earlier
                        </p>}
                    </div>}
                </li>)}
            </ul>
        </div>}
    </section>;
}
