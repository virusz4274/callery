import { Card, Chip } from '@heroui/react';
import { Sparkles, WalletCards } from 'lucide-react';
import { UpgradePlanModal } from './upgrade-plan-modal';
import { UsageProgressBar } from './usage-progress-bar';
import { formatWeightedMinutes } from '@/lib/utils/billing';
import { formatBytes } from './format';
import type { PublicPlan, PostpaidOverageStatus } from '@/lib/billing/public-types';
import type { UsagePreferences } from '@/lib/billing/usage-preferences';
import type { UsagePricePresentation } from '@/lib/billing/usage-presentation';
import { UsageControls } from './usage-controls';

type CurrentPlanCardProps = {
    planName: string;
    isTrial: boolean;
    canChoosePlan: boolean;
    canToggleOverage: boolean;
    overage?: PostpaidOverageStatus;
    pricing?: UsagePricePresentation;
    storageUnlimited?: boolean;
    grantRenewsAt?: string;
    isLifetime?: boolean;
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
    onCheckout: (planKey: string, storageAddonVersion?: string) => void;
    onToggleOverage: (usage: UsagePreferences, storageQuoteId?: string) => void;
};

export function CurrentPlanCard({
    planName,
    isTrial,
    canChoosePlan,
    canToggleOverage,
    overage,
    pricing,
    storageUnlimited,
    grantRenewsAt,
    isLifetime = false,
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
                                usedLabel={storageUnlimited ? `${formatBytes(storageUsed)} used · Unlimited` : isLifetime ? formatBytes(storageUsed) : `${formatBytes(storageUsed)} / ${formatBytes(storageAlloc)}`}
                                percent={storageUnlimited ? 0 : storagePercent}
                            />
                            <UsageProgressBar
                                label="Weighted transcription minutes"
                                usedLabel={transcriptionUnlimited ? `${usedMinutes} used · Unlimited` : isLifetime ? usedMinutes : `${usedMinutes} / ${formatWeightedMinutes(transcribeAlloc)}`}
                                percent={transcriptionUnlimited ? 0 : transcribePercent}
                            />
                            {grantRenewsAt && <p className="text-sm text-muted">Minutes refresh on <time dateTime={grantRenewsAt}>{new Date(grantRenewsAt).toLocaleDateString()}</time>.</p>}
                            {!transcriptionUnlimited && transcribeReserved > 0 && <p className="text-sm text-muted">
                                Pending jobs reserve another {transcribeReserved} weighted seconds of included time.
                            </p>}
                        </div>
                    </div>


                </div>

                {canToggleOverage && overage && <UsageControls
                    key={JSON.stringify([overage.usage, overage.setupPending])}
                    status={overage} pricing={pricing} lifetime={isLifetime} pending={isTogglingRules} onSave={onToggleOverage}
                />}
            </Card.Content>
        </Card>
    );
}
