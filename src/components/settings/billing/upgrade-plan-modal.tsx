import { Button, Modal, Spinner } from '@heroui/react';
import { Check } from 'lucide-react';
import type { PublicPlan } from '@/lib/billing/public-types';
import { formatBytes } from './format';

type UpgradePlanModalProps = {
    plans: PublicPlan[];
    isLoadingPlans: boolean;
    isCheckingOut: boolean;
    onOpen: () => void;
    onCheckout: (planKey: string) => void;
    onImmediateEstimate?: (planKey: string) => void;
    replacement?: boolean;
};

export function UpgradePlanModal({
    plans,
    isLoadingPlans,
    isCheckingOut,
    onOpen,
    onCheckout,
    onImmediateEstimate,
    replacement = false,
}: UpgradePlanModalProps) {
    return (
        <Modal>
            <Button variant="primary" className="mt-4 px-6 font-semibold sm:mt-0" onPress={onOpen}>
                {replacement ? 'Choose a new subscription' : 'Choose a plan'}
            </Button>
            <Modal.Backdrop>
                <Modal.Container>
                    <Modal.Dialog className="sm:max-w-xl">
                        <Modal.CloseTrigger />
                        <Modal.Header>
                            <Modal.Heading>{replacement ? 'Choose a new subscription' : 'Choose a Plan'}</Modal.Heading>
                        </Modal.Header>
                        <Modal.Body>
                            {isLoadingPlans ? (
                                <div className="flex justify-center py-10">
                                    <Spinner size="lg" />
                                </div>
                            ) : plans.length === 0 ? (
                                <p className="py-6 text-sm text-muted">No plans are available for this account.</p>
                            ) : (
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                    {plans.map((plan) => (
                                        <div
                                            key={plan.id}
                                            className={`rounded-xl border p-4 transition-colors ${
                                                plan.isPurchasable
                                                    ? 'border-default-200 hover:border-primary'
                                                    : 'border-default-200/80 bg-default-50/60'
                                            }`}
                                        >
                                            <h3 className="font-semibold text-xl">{plan.name}</h3>
                                            <div className="text-2xl font-bold my-2">
                                                {replacement ? new Intl.NumberFormat('en-US', {
                                                    style: 'currency', currency: plan.currency,
                                                }).format(plan.price) : `$${plan.price}`}{' '}
                                                <span className="text-sm font-normal text-muted">{replacement
                                                    ? `per ${plan.interval === 'yearly' ? 'year' : 'month'} before tax`
                                                    : `/${plan.interval}`}</span>
                                            </div>
                                            {replacement ? <p className="mb-6 text-sm text-muted">{formatBytes(plan.storageBytes ?? 0)} storage and {plan.weightedMinutes ?? 0} weighted minutes included each month.</p> : <ul className="space-y-2 mb-6">
                                                {plan.features.slice(0, 4).map((feature, index) => (
                                                    <li key={index} className="flex items-center gap-2 text-sm text-muted">
                                                        <Check className="w-4 h-4 text-success" />
                                                        {feature}
                                                    </li>
                                                ))}
                                            </ul>}
                                            <Button
                                                slot="close"
                                                className="w-full font-semibold"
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
                                            {plan.immediateEstimateAvailable && onImmediateEstimate && <Button
                                                slot="close"
                                                className="mt-2 w-full"
                                                variant="secondary"
                                                onPress={() => onImmediateEstimate(plan.key)}
                                                isDisabled={isCheckingOut}
                                            >Review immediate upgrade</Button>}
                                            {!plan.isPurchasable && (
                                                <p className="mt-2 text-xs text-muted">
                                                    This plan is visible here, but checkout is not configured yet.
                                                </p>
                                            )}
                                        </div>
                                    ))}
                                </div>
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
