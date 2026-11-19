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
import { isFreeTrialPlanKey } from '@/lib/plans';
import { Button } from '@heroui/react';
import { PrepaidUsageCard } from './billing/prepaid-usage-card';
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
    const allowOverage = userProfile?.billingSettings.allowOverage ?? false;
    const historyOwner = userProfile?.id;
    const [billingHistory, setBillingHistory] = useState<{ owner: string; response?: BillingHistoryResponse; error?: string }>();
    const [isInvoicesLoading, setIsInvoicesLoading] = useState(true);
    const [pagination, setPagination] = useState<{ owner: string; page: number; archivePages: string[]; archiveTopupPages: string[] }>();
    const [historyRefresh, setHistoryRefresh] = useState(0);
    const ownedPagination = pagination?.owner === historyOwner ? pagination : undefined;
    const historyPage = ownedPagination?.page ?? 0;
    const archivePages = ownedPagination?.archivePages ?? [];
    const archiveTopupPages = ownedPagination?.archiveTopupPages ?? [];
    const activeArchiveCursor = archivePages.at(-1);
    const activeArchiveTopupCursor = archiveTopupPages.at(-1);
    const showHistoryPage = (page: number, cursors = archivePages, topupCursors = archiveTopupPages) => {
        if (historyOwner) setPagination({ owner: historyOwner, page, archivePages: cursors, archiveTopupPages: topupCursors });
    };
    const ownedHistory = billingHistory?.owner === historyOwner ? billingHistory : undefined;
    const history = ownedHistory?.response;
    const archived = history?.archived;
    const archivedTopups = history?.archivedTopups;
    const nextHistoryPage = history?.nextPage;
    const nextArchiveCursor = archived?.nextCursor;
    const nextArchiveTopupCursor = archivedTopups?.nextCursor;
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

    const isTrial = userProfile ? isFreeTrialPlanKey(userProfile.planKey) : false;
    const canManageSubscription = userProfile?.billingStatus?.canManageBilling ?? !isTrial;
    const billingStatus = userProfile?.billingStatus;
    const hasLocalBilling = billingStatus?.canBuyUsageCredit !== undefined;
    const migration = billingAccountStatus?.migration;
    const migrating = Boolean(migration || billingStatus?.migrationPending);
    const replacement = billingAccountStatus?.replacementSubscription;
    const replacingSubscription = Boolean(replacement?.available || replacement?.purchase);
    const showingReplacementPurchase = Boolean(replacement?.purchase
        && (!providerPurchase || providerPurchase.operationId === replacement.purchase.operationId));
    const operatorFunded = billingStatus?.entitlement === 'admin';
    const changesExistingSubscription = hasLocalBilling ? billingAccountStatus?.capabilities?.planChanges === true
        : !migrating && (billingStatus?.canChangePlan ?? false);
    const checkoutUrl = (!migrating || migration?.canResume)
        && (!hasLocalBilling || billingAccountStatus?.purchase?.operationId === providerPurchase?.operationId)
        ? providerPurchase?.url : undefined;
    const existingCheckout = billingAccountStatus?.purchase && !hasLocalBilling;
    const scheduledPlanChange = billingStatus?.scheduledPlanChange;

    const {
        availablePlans,
        isCheckingOut,
        isLoadingPlans,
        isLoadingPortal,
        isTogglingRules,
        isResumingUsage,
        handleCheckout,
        handlePortal,
        handleToggleOverage,
        handleUpgradeModal,
        handleReplacementModal, handleReplacementCheckout,
        handleResumeUsage,
        handleImmediateEstimate, handleRenewalFromEstimate, dismissPlanPreview,
        immediateUpgrade, immediateUpgradeUncertain, isUpdatingImmediateUpgrade,
        handleConfirmImmediateUpgrade, handleCheckImmediateUpgrade, handleCancelImmediateUpgrade,
        preview, storageConsent, setStorageConsent, handleConfirmPlanChange, handleCancelPlanChange,
    } = useBillingActions(toast, changesExistingSubscription, billingAccountStatus?.immediateUpgrade?.enabled, historyOwner);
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
                if (activeArchiveCursor) query.set('archiveCursor', activeArchiveCursor);
                if (activeArchiveTopupCursor) query.set('archiveTopupCursor', activeArchiveTopupCursor);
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
    }, [hasLocalBilling, historyOwner, historyPage, activeArchiveCursor, activeArchiveTopupCursor, historyRefresh, providerPurchase?.status]);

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
                {!migrating && billingAccountStatus?.collection === 'paused' && <p role="status" className="rounded-xl border border-border p-4 text-sm">
                    {billingStatus?.recoveryReason === 'contract_ended' || replacingSubscription
                        ? 'New checkout is temporarily paused. Any remaining prepaid usage credit stays on your account.'
                        : 'New checkout is temporarily paused. Your plan and any prepaid usage credit continue under their current terms.'}
                </p>}
                {migration && <div className="space-y-2 rounded-xl border border-border p-4 text-sm">
                    <h4 className="font-semibold">Move your subscription</h4>
                    <p>{migration.offer.name} · {new Intl.NumberFormat('en-US', { style: 'currency', currency: migration.offer.currency }).format(migration.offer.price)}
                        {migration.offer.interval === 'yearly' ? ' per year' : ' per month'} before tax</p>
                    <p>{(migration.offer.storageBytes ?? 0) / 1024 ** 3} GiB and {migration.offer.weightedMinutes ?? 0} weighted minutes included each month.</p>
                    {migration.state === 'ready' && <>
                        <p>Start this checkout before {new Date(migration.checkoutUntil).toLocaleString()}. Your new plan activates after payment is verified.</p>
                        <Button isPending={isCheckingOut} onPress={() => handleCheckout(migration.offer.key, migration.offer)}>Start migration checkout</Button>
                    </>}
                    {migration.state === 'pending' && <p>{migration.canResume ? 'Continue the existing checkout to finish the move.' : 'We’re checking the existing checkout.'} Your new plan activates after payment is verified.</p>}
                    {migration.state === 'paused' && <p>Migration checkout is temporarily unavailable. Check billing again later.</p>}
                    {migration.state === 'expired' && <p>The checkout window expired. Contact support to reopen the move.</p>}
                    {migration.state === 'review' && <p>Billing needs to be checked before you continue. Refresh billing or contact support.</p>}
                    {migration.state !== 'ready' && <Button variant="secondary" onPress={refreshBillingStatus}>Refresh billing</Button>}
                </div>}
                {!showingReplacementPurchase && (checkingProviderPurchase || providerPurchase) && <div role="status" className="rounded-xl border border-border p-4 text-sm">
                    <p>{providerPurchase ? purchaseStatusText[providerPurchase.status] : 'Checking payment status…'}</p>
                    {checkoutUrl && <a href={checkoutUrl} className="font-medium underline">Continue checkout</a>}
                </div>}
                {billingStatus?.lifetimePurchased && (
                    <div className="rounded-xl border border-border bg-background p-4 text-sm leading-6">
                        Your lifetime access is permanent. Storage and transcription are paid separately with usage credit.
                    </div>
                )}
                {billingStatus?.needsAttention && !migrating && (
                    <div role="status" className="space-y-3 rounded-xl border border-warning p-4 text-sm leading-6">
                        <p className="font-semibold">{billingStatus.usageSetup && billingStatus.usageSetup !== 'ready' ? 'Usage billing setup needs attention' : 'Review your billing'}</p>
                        {billingStatus.recoveryReason === 'storage'
                            ? <p>Add usage credit and enable paid overage, or reduce your stored files to the included allowance.</p>
                            : billingStatus.recoveryReason === 'contract_ended'
                                ? <p>{replacingSubscription
                                    ? 'Your previous subscription ended. You can export your files while access is paused.'
                                    : 'Your paid access ended. Export your files or contact support about renewing.'}</p>
                                : <p>{billingStatus.lifetimePurchased ? 'Your lifetime purchase is preserved. ' : ''}Complete billing setup or resolve payment issues to start new uploads and transcription.</p>}
                        {billingStatus.recoveryDeadline && <p>Export or restore billing before {new Date(billingStatus.recoveryDeadline).toLocaleDateString()}. Recordings and export archives are removed after this deadline.</p>}
                        {!hasLocalBilling && (billingStatus.canManageBilling ? (
                            <Button variant="secondary" onPress={handlePortal} isPending={isLoadingPortal}>Update payment method</Button>
                        ) : <p>Contact support to review your billing account.</p>)}
                        {(billingStatus.canResumeUsage ?? (billingStatus.entitlement === 'lifetime' && billingStatus.usageSetup !== 'ready')) && (
                            <div className="space-y-2">
                                <p>Resuming usage billing authorizes ongoing storage and transcription charges at your plan rates.</p>
                                <Button variant="primary" onPress={handleResumeUsage} isPending={isResumingUsage}>Resume usage billing</Button>
                            </div>
                        )}
                    </div>
                )}
                {!migrating && replacement && <ReplacementSubscriptionCard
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
                    isFree={isTrial || operatorFunded}
                    isTrial={isTrial}
                    operatorFunded={operatorFunded}
                    canManageSubscription={canManageSubscription && !hasLocalBilling && !migrating}
                    canChoosePlan={Boolean(billingAccountStatus) && !operatorFunded && !migrating && !existingCheckout
                        && billingStatus?.entitlement !== 'lifetime' && billingAccountStatus?.collection !== 'paused'
                        && !hasProcessingUpgrade && !replacingSubscription && (!hasLocalBilling || changesExistingSubscription)}
                    canToggleLifetimeUsage={hasLocalBilling}
                    allowOverage={allowOverage}
                    isLifetime={billingStatus?.entitlement === 'lifetime'}
                    needsBillingAttention={billingStatus?.needsAttention}
                    storageUsed={storageUsed}
                    storageAlloc={storageAlloc}
                    storagePercent={storagePercent}
                    transcribeUsed={transcribeUsed}
                    transcribeAlloc={transcribeAlloc}
                    transcriptionUnlimited={userProfile?.transcriptionUnlimited}
                    transcribePercent={transcribePercent}
                    isLoadingPortal={isLoadingPortal}
                    isLoadingPlans={isLoadingPlans}
                    isCheckingOut={isCheckingOut || isUpdatingImmediateUpgrade}
                    isTogglingRules={isTogglingRules}
                    availablePlans={availablePlans}
                    onPortal={handlePortal}
                    onUpgradeOpen={handleUpgradeModal}
                    onCheckout={handleCheckout}
                    onImmediateEstimate={hasLocalBilling ? handleImmediateEstimate : undefined}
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
                    <h4 className="font-semibold">Review {preview.timing === 'period_end' ? 'renewal' : 'immediate'} change to {preview.targetPlanKey}</h4>
                    {preview.timing === 'period_end' ? <p className="text-sm">Your current plan stays active until {new Date(preview.effectiveAt).toLocaleString()}. The new plan applies after its renewal payment is confirmed. You can cancel the scheduled change before it takes effect.</p> : <>
                        <p className="text-sm">Your monthly usage window and consumed allowance stay the same. Any unused subscription time credited against this change appears in the quote.</p>
                        <p className="text-sm">Complete payment and any bank verification on the payment page. Your current paid plan stays available until payment is confirmed. The change then takes effect as soon as accepted work and billing checks finish.</p>
                    </>}
                    {preview.targetInterval && preview.timing === 'period_end' && <p className="text-sm">After the change, the plan renews {preview.targetInterval === 'year' ? 'yearly' : 'monthly'}.</p>}
                    <ul className="space-y-1 text-sm">{preview.lines.map((line, index) => <li key={index}>{line.description}: {new Intl.NumberFormat('en-US', { style: 'currency', currency: preview.currency }).format(line.amountMinor / 100)}</li>)}</ul>
                    <p>Due now: {new Intl.NumberFormat('en-US', { style: 'currency', currency: preview.currency }).format(preview.amountDueMinor / 100)}</p>
                    {preview.usagePricing?.tier === 'lifetime' && <>
                        <p className="text-sm text-muted">Lifetime usage is prepaid separately. Usage is billed at the displayed rates for provider-weighted audio and storage. There is no per-recording minimum.</p>
                        <UsagePriceExamples pricing={preview.usagePricing} />
                    </>}
                    {preview.storageOverageConsent && <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={storageConsent} onChange={event => setStorageConsent(event.target.checked)} />I accept prepaid storage charges for retained files above the new allowance.</label>}
                    <p className="text-xs text-muted">Confirm this quote before {new Date(preview.expiresAt).toLocaleTimeString()}. {hasLocalBilling ? 'Extra usage uses your prepaid credit.' : 'Usage charges stay on your regular usage invoice.'}</p>
                    <div className="flex gap-2"><Button onPress={handleConfirmPlanChange} isPending={isCheckingOut} isDisabled={preview.storageOverageConsent && !storageConsent}>{preview.timing === 'period_end' ? 'Schedule plan change' : 'Confirm immediate change'}</Button><Button variant="ghost" onPress={handleCancelPlanChange} isDisabled={isCheckingOut}>Cancel pending change</Button></div>
                </div>}
                {billingAccountStatus && (hasLocalBilling || canManageSubscription) && !isTrial && !operatorFunded && !migrating
                    && <PrepaidUsageCard status={billingAccountStatus} refreshBillingStatus={refreshBillingStatus} />}
                {hasLocalBilling && historyOwner && <UsageStatementCard key={`statement:${historyOwner}`} />}
                {billingAccountStatus?.lifetimeConversion && historyOwner && !replacingSubscription &&
                    <LifetimeConversionCard key={`lifetime:${historyOwner}`} onApplied={refreshBillingStatus} />}

                <BillingHistoryCard
                    current={{
                        invoices: history?.invoices ?? [], isLoading: isInvoicesLoading,
                        error: ownedHistory?.error ?? (history?.unavailable ? 'Current payments are temporarily unavailable.' : undefined),
                        payments: hasLocalBilling, onRetry: retryHistory,
                        onNewer: historyPage > 0 ? () => showHistoryPage(historyPage - 1) : undefined,
                        onOlder: nextHistoryPage === undefined ? undefined : () => showHistoryPage(nextHistoryPage),
                    }}
                    archived={archived && {
                        invoices: archived.invoices, isLoading: isInvoicesLoading,
                        error: archived.unavailable ? 'Previous Stripe invoices are temporarily unavailable.' : undefined,
                        onRetry: () => {
                            showHistoryPage(historyPage, []);
                            retryHistory();
                        },
                        onNewer: archivePages.length ? () => showHistoryPage(historyPage, archivePages.slice(0, -1)) : undefined,
                        onOlder: nextArchiveCursor ? () => showHistoryPage(historyPage, [...archivePages, nextArchiveCursor]) : undefined,
                    }}
                    archivedTopups={archivedTopups && {
                        invoices: archivedTopups.invoices, isLoading: isInvoicesLoading, payments: true,
                        error: archivedTopups.unavailable ? 'Previous usage credit receipts are temporarily unavailable.' : undefined,
                        onRetry: () => {
                            showHistoryPage(historyPage, archivePages, []);
                            retryHistory();
                        },
                        onNewer: archiveTopupPages.length ? () => showHistoryPage(historyPage, archivePages, archiveTopupPages.slice(0, -1)) : undefined,
                        onOlder: nextArchiveTopupCursor ? () => showHistoryPage(historyPage, archivePages, [...archiveTopupPages, nextArchiveTopupCursor]) : undefined,
                    }}
                    onPortal={hasLocalBilling && billingAccountStatus?.capabilities?.portal
                        && billingAccountStatus.renewalRecovery?.state !== 'pending' ? handlePortal : undefined}
                    isOpeningPortal={isLoadingPortal}
                />
            </div>
        </SettingsSection>
    );
}
