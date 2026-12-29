import { useEffect, useState } from 'react';
import { useToast } from '@/components/toast-provider';
import { authFetch } from '@/lib/api-client';
import { SettingsSection } from './settings-section';
import { BillingHistoryCard } from './billing/billing-history-card';
import { CurrentPlanCard } from './billing/current-plan-card';
import type { BillingSettingsProps } from './billing/types';
import type { BillingHistoryResponse } from '@/lib/billing/public-types';
import { useBillingActions } from './billing/use-billing-actions';
import { Button } from '@heroui/react';
import { PostpaidUsageCard } from './billing/postpaid-usage-card';
import { UsageStatementCard } from './billing/usage-statement-card';
import { ReplacementSubscriptionCard } from './billing/replacement-subscription-card';
import { StorageAddonCard } from './billing/storage-addon-card';

const purchaseStatusText = {
    awaiting_provider: 'Preparing checkout…',
    checkout_ready: 'Waiting for payment confirmation.',
    pending: 'Waiting for payment confirmation.',
    action_required: 'Complete verification on the payment page.',
    paid: 'Payment confirmed.',
    failed: 'Payment could not be completed.',
    canceled: 'Checkout canceled.',
    needs_review: 'Payment is awaiting review. Contact support for help.',
};

export function BillingSettings({
    userProfile, providerPurchase, checkingProviderPurchase, billingAccountStatus, billingStatusError, refreshBillingStatus,
}: BillingSettingsProps) {
    const { toast } = useToast();
    const planName = userProfile?.planName || 'Free Trial';
    const postpaidOverage = billingAccountStatus?.postpaidOverage;
    const storageAddons = billingAccountStatus?.storageAddons;
    const historyOwner = userProfile?.id;
    const [billingHistory, setBillingHistory] = useState<{ owner: string; response?: BillingHistoryResponse; error?: string }>();
    const [isInvoicesLoading, setIsInvoicesLoading] = useState(true);
    const [pagination, setPagination] = useState<{ owner: string; page: number }>();
    const [historyRefresh, setHistoryRefresh] = useState(0);
    const ownedPagination = pagination?.owner === historyOwner ? pagination : undefined;
    const historyPage = ownedPagination?.page ?? 0;
    const showHistoryPage = (page: number) => {
        if (historyOwner) setPagination({ owner: historyOwner, page });
    };
    const ownedHistory = billingHistory?.owner === historyOwner ? billingHistory : undefined;
    const history = ownedHistory?.response;
    const nextHistoryPage = history?.nextPage;
    const retryHistory = () => setHistoryRefresh(value => value + 1);
    const [isCancelingSubscription, setIsCancelingSubscription] = useState(false);

    const storageUsed = userProfile?.storageUsed || 0;
    const storageAlloc = storageAddons?.effectiveBytes ?? userProfile?.storageAllocation ?? 0;
    const storagePercent = storageAlloc > 0 ? Math.min(100, (storageUsed / storageAlloc) * 100) : 0;

    const transcribeUsed = userProfile?.billingStatus?.entitlement === 'subscription'
        ? userProfile.transcriptionAllowanceUsed ?? userProfile.transcriptionUsed
        : userProfile?.transcriptionUsed || 0;
    const transcribeAlloc = userProfile?.transcriptionAllocation ?? 0;
    const transcribePercent = transcribeAlloc > 0 ? Math.min(100, (transcribeUsed / transcribeAlloc) * 100) : 0;

    const billingStatus = userProfile?.billingStatus;
    const isTrial = billingStatus?.entitlement === 'trial';
    const hasPaidAccount = billingStatus?.hasPaidAccount === true;
    const isLifetime = Boolean(billingStatus?.lifetimePurchased || postpaidOverage?.feeWaived || billingStatus?.entitlement === 'lifetime');
    const replacement = billingAccountStatus?.replacementSubscription;
    const replacingSubscription = Boolean(replacement?.available || replacement?.purchase);
    const showingReplacementPurchase = Boolean(replacement?.purchase
        && (!providerPurchase || providerPurchase.operationId === replacement.purchase.operationId));
    const operatorFunded = billingStatus?.entitlement === 'admin';
    const checkoutUrl = providerPurchase && billingAccountStatus?.purchase?.operationId === providerPurchase.operationId
        ? providerPurchase.url : undefined;
    const existingCheckout = !hasPaidAccount && Boolean(billingAccountStatus?.purchase);

    const {
        availablePlans,
        isCheckingOut,
        isLoadingPlans,
        isLoadingPortal,
        isTogglingRules,
        isRetryingPostpaidPayment,
        handleCheckout,
        handlePortal,
        handleToggleOverage,
        handlePostpaidRetry,
        handleUpgradeModal,
        handleReplacementModal, handleReplacementCheckout,
    } = useBillingActions(toast, refreshBillingStatus);

    useEffect(() => {
        if (!historyOwner) return;
        const controller = new AbortController();

        async function fetchInvoices(owner: string) {
            setIsInvoicesLoading(true);
            try {
                const query = new URLSearchParams({ limit: '12', page: String(historyPage) });
                const response = await authFetch(`/api/billing/invoices?${query}`, { signal: controller.signal });
                if (!response.ok) throw new Error('Billing history is temporarily unavailable.');
                const data = await response.json() as BillingHistoryResponse;
                if (!controller.signal.aborted) setBillingHistory({ owner, response: data });
            } catch {
                if (!controller.signal.aborted) setBillingHistory({ owner, error: 'Billing history is temporarily unavailable.' });
            } finally {
                if (!controller.signal.aborted) setIsInvoicesLoading(false);
            }
        }

        void fetchInvoices(historyOwner);
        return () => controller.abort();
    }, [hasPaidAccount, historyOwner, historyPage, historyRefresh, providerPurchase?.status]);

    const cancelSubscription = async () => {
        setIsCancelingSubscription(true);
        try {
            const response = await authFetch('/api/billing/subscription/cancel', { method: 'POST' });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(data.error || 'Could not cancel at renewal.');
            }
            window.location.reload();
        } catch (error) {
            toast({ title: 'Cancellation needs attention', description: error instanceof Error ? error.message : 'Please try again.', status: 'danger' });
        } finally { setIsCancelingSubscription(false); }
    };

    return (
        <SettingsSection title="Billing & Plans">
            <div className="space-y-6">
                {billingStatusError && <div role="status" className="space-y-2 rounded-xl border border-border p-4 text-sm">
                    <p>{billingStatusError}</p>
                    <Button variant="secondary" onPress={refreshBillingStatus}>Refresh billing</Button>
                </div>}
                {billingAccountStatus?.collection === 'paused' && (isTrial || hasPaidAccount) && <p role="status" className="rounded-xl border border-border p-4 text-sm">
                    {postpaidOverage ? 'Payment collection is temporarily paused. You can check the status of payments already started.'
                        : 'New checkout is temporarily paused.'}
                </p>}
                {!showingReplacementPurchase && (checkingProviderPurchase || providerPurchase) && <div role="status" className="rounded-xl border border-border p-4 text-sm">
                    <p>{providerPurchase ? purchaseStatusText[providerPurchase.status] : 'Checking payment status…'}</p>
                    {checkoutUrl && <a href={checkoutUrl} className="font-medium underline">Continue checkout</a>}
                </div>}
                {(billingStatus?.lifetimePurchased || postpaidOverage?.feeWaived) && (
                    <div className="rounded-xl border border-border bg-background p-4 text-sm leading-6">
                        {postpaidOverage?.feeWaived ? 'Your Founder access fee was waived.' : 'Your lifetime access is permanent.'}{' '}
                        Storage and transcription are billed based on usage.
                    </div>
                )}
                {billingStatus?.needsAttention && (
                    <div role="status" className="space-y-3 rounded-xl border border-warning p-4 text-sm leading-6">
                        <p className="font-semibold">Review your billing</p>
                        {billingStatus.recoveryReason === 'contract_ended'
                                ? <p>{replacingSubscription
                                    ? 'Your previous subscription ended. You can export your files while access is paused.'
                                    : 'Your paid access ended. Export your files or contact support about renewing.'}</p>
                                : <p>{isLifetime ? 'Your lifetime access is preserved. ' : ''}Complete billing setup or resolve payment issues to start new uploads and transcription.</p>}
                        {billingStatus.recoveryDeadline && <p>Export or restore billing before {new Date(billingStatus.recoveryDeadline).toLocaleDateString()}. Recordings and export archives are removed after this deadline.</p>}
                    </div>
                )}
                {replacement && <ReplacementSubscriptionCard
                    replacement={replacement}
                    observed={providerPurchase}
                    plans={availablePlans}
                    loadingPlans={isLoadingPlans}
                    checkingOut={isCheckingOut}
                    onOpen={handleReplacementModal}
                    onCheckout={handleReplacementCheckout}
                    onRefresh={refreshBillingStatus}
                />}
                <CurrentPlanCard
                    planName={planName}
                    isTrial={isTrial}
                    operatorFunded={operatorFunded}
                    canChoosePlan={billingAccountStatus?.collection === 'ready' && !operatorFunded && !existingCheckout
                        && !replacingSubscription && isTrial && !hasPaidAccount}
                    canToggleOverage={hasPaidAccount && Boolean(postpaidOverage) && !replacingSubscription && billingStatus?.recoveryReason !== 'contract_ended'
                        && (!postpaidOverage?.usageNeedsAttention || postpaidOverage.usage.storage
                            || postpaidOverage.usage.transcription || Boolean(postpaidOverage.requiresSetup))}
                    overage={postpaidOverage}
                    pricing={billingAccountStatus?.usagePricing}
                    storageUnlimited={userProfile?.storageUnlimited}
                    grantRenewsAt={userProfile?.grantTranscriptionRenewsAt}
                    isLifetime={isLifetime}
                    needsBillingAttention={billingStatus?.needsAttention || postpaidOverage?.usageNeedsAttention}
                    storageUsed={storageUsed}
                    storageAlloc={storageAlloc}
                    storagePercent={storagePercent}
                    transcribeUsed={transcribeUsed}
                    transcribeReserved={userProfile?.transcriptionAllowanceReserved}
                    transcribeAlloc={transcribeAlloc}
                    transcriptionUnlimited={userProfile?.transcriptionUnlimited}
                    transcribePercent={transcribePercent}
                    isLoadingPlans={isLoadingPlans}
                    isCheckingOut={isCheckingOut}
                    isTogglingRules={isTogglingRules}
                    availablePlans={availablePlans}
                    onUpgradeOpen={handleUpgradeModal}
                    onCheckout={handleCheckout}
                    onToggleOverage={handleToggleOverage}
                />
                {billingStatus?.paidThrough && <div className="space-y-2 rounded-xl border border-border p-4 text-sm">
                    <p>Paid through {new Date(billingStatus.paidThrough).toLocaleDateString()}.</p>
                    {billingStatus.cancelAtPeriodEnd ? <p>Your subscription will not renew.</p>
                        : billingStatus.canCancelSubscription && !replacingSubscription && <Button variant="secondary" onPress={cancelSubscription}
                            isPending={isCancelingSubscription}>Cancel at renewal</Button>}
                </div>}
                {storageAddons && (storageAddons.active || storageAddons.scheduled || (storageAddons.canSelect && storageAddons.tiers.length > 0)) &&
                    <StorageAddonCard key={`${historyOwner}:${storageAddons.renewalAt}:${storageAddons.scheduled?.id ?? ''}`}
                        addons={storageAddons} storageUsed={storageUsed} onRefresh={refreshBillingStatus} />}
                {billingAccountStatus && hasPaidAccount && !operatorFunded && postpaidOverage &&
                    <PostpaidUsageCard key={historyOwner} status={billingAccountStatus} overage={postpaidOverage} lifetime={isLifetime}
                        onRefresh={refreshBillingStatus} onPortal={billingAccountStatus.capabilities?.portal ? handlePortal : undefined} isOpeningPortal={isLoadingPortal}
                        onRetry={handlePostpaidRetry} isRetrying={isRetryingPostpaidPayment} />}
                {hasPaidAccount && historyOwner && <UsageStatementCard key={`statement:${historyOwner}`} />}

                <BillingHistoryCard
                    current={{
                        invoices: history?.invoices ?? [], isLoading: isInvoicesLoading,
                        error: ownedHistory?.error ?? (history?.unavailable ? 'Current payments are temporarily unavailable.' : undefined),
                        onRetry: retryHistory,
                        onNewer: historyPage > 0 ? () => showHistoryPage(historyPage - 1) : undefined,
                        onOlder: nextHistoryPage === undefined ? undefined : () => showHistoryPage(nextHistoryPage),
                    }}
                    onPortal={billingAccountStatus?.capabilities?.portal ? handlePortal : undefined}
                    isOpeningPortal={isLoadingPortal}
                />
            </div>
        </SettingsSection>
    );
}
