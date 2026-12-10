import { Button, Modal, Spinner } from '@heroui/react';
import { UsagePriceExamples } from '@/components/usage-price-examples';
import type { PublicPlan } from '@/lib/billing/public-types';
import { formatMarketingPrice } from '@/lib/marketing-pricing';
import { formatBytes } from './format';
import { LIFETIME_POSTPAID_MONTHLY_MINIMUM_MINOR, LIFETIME_POSTPAID_THRESHOLD_MINOR, POSTPAID_THRESHOLD_MINOR } from '../../../../shared/postpaid-terms';

type UpgradePlanModalProps = {
    plans: PublicPlan[];
    isLoadingPlans: boolean;
    isCheckingOut: boolean;
    onOpen: () => void;
    onCheckout: (planKey: string) => void;
    replacement?: boolean;
};

export function UpgradePlanModal({
    plans,
    isLoadingPlans,
    isCheckingOut,
    onOpen,
    onCheckout,
    replacement = false,
}: UpgradePlanModalProps) {
    const subscriptionUsage = plans.some(plan => plan.interval === 'monthly' && plan.overageBilling === 'postpaid');
    const lifetimeUsage = plans.some(plan => plan.interval === 'lifetime' && plan.overageBilling === 'postpaid');
    const usdMinor = (value: number) => formatMarketingPrice(value / 100, 'USD');
    return (
        <Modal>
            <Button variant="primary" className="mt-4 px-6 font-semibold sm:mt-0" onPress={onOpen}>
                {replacement ? 'Choose a new subscription' : 'Choose a plan'}
            </Button>
            <Modal.Backdrop>
                <Modal.Container>
                    <Modal.Dialog className="sm:max-w-3xl">
                        <Modal.CloseTrigger />
                        <Modal.Header>
                            <Modal.Heading>{replacement ? 'Choose a new subscription' : 'Choose a plan'}</Modal.Heading>
                        </Modal.Header>
                        <Modal.Body>
                            {isLoadingPlans ? (
                                <div className="flex justify-center py-10">
                                    <Spinner size="lg" />
                                </div>
                            ) : plans.length === 0 ? (
                                <p className="py-6 text-sm text-muted">No plans are available for this account.</p>
                            ) : (
                                <>
                                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                                        {plans.map((plan) => (
                                            <div
                                                key={plan.id}
                                                className={`flex min-w-0 flex-col gap-4 rounded-xl border p-4 ${
                                                    plan.isPurchasable
                                                        ? 'border-default-200'
                                                        : 'border-default-200/80 bg-default-50/60'
                                                }`}
                                            >
                                                <div className="space-y-1">
                                                    <h3 className="text-lg font-semibold">{plan.name}</h3>
                                                    <p className="flex flex-wrap items-baseline gap-x-2 text-2xl font-bold tabular-nums">
                                                        {formatMarketingPrice(plan.price, plan.currency)}
                                                        <span className="text-sm font-normal text-muted">{plan.interval === 'lifetime' ? 'once + usage' : 'per month before tax'}</span>
                                                    </p>
                                                </div>
                                                {plan.interval === 'lifetime' && plan.storageBytes === 0 && plan.weightedMinutes === 0
                                                    ? <p className="text-sm text-muted">All storage and transcription are billed by usage.</p>
                                                    : <ul className="space-y-1 text-sm text-muted">
                                                        {plan.storageBytes !== undefined && <li>{formatBytes(plan.storageBytes)} storage included</li>}
                                                        {plan.weightedMinutes !== undefined && <li>{new Intl.NumberFormat('en-US').format(plan.weightedMinutes)} weighted minutes per month</li>}
                                                    </ul>}
                                                {plan.usagePricing && <div className="space-y-1">
                                                    <h4 className="text-sm font-semibold">{plan.interval === 'lifetime' ? 'Usage rates' : 'Overage rates'}</h4>
                                                    <UsagePriceExamples pricing={plan.usagePricing} />
                                                </div>}
                                                {!replacement && plan.features.length > 0 && <details className="text-sm text-muted">
                                                    <summary className="min-h-8 cursor-pointer content-center font-medium text-foreground">Plan features</summary>
                                                    <ul className="space-y-1 pt-1">
                                                        {plan.features.slice(0, 4).map((feature, index) => <li key={index}>{feature}</li>)}
                                                    </ul>
                                                </details>}
                                                <Button
                                                    slot="close"
                                                    className="mt-auto h-auto min-h-11 w-full min-w-0 whitespace-normal px-3 py-2 text-center font-semibold"
                                                    variant="primary"
                                                    onPress={() => onCheckout(plan.key)}
                                                    isDisabled={isCheckingOut || !plan.isPurchasable}
                                                >
                                                    {isCheckingOut ? (
                                                        <Spinner size="sm" />
                                                    ) : plan.isPurchasable ? (
                                                        replacement ? `Continue with ${plan.name}` : `Choose ${plan.name}`
                                                    ) : (
                                                        'Checkout unavailable'
                                                    )}
                                                </Button>
                                                {!plan.isPurchasable && (
                                                    <p className="mt-2 text-xs text-muted">
                                                        This plan is visible here, but checkout is not configured yet.
                                                    </p>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                    {(subscriptionUsage || lifetimeUsage) && <div className="space-y-2 pt-3 text-sm text-muted">
                                        <p>Audio rounds up to 15 seconds before the provider’s weight applies. Storage charges use peak retained storage above any included capacity.</p>
                                        {subscriptionUsage && <p>Subscriptions use included allowances first. With overage enabled, Callery collects {usdMinor(POSTPAID_THRESHOLD_MINOR)} when unpaid usage reaches that amount and adds the remainder to renewal.</p>}
                                        {lifetimeUsage && <p>Lifetime usage is collected at {usdMinor(LIFETIME_POSTPAID_THRESHOLD_MINOR)} mid-cycle. At month-end, a balance of at least {usdMinor(LIFETIME_POSTPAID_MONTHLY_MINIMUM_MINOR)} is collected and smaller balances carry forward.</p>}
                                    </div>}
                                </>
                            )}
                        </Modal.Body>
                        <Modal.Footer>
                            <Button variant="ghost" slot="close">
                                Close
                            </Button>
                        </Modal.Footer>
                    </Modal.Dialog>
                </Modal.Container>
            </Modal.Backdrop>
        </Modal>
    );
}
