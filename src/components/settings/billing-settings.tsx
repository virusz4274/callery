import { UsagePriceExamples } from '@/components/usage-price-examples';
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
import { PrepaidUsageCard } from './billing/prepaid-usage-card';
import { MeteredUsageCard } from './billing/metered-usage-card';
import { PostpaidUsageCard } from './billing/postpaid-usage-card';
import { RenewalRecoveryCard } from './billing/renewal-recovery-card';
import { ImmediateUpgradeEstimate } from './billing/immediate-upgrade-estimate';
import { ImmediateUpgradeCard } from './billing/immediate-upgrade-card';
import { UsageStatementCard } from './billing/usage-statement-card';
import { LifetimeConversionCard } from './billing/lifetime-conversion-card';
import { ReplacementSubscriptionCard } from './billing/replacement-subscription-card';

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
    const meteredOverage = billingAccountStatus?.meteredOverage;
    const postpaidOverage = billingAccountStatus?.postpaidOverage;
    const usageBilledAfterUse = Boolean(meteredOverage || postpaidOverage);
    const allowOverage = postpaidOverage?.enabled ?? meteredOverage?.enabled ?? userProfile?.billingSettings.allowOverage ?? false;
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
    const [isCancelingPlanChange, setIsCancelingPlanChange] = useState(false);
    const [isCheckingPlanChange, setIsCheckingPlanChange] = useState(false);

    const storageUsed = userProfile?.storageUsed || 0;
    const storageAlloc = userProfile?.storageAllocation ?? 0;
    const storagePercent = storageAlloc > 0 ? Math.min(100, (storageUsed / storageAlloc) * 100) : 0;

    const transcribeUsed = userProfile?.billingStatus?.entitlement === 'subscription'
        ? userProfile.transcriptionAllowanceUsed ?? userProfile.transcriptionUsed
        : userProfile?.transcriptionUsed || 0;
    const transcribeAlloc = userProfile?.transcriptionAllocation ?? 0;
    const transcribePercent = transcribeAlloc > 0 ? Math.min(100, (transcribeUsed / transcribeAlloc) * 100) : 0;

    const billingStatus = userProfile?.billingStatus;
    const isTrial = billingStatus?.entitlement === 'trial';
    const hasPaidAccount = billingStatus?.hasPaidAccount === true;
    const replacement = billingAccountStatus?.replacementSubscription;
    const replacingSubscription = Boolean(replacement?.available || replacement?.purchase);
    const showingReplacementPurchase = Boolean(replacement?.purchase
        && (!providerPurchase || providerPurchase.operationId === replacement.purchase.operationId));
    const operatorFunded = billingStatus?.entitlement === 'admin';
    const changesExistingSubscription = billingAccountStatus?.capabilities?.planChanges === true;
    const checkoutUrl = providerPurchase && billingAccountStatus?.purchase?.operationId === providerPurchase.operationId
        ? providerPurchase.url : undefined;
    const existingCheckout = !hasPaidAccount && Boolean(billingAccountStatus?.purchase);
    const scheduledPlanChange = billingStatus?.scheduledPlanChange;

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
        handleImmediateEstimate, handleRenewalFromEstimate, dismissPlanPreview,
        immediateUpgrade, immediateUpgradeUncertain, isUpdatingImmediateUpgrade,
        handleConfirmImmediateUpgrade, handleCheckImmediateUpgrade, handleCancelImmediateUpgrade,
        preview, storageConsent, setStorageConsent, handleConfirmPlanChange, handleCancelPlanChange,
    } = useBillingActions(toast, changesExistingSubscription, billingAccountStatus?.immediateUpgrade?.enabled, historyOwner, refreshBillingStatus);
    const upgrade = immediateUpgrade ?? billingAccountStatus?.immediateUpgrade;
    const upgradeState = upgrade?.operation?.state;
    const hasProcessingUpgrade = immediateUpgradeUncertain
        || Boolean(upgradeState && ['preparing', 'checkout_ready', 'payment_pending', 'applying', 'needs_review'].includes(upgradeState));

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

    const cancelScheduledPlanChange = async (id: string) => {
        setIsCancelingPlanChange(true);
        try {
            const response = await authFetch('/api/billing/plan-change', { method: 'DELETE',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previewId: id }) });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'The plan change could not be canceled.');
            window.location.reload();
        } catch (error) {
            toast({ title: 'Plan change needs attention', description: error instanceof Error ? error.message : 'Refresh billing to check the schedule.', status: 'warning' });
            setIsCancelingPlanChange(false);
        }
    };

    const checkScheduledPlanChange = async (id: string) => {
        setIsCheckingPlanChange(true);
        try {
            const response = await authFetch(`/api/billing/plan-change/${encodeURIComponent(id)}`);
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'The plan change could not be checked.');
            if (result.state === 'needs_review') toast({ title: 'Still waiting for confirmation', status: 'default' });
            else window.location.reload();
        } catch (error) {
            toast({ title: 'Could not refresh billing', description: error instanceof Error ? error.message : undefined, status: 'warning' });
        } finally {
            setIsCheckingPlanChange(false);
        }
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
                        : meteredOverage ? 'New checkout is temporarily paused. Existing charges continue under your current terms.'
                        : billingStatus?.recoveryReason === 'contract_ended' || replacingSubscription
                        ? 'New checkout is temporarily paused. Any remaining prepaid usage credit stays on your account.'
                        : 'New checkout is temporarily paused. Your plan and any prepaid usage credit continue under their current terms.'}
                </p>}
                {!showingReplacementPurchase && (checkingProviderPurchase || providerPurchase) && <div role="status" className="rounded-xl border border-border p-4 text-sm">
                    <p>{providerPurchase ? purchaseStatusText[providerPurchase.status] : 'Checking payment status…'}</p>
                    {checkoutUrl && <a href={checkoutUrl} className="font-medium underline">Continue checkout</a>}
                </div>}
                {billingStatus?.lifetimePurchased && (
                    <div className="rounded-xl border border-border bg-background p-4 text-sm leading-6">
                        Your lifetime access is permanent. {postpaidOverage ? 'Storage and transcription are billed based on usage.'
                            : meteredOverage ? 'Storage and transcription are billed monthly based on usage.'
                                : billingAccountStatus ? 'Storage and transcription are paid separately with usage credit.' : ''}
                    </div>
                )}
                {billingStatus?.needsAttention && (
                    <div role="status" className="space-y-3 rounded-xl border border-warning p-4 text-sm leading-6">
                        <p className="font-semibold">Review your billing</p>
                        {billingStatus.recoveryReason === 'storage'
                            ? <p>{usageBilledAfterUse
                                ? 'Review your extra usage setting, or reduce your stored files to the included allowance.'
                                : 'Add usage credit and enable paid overage, or reduce your stored files to the included allowance.'}</p>
                            : billingStatus.recoveryReason === 'contract_ended'
                                ? <p>{replacingSubscription
                                    ? 'Your previous subscription ended. You can export your files while access is paused.'
                                    : 'Your paid access ended. Export your files or contact support about renewing.'}</p>
                                : <p>{billingStatus.lifetimePurchased ? 'Your lifetime purchase is preserved. ' : ''}Complete billing setup or resolve payment issues to start new uploads and transcription.</p>}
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
                    showPrepaidCredit={!usageBilledAfterUse || billingAccountStatus?.prepaid.historyAvailable === true}
                />}
                <CurrentPlanCard
                    planName={planName}
                    isTrial={isTrial}
                    operatorFunded={operatorFunded}
                    canChoosePlan={billingAccountStatus?.collection === 'ready' && !operatorFunded && !existingCheckout
                        && !hasProcessingUpgrade && !replacingSubscription && ((isTrial && !hasPaidAccount) || changesExistingSubscription)}
                    canToggleOverage={hasPaidAccount && Boolean(billingAccountStatus) && !meteredOverage?.usageNeedsAttention
                        && (!postpaidOverage?.usageNeedsAttention || allowOverage || Boolean(postpaidOverage.requiresSetup))}
                    allowOverage={allowOverage}
                    meteredOverage={Boolean(meteredOverage)}
                    postpaidOverage={Boolean(postpaidOverage)}
                    requiresUsageBillingSetup={postpaidOverage?.requiresSetup ?? meteredOverage?.requiresSetup}
                    isLifetime={billingStatus?.entitlement === 'lifetime'}
                    needsBillingAttention={billingStatus?.needsAttention || postpaidOverage?.usageNeedsAttention}
                    storageUsed={storageUsed}
                    storageAlloc={storageAlloc}
                    storagePercent={storagePercent}
                    transcribeUsed={transcribeUsed}
                    transcribeAlloc={transcribeAlloc}
                    transcriptionUnlimited={userProfile?.transcriptionUnlimited}
                    transcribePercent={transcribePercent}
                    isLoadingPlans={isLoadingPlans}
                    isCheckingOut={isCheckingOut || isUpdatingImmediateUpgrade}
                    isTogglingRules={isTogglingRules}
                    availablePlans={availablePlans}
                    onUpgradeOpen={handleUpgradeModal}
                    onCheckout={handleCheckout}
                    onImmediateEstimate={changesExistingSubscription ? handleImmediateEstimate : undefined}
                    onToggleOverage={handleToggleOverage}
                />
                {billingStatus?.paidThrough && <div className="space-y-2 rounded-xl border border-border p-4 text-sm">
                    <p>Paid through {new Date(billingStatus.paidThrough).toLocaleDateString()}.</p>
                    {billingStatus.cancelAtPeriodEnd ? <p>Your subscription will not renew.</p>
                        : billingStatus.canCancelSubscription && !scheduledPlanChange && !replacingSubscription && <Button variant="secondary" onPress={cancelSubscription}
                            isPending={isCancelingSubscription}>Cancel at renewal</Button>}
                </div>}
                {historyOwner && billingAccountStatus?.renewalRecovery && <RenewalRecoveryCard
                    key={`renewal:${historyOwner}`}
                    initial={billingAccountStatus.renewalRecovery}
                    onPaymentConfirmed={() => window.location.reload()}
                    onStatusChanged={refreshBillingStatus}
                    onPortal={billingAccountStatus.capabilities?.portal ? handlePortal : undefined}
                />}
                {scheduledPlanChange && <div role="status" className="space-y-2 rounded-xl border border-border p-4 text-sm">
                    <p>{scheduledPlanChange.state === 'scheduled'
                        ? `Change to ${scheduledPlanChange.targetPlanKey} at renewal on ${new Date(scheduledPlanChange.effectiveAt).toLocaleDateString()}.`
                        : 'The provider is confirming your plan change or cancellation.'}</p>
                    <div className="flex flex-wrap gap-2">
                        {scheduledPlanChange.state === 'needs_review' && <Button variant="secondary" isPending={isCheckingPlanChange}
                            onPress={() => checkScheduledPlanChange(scheduledPlanChange.id)}>Check status</Button>}
                        {scheduledPlanChange.canCancel && <Button variant="secondary" isPending={isCancelingPlanChange}
                            onPress={() => cancelScheduledPlanChange(scheduledPlanChange.id)}>Cancel plan change</Button>}
                    </div>
                </div>}
                {preview?.confirmable === false && <ImmediateUpgradeEstimate
                    quote={preview}
                    busy={isCheckingOut}
                    onRenewal={preview.targetCatalogVersion ? handleRenewalFromEstimate : undefined}
                    onDismiss={dismissPlanPreview}
                />}
                {(upgrade?.operation || immediateUpgradeUncertain) && <ImmediateUpgradeCard
                    key={JSON.stringify([historyOwner, upgrade?.operation?.id])}
                    operation={upgrade?.operation}
                    enabled={upgrade?.enabled === true}
                    uncertain={immediateUpgradeUncertain}
                    busy={isUpdatingImmediateUpgrade}
                    onConfirm={handleConfirmImmediateUpgrade}
                    onCheck={handleCheckImmediateUpgrade}
                    onCancel={handleCancelImmediateUpgrade}
                />}
                {preview && preview.confirmable !== false && <div role="region" aria-label="Confirm plan change" className="space-y-3 rounded-xl border border-primary p-5">
                    <h4 className="font-semibold">Review renewal change to {preview.targetPlanKey}</h4>
                    <p className="text-sm">Your current plan stays active until {new Date(preview.effectiveAt).toLocaleString()}. The new plan applies after its renewal payment is confirmed. You can cancel the scheduled change before it takes effect.</p>
                    {preview.targetInterval && <p className="text-sm">After the change, the plan renews {preview.targetInterval === 'year' ? 'yearly' : 'monthly'}.</p>}
                    <ul className="space-y-1 text-sm">{preview.lines.map((line, index) => <li key={index}>{line.description}: {new Intl.NumberFormat('en-US', { style: 'currency', currency: preview.currency }).format(line.amountMinor / 100)}</li>)}</ul>
                    <p>Due now: {new Intl.NumberFormat('en-US', { style: 'currency', currency: preview.currency }).format(preview.amountDueMinor / 100)}</p>
                    {preview.usagePricing?.tier === 'lifetime' && <>
                        <p className="text-sm text-muted">Lifetime usage is prepaid separately. Usage is billed at the displayed rates for provider-weighted audio and storage. There is no per-recording minimum.</p>
                        <UsagePriceExamples pricing={preview.usagePricing} />
                    </>}
                    {preview.storageOverageConsent && <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={storageConsent} onChange={event => setStorageConsent(event.target.checked)} />I accept prepaid storage charges for retained files above the new allowance.</label>}
                    <p className="text-xs text-muted">Confirm this quote before {new Date(preview.expiresAt).toLocaleTimeString()}. Extra usage uses your prepaid credit.</p>
                    <div className="flex gap-2"><Button onPress={handleConfirmPlanChange} isPending={isCheckingOut} isDisabled={preview.storageOverageConsent && !storageConsent}>Schedule plan change</Button><Button variant="ghost" onPress={handleCancelPlanChange} isDisabled={isCheckingOut}>Cancel pending change</Button></div>
                </div>}
                {billingAccountStatus && hasPaidAccount && !operatorFunded && (postpaidOverage
                    ? <PostpaidUsageCard status={billingAccountStatus} overage={postpaidOverage} lifetime={billingStatus?.entitlement === 'lifetime'}
                        onRefresh={refreshBillingStatus} onPortal={billingAccountStatus.capabilities?.portal ? handlePortal : undefined} isOpeningPortal={isLoadingPortal}
                        onRetry={handlePostpaidRetry} isRetrying={isRetryingPostpaidPayment} />
                    : meteredOverage ? <MeteredUsageCard status={billingAccountStatus} overage={meteredOverage} lifetime={billingStatus?.entitlement === 'lifetime'}
                        onRefresh={refreshBillingStatus} onPortal={billingAccountStatus.capabilities?.portal ? handlePortal : undefined} isOpeningPortal={isLoadingPortal} />
                    : <PrepaidUsageCard status={billingAccountStatus} refreshBillingStatus={refreshBillingStatus} />)}
                {hasPaidAccount && historyOwner && billingAccountStatus && (!usageBilledAfterUse || billingAccountStatus.prepaid.historyAvailable)
                    && <UsageStatementCard key={`statement:${historyOwner}`} historical={usageBilledAfterUse} />}
                {billingAccountStatus?.lifetimeConversion && historyOwner && !replacingSubscription &&
                    <LifetimeConversionCard key={`lifetime:${historyOwner}`} onApplied={refreshBillingStatus} metered={Boolean(meteredOverage)} />}

                <BillingHistoryCard
                    current={{
                        invoices: history?.invoices ?? [], isLoading: isInvoicesLoading,
                        error: ownedHistory?.error ?? (history?.unavailable ? 'Current payments are temporarily unavailable.' : undefined),
                        onRetry: retryHistory,
                        onNewer: historyPage > 0 ? () => showHistoryPage(historyPage - 1) : undefined,
                        onOlder: nextHistoryPage === undefined ? undefined : () => showHistoryPage(nextHistoryPage),
                    }}
                    onPortal={billingAccountStatus?.capabilities?.portal
                        && billingAccountStatus.renewalRecovery?.state !== 'pending' ? handlePortal : undefined}
                    isOpeningPortal={isLoadingPortal}
                />
            </div>
        </SettingsSection>
    );
}
