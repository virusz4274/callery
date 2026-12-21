import { Button, Card, Chip, Switch } from '@heroui/react';
import { Sparkles, WalletCards } from 'lucide-react';
import { UpgradePlanModal } from './upgrade-plan-modal';
import { UsageProgressBar } from './usage-progress-bar';
import { formatWeightedMinutes } from '@/lib/utils/billing';
import { formatBytes } from './format';
import type { PublicPlan } from '@/lib/billing/public-types';
import { formatMarketingPrice } from '@/lib/marketing-pricing';
import { postpaidThresholdMinor } from '../../../../shared/postpaid-terms';

type CurrentPlanCardProps = {
    planName: string;
    isTrial: boolean;
    canChoosePlan: boolean;
    canToggleOverage: boolean;
    allowOverage: boolean;
    requiresUsageBillingSetup?: boolean;
    overageThresholdMinor?: number;
    isLifetime?: boolean;
    ending?: boolean;
    operatorFunded?: boolean;
    needsBillingAttention?: boolean;
    storageUsed: number;
    storageAlloc: number;
    storagePercent: number;
    transcribeUsed: number;
    transcribeReserved?: number;
    transcribeAlloc: number;
    transcriptionUnlimited?: boolean;
    transcribePercent: number;
    isLoadingPlans: boolean;
    isCheckingOut: boolean;
    isTogglingRules: boolean;
    availablePlans: PublicPlan[];
    onUpgradeOpen: () => void;
    onCheckout: (planKey: string) => void;
    onToggleOverage: (newValue: boolean) => void;
};

export function CurrentPlanCard({
    planName,
    isTrial,
    canChoosePlan,
    canToggleOverage,
    allowOverage,
    requiresUsageBillingSetup = false,
    overageThresholdMinor,
    isLifetime = false,
    ending = false,
    operatorFunded = false,
    needsBillingAttention = false,
    storageUsed,
    storageAlloc,
    storagePercent,
    transcribeUsed,
    transcribeReserved = 0,
    transcribeAlloc,
    transcriptionUnlimited = false,
    transcribePercent,
    isLoadingPlans,
    isCheckingOut,
    isTogglingRules,
    availablePlans,
    onUpgradeOpen,
    onCheckout,
    onToggleOverage,
}: CurrentPlanCardProps) {
    const thresholdMinor = overageThresholdMinor ?? postpaidThresholdMinor(isLifetime);
    const usagePayment = formatMarketingPrice(thresholdMinor / 100, 'USD');
    const usedMinutes = formatWeightedMinutes(transcribeUsed);
    return (
        <Card>
            <Card.Content className="space-y-5 p-5 sm:p-6">
                <div className="flex flex-wrap items-center gap-2">
                    <Chip size="sm" variant="soft" color={isTrial || needsBillingAttention ? 'warning' : 'success'}>
                        {needsBillingAttention ? 'Billing needs attention' : operatorFunded ? 'Administrator funded' : isTrial ? 'Trial active' : 'Plan active'}
                    </Chip>
                </div>

                <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
                    <div className="flex items-start gap-4">
                        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                            <WalletCards className="h-5 w-5" />
                        </div>
                        <div className="space-y-2">
                            <h4 className="text-xl font-semibold text-foreground">{planName}</h4>
                            {isTrial && <p className="max-w-2xl text-sm leading-6 text-muted">
                                Your one-time 30-day trial does not renew monthly. Upgrade before it ends to continue uploading and transcribing.
                            </p>}
                            {operatorFunded && <p className="max-w-2xl text-sm leading-6 text-muted">
                                Your administrator provides this plan. {transcriptionUnlimited ? 'Transcription has no minute quota. Configured provider and service limits still apply.' : 'Processing uses your assigned quotas, features, and expiry.'}
                            </p>}
                        </div>
                    </div>

                    {canChoosePlan && (
                        <UpgradePlanModal
                            plans={availablePlans}
                            isLoadingPlans={isLoadingPlans}
                            isCheckingOut={isCheckingOut}
                            onOpen={onUpgradeOpen}
                            onCheckout={onCheckout}
                        />
                    )}
                </div>

                <div className="space-y-4">
                    <div className="rounded-xl border border-border bg-default-50/70 p-4">
                        <div className="mb-4 flex items-center gap-2 text-sm font-medium text-foreground">
                            <Sparkles className="h-4 w-4 text-primary" />
                            {isLifetime ? 'Storage and transcription' : 'Included usage'}
                        </div>
                        <div className="space-y-4">
                            <UsageProgressBar
                                label="Storage usage"
                                usedLabel={isLifetime ? formatBytes(storageUsed) : `${formatBytes(storageUsed)} / ${formatBytes(storageAlloc)}`}
                                percent={storagePercent}
                            />
                            <UsageProgressBar
                                label="Weighted transcription minutes"
                                usedLabel={transcriptionUnlimited ? `${usedMinutes} used · Unlimited` : isLifetime ? usedMinutes : `${usedMinutes} / ${formatWeightedMinutes(transcribeAlloc)}`}
                                percent={transcriptionUnlimited ? 0 : transcribePercent}
                            />
                            {!transcriptionUnlimited && transcribeReserved > 0 && <p className="text-sm text-muted">
                                Pending jobs reserve another {transcribeReserved} weighted seconds of included time.
                            </p>}
                        </div>
                    </div>


                </div>

                {canToggleOverage && (
                    <div className="rounded-xl border border-border bg-background p-4 sm:p-5">
                        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                            <div className="space-y-2">
                                <div className="flex items-center gap-2">
                                    <h4 className="font-semibold text-foreground">{isLifetime ? 'Lifetime usage billing' : 'Pay for extra usage'}</h4>
                                </div>
                                <p className="max-w-2xl text-sm leading-6 text-muted">
                                    {isLifetime
                                        ? `Use a saved payment method for storage and transcription. We charge ${usagePayment} each time unpaid usage reaches that amount before tax.`
                                        : ending ? `After your included allowances, we charge each time unpaid usage reaches ${usagePayment} before tax. The final usage check applies when your subscription ends.`
                                        : `After your included allowances, we charge your saved card each time unpaid usage reaches ${usagePayment} before tax. The remaining balance is added to your monthly payment. Usage already incurred remains payable if you turn this off.`}
                                </p>
                            </div>

                            {requiresUsageBillingSetup ? <Button onPress={() => onToggleOverage(true)} isPending={isTogglingRules}>Set up usage billing</Button> : <Switch
                                aria-label={isLifetime ? 'Allow Lifetime usage billing' : 'Allow extra usage'}
                                isSelected={allowOverage}
                                onChange={(nextValue) => onToggleOverage(nextValue)}
                                isDisabled={isTogglingRules}
                            >
                                <Switch.Content className="min-h-11 min-w-11 justify-center">
                                    <Switch.Control className={allowOverage ? 'bg-success' : 'bg-default-200'}>
                                        <Switch.Thumb />
                                    </Switch.Control>
                                </Switch.Content>
                            </Switch>}
                        </div>
                    </div>
                )}
            </Card.Content>
        </Card>
    );
}
