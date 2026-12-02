import { Button } from '@heroui/react';
import type { BillingAccountStatus, PublicPlan } from '@/lib/billing/public-types';
import type { ProviderPurchaseStatus } from '@/lib/billing/purchases';
import { UpgradePlanModal } from './upgrade-plan-modal';

type ReplacementStatus = NonNullable<BillingAccountStatus['replacementSubscription']>;

const purchaseStatusText: Record<ProviderPurchaseStatus['status'], string> = {
    awaiting_provider: 'We’re preparing your checkout.',
    checkout_ready: 'Complete your payment on the checkout page.',
    pending: 'We’re verifying your payment.',
    action_required: 'Finish payment verification on the checkout page.',
    paid: 'Payment is confirmed. Refresh billing to see your new subscription.',
    failed: 'The payment could not be completed. Check the existing checkout before trying again.',
    canceled: 'The checkout was canceled. Refresh billing to see available options.',
    needs_review: 'We’re reviewing this checkout. Check its status before starting another payment.',
};

export function ReplacementSubscriptionCard({ replacement, observed, plans, loadingPlans, checkingOut, onOpen, onCheckout, onRefresh, showPrepaidCredit = true }: {
    replacement: ReplacementStatus;
    observed?: ProviderPurchaseStatus | null;
    plans: PublicPlan[];
    loadingPlans: boolean;
    checkingOut: boolean;
    onOpen: () => void;
    onCheckout: (planKey: string) => void;
    onRefresh?: () => void;
    showPrepaidCredit?: boolean;
}) {
    const purchase = replacement.purchase;
    if (!replacement.available && !purchase) return null;
    const current = purchase && observed?.operationId === purchase.operationId ? observed : undefined;
    const status = current?.status ?? purchase?.status;
    const checkoutUrl = purchase?.canResume && status !== 'paid' && status !== 'canceled' ? current?.url : undefined;

    return <section aria-label="Restart paid access" className="space-y-3 rounded-xl border border-border p-5">
        <h4 className="font-semibold">{purchase ? 'New subscription checkout' : 'Start a new subscription'}</h4>
        <p className="text-sm">{showPrepaidCredit ? 'Any remaining prepaid usage credit and your billing history carry forward.' : 'Your billing history carries forward.'}</p>
        <p className="text-sm text-muted">The new subscription starts after payment is verified. The selected plan includes its own storage and weighted transcription allowance.</p>
        {purchase && status ? <>
            <p role="status" className="text-sm">{purchaseStatusText[status]}</p>
            <div className="flex flex-wrap items-center gap-3">
                {checkoutUrl && <a href={checkoutUrl} className="text-sm font-medium underline">Continue subscription checkout</a>}
                {onRefresh && <Button variant="secondary" onPress={onRefresh}>Check payment status</Button>}
            </div>
        </> : replacement.available && <UpgradePlanModal replacement plans={plans} isLoadingPlans={loadingPlans}
            isCheckingOut={checkingOut} onOpen={onOpen} onCheckout={onCheckout} />}
    </section>;
}
