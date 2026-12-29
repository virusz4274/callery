import { useState } from 'react';
import { Button, Modal, Spinner } from '@heroui/react';
import { UsagePriceExamples } from '@/components/usage-price-examples';
import type { PublicPlan } from '@/lib/billing/public-types';
import { formatMarketingPrice } from '@/lib/marketing-pricing';
import { formatBytes } from './format';
import { FOUNDER_STORAGE_MAX_MINOR, USAGE_TERMS } from '../../../../shared/postpaid-terms';

type UpgradePlanModalProps = {
    plans: PublicPlan[];
    isLoadingPlans: boolean;
    isCheckingOut: boolean;
    onOpen: () => void;
    onCheckout: (planKey: string, storageAddonVersion?: string) => void;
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
    const [versions, setVersions] = useState<Record<string, string>>({});
    const subscriptionUsage = plans.some(plan => plan.interval === 'monthly' && plan.overageBilling === 'postpaid');
    const lifetimeUsage = plans.some(plan => plan.interval === 'lifetime' && plan.overageBilling === 'postpaid');
    const usdMinor = (value: number) => formatMarketingPrice(value / 100, 'USD');
    return (
        <Modal>
            <Button variant="primary" className="mt-4 px-6 font-semibold sm:mt-0" onPress={() => { setVersions({}); onOpen(); }}>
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
                                        {plans.map(plan => {
                                            const tiers = !replacement && plan.interval === 'monthly' ? plan.storageAddons : undefined;
                                            const pack = tiers?.find(tier => tier.version === versions[plan.id]);
                                            const totalMinor = Math.round(plan.price * 100) + (pack?.amountMinor ?? 0);
                                            return (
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
                                                            {formatMarketingPrice(totalMinor / 100, plan.currency)}
                                                            <span className="text-sm font-normal text-muted">{plan.interval === 'lifetime' ? 'once + usage' : 'per month before tax'}</span>
                                                        </p>
                                                    </div>
                                                    {plan.interval === 'lifetime' && plan.storageBytes === 0 && plan.weightedMinutes === 0
                                                        ? <p className="text-sm text-muted">All storage and transcription are billed by usage.</p>
                                                        : <ul className="space-y-1 text-sm text-muted">
                                                            {plan.storageBytes !== undefined && <li>{formatBytes(plan.storageBytes + (pack?.storageBytes ?? 0), 3)} storage included</li>}
                                                            {plan.weightedMinutes !== undefined && <li>{new Intl.NumberFormat('en-US').format(plan.weightedMinutes)} weighted minutes per month</li>}
                                                        </ul>}
                                                    {tiers && tiers.length > 0 && <label className="space-y-1 text-sm font-medium">
                                                        <span>Extra storage</span>
                                                        <select className="min-h-11 w-full rounded-lg border border-input bg-background px-2"
                                                            aria-label={plan.name + ' extra storage'} disabled={isCheckingOut}
                                                            value={pack?.version ?? ''} onChange={event => {
                                                                const version = event.currentTarget.value;
                                                                setVersions(current => ({ ...current, [plan.id]: version }));
                                                            }}>
                                                            <option value="">No pack</option>
                                                            {tiers.map(tier => <option key={tier.version} value={tier.version}>
                                                                {tier.name} (+{usdMinor(tier.amountMinor)}/mo)
                                                            </option>)}
                                                        </select>
                                                        {pack && <span className="block text-sm font-normal text-muted">
                                                            {usdMinor(totalMinor)} due today before tax, then monthly plus any extra usage.
                                                        </span>}
                                                    </label>}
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
                                                        onPress={() => onCheckout(plan.key, pack?.version)}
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
                                            );
                                        })}
                                    </div>
                                    {(subscriptionUsage || lifetimeUsage) && <div className="space-y-2 pt-3 text-sm text-muted">
                                        <p>Audio rounds up to 15 seconds before the provider’s weight applies. Storage charges use peak retained storage above any included capacity.</p>
                                        {subscriptionUsage && <p>Extra usage is optional. We collect unpaid usage at {usdMinor(USAGE_TERMS.standard.thresholdMinor)} on Standard or {usdMinor(USAGE_TERMS.pro.thresholdMinor)} on Pro. The rest is due at renewal.</p>}
                                        {lifetimeUsage && <p>Lifetime covers access only. Monthly storage is limited to {usdMinor(FOUNDER_STORAGE_MAX_MINOR)} of usage. We collect usage quarterly or when it reaches {usdMinor(USAGE_TERMS.lifetime.thresholdMinor)}. Large storage balances may require earlier payment.</p>}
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
