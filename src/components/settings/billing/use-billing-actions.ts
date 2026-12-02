import { useEffect, useRef, useState } from 'react';
import { getUpgradeablePlans } from '@/app/actions/plans';
import type { ImmediateUpgradeOperation, ImmediateUpgradeView, PlanChangeQuote, PostpaidOverageStatus, PublicPlan } from '@/lib/billing/public-types';
import { authFetch } from '@/lib/api-client';
import type { Toast } from '@/components/toast-provider';

type ToastFn = (props: Omit<Toast, 'id'>) => void;
type ImmediateUpgradeAction =
    | { action: 'preview'; planKey: string; catalogVersion: string }
    | { action: 'confirm'; quoteId: string; amountMinor: number; currency: 'USD'; accepted: true }
    | { action: 'check' }
    | { action: 'cancel'; operationId: string };

export function useBillingActions(toast: ToastFn, hasSubscription = false, immediateUpgradeEnabled = false, billingOwner?: string, refreshBillingStatus?: () => void) {
    const [isTogglingRules, setIsTogglingRules] = useState(false);
    const [isRetryingPostpaidPayment, setIsRetryingPostpaidPayment] = useState(false);
    const [isLoadingPortal, setIsLoadingPortal] = useState(false);
    const [isCheckingOut, setIsCheckingOut] = useState(false);
    const [availablePlans, setAvailablePlans] = useState<PublicPlan[]>([]);
    const [isLoadingPlans, setIsLoadingPlans] = useState(false);
    const [preview, setPreview] = useState<PlanChangeQuote | null>(null);
    const [storageConsent, setStorageConsent] = useState(false);
    const [immediateResult, setImmediateResult] = useState<{ owner: string; view?: ImmediateUpgradeView; uncertain?: true }>();
    const [activeImmediateOwner, setActiveImmediateOwner] = useState<string>();
    const immediateRequest = useRef<AbortController | null>(null);
    const ownedImmediate = immediateResult?.owner === billingOwner ? immediateResult : undefined;
    const immediateUpgrade = ownedImmediate?.view;
    const immediateUpgradeUncertain = ownedImmediate?.uncertain === true;
    const isUpdatingImmediateUpgrade = Boolean(billingOwner && activeImmediateOwner === billingOwner);

    useEffect(() => () => {
        immediateRequest.current?.abort();
        immediateRequest.current = null;
        setActiveImmediateOwner(undefined);
    }, [billingOwner]);

    const handlePortal = async () => {
        setIsLoadingPortal(true);
        try {
            const response = await authFetch('/api/billing/portal', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ returnUrl: '/settings?tab=billing' }),
            });

            if (!response.ok) {
                const data = await response.json();
                throw new Error(data.error || 'Failed to create portal session');
            }

            const { url } = await response.json();
            window.location.href = url;
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : 'Could not redirect to billing portal.';
            console.error('Portal error:', error);
            toast({
                title: 'Billing Portal Error',
                description: message,
                status: 'danger',
            });
            setIsLoadingPortal(false);
        }
    };

    const loadAvailablePlans = async (purpose?: 'replacement') => {
        setIsLoadingPlans(true);
        try {
            const plans = await getUpgradeablePlans(purpose);
            setAvailablePlans(plans);
        } catch (error) {
            setAvailablePlans([]);
            console.error('Failed to fetch plans:', error);
            toast({ title: 'Error', description: 'Could not load plans.', status: 'danger' });
        } finally {
            setIsLoadingPlans(false);
        }
    };
    const handleUpgradeModal = () => loadAvailablePlans();
    const handleReplacementModal = () => loadAvailablePlans('replacement');

    const loadPlanPreview = async (planKey: string, catalogVersion: string, timing?: 'immediate') => {
        const response = await authFetch('/api/billing/plan-change/preview', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ planKey, catalogVersion, ...(timing ? { timing } : {}) }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not preview this plan change.');
        setPreview(data);
        setStorageConsent(false);
    };

    const reviewPlan = async (planKey: string, catalogVersion: string, timing?: 'immediate') => {
        setIsCheckingOut(true);
        try { await loadPlanPreview(planKey, catalogVersion, timing); }
        catch (error) {
            toast({ title: 'Plan pricing unavailable', description: error instanceof Error ? error.message : 'Try again shortly.', status: 'danger' });
        } finally { setIsCheckingOut(false); }
    };

    const requestImmediateUpgrade = async (action: ImmediateUpgradeAction) => {
        if (!billingOwner || immediateRequest.current) return;
        const controller = new AbortController();
        immediateRequest.current = controller;
        setActiveImmediateOwner(billingOwner);
        try {
            const response = await authFetch('/api/billing/immediate-upgrade', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action), signal: controller.signal,
            });
            const result = await response.json();
            if (controller.signal.aborted) return;
            if (!response.ok) throw new Error(result.error || 'The upgrade status is temporarily unavailable.');
            const next: ImmediateUpgradeView = result;
            setImmediateResult({ owner: billingOwner, view: next });
            if (action.action === 'preview') setPreview(null);
            if (next.operation?.state === 'applied') window.location.reload();
            else if (action.action === 'confirm' && next.operation?.state === 'checkout_ready' && next.operation.url) {
                window.location.assign(next.operation.url);
            }
        } catch (error) {
            if (controller.signal.aborted) return;
            if (action.action === 'confirm' || action.action === 'cancel') {
                setImmediateResult({ owner: billingOwner, view: immediateUpgrade, uncertain: true });
            }
            toast({ title: 'Upgrade needs attention', description: error instanceof Error ? error.message : 'Check the upgrade status and try again.', status: 'warning' });
        } finally {
            if (immediateRequest.current === controller) {
                immediateRequest.current = null;
                setActiveImmediateOwner(undefined);
            }
        }
    };

    const handleImmediateEstimate = (planKey: string) => {
        const plan = availablePlans.find(item => item.key === planKey);
        if (hasSubscription && plan?.immediateEstimateAvailable && plan.catalogVersion) {
            if (immediateUpgradeEnabled) return requestImmediateUpgrade({ action: 'preview', planKey, catalogVersion: plan.catalogVersion });
            return reviewPlan(plan.key, plan.catalogVersion, 'immediate');
        }
    };

    const handleConfirmImmediateUpgrade = (quote: ImmediateUpgradeOperation) => requestImmediateUpgrade({
        action: 'confirm', quoteId: quote.id, amountMinor: quote.grossMinor, currency: quote.currency, accepted: true,
    });
    const handleCheckImmediateUpgrade = () => requestImmediateUpgrade({ action: 'check' });
    const handleCancelImmediateUpgrade = (operation: ImmediateUpgradeOperation) => requestImmediateUpgrade({ action: 'cancel', operationId: operation.id });

    const handleRenewalFromEstimate = () => {
        if (preview?.confirmable === false && preview.targetCatalogVersion) {
            return reviewPlan(preview.targetPlanKey, preview.targetCatalogVersion);
        }
    };

    const dismissPlanPreview = () => {
        setPreview(null);
        setStorageConsent(false);
    };

    const handleCheckout = async (planKey: string, purpose?: 'replacement') => {
        setIsCheckingOut(true);
        try {
            const selectedPlan = availablePlans.find(plan => plan.key === planKey);
            if (!selectedPlan?.isPurchasable || !selectedPlan.catalogVersion) throw new Error('Reload the available plans and try again.');
            if (purpose === 'replacement' && (selectedPlan.interval !== 'monthly' && selectedPlan.interval !== 'yearly')) {
                throw new Error('Choose a recurring subscription from the available plans.');
            }
            if (hasSubscription && purpose !== 'replacement') {
                await loadPlanPreview(selectedPlan.key, selectedPlan.catalogVersion);
                setIsCheckingOut(false);
                return;
            }
            const response = await authFetch('/api/billing/checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    planKey,
                    catalogVersion: selectedPlan.catalogVersion,
                    ...(purpose === 'replacement' ? { replacementSubscription: true } : {}),
                    returnUrl: '/settings?tab=billing',
                }),
            });

            if (!response.ok) {
                const data = await response.json();
                throw new Error(data.error || 'Failed to start checkout');
            }

            const { url, operationId } = await response.json();
            if (typeof url === 'string' && url) window.location.href = url;
            else if (typeof operationId === 'string' && operationId) {
                window.history.replaceState(window.history.state, '', `/settings?tab=billing&paymentOperation=${encodeURIComponent(operationId)}`);
                setIsCheckingOut(false);
            } else throw new Error('Could not start checkout.');
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : 'Could not start checkout.';
            console.error('Checkout error:', error);
            toast({
                title: 'Checkout Error',
                description: message,
                status: 'danger',
            });
            setIsCheckingOut(false);
        }
    };
    const handleReplacementCheckout = (planKey: string) => handleCheckout(planKey, 'replacement');

    const handleConfirmPlanChange = async () => {
        if (!preview || preview.confirmable === false) return;
        setIsCheckingOut(true);
        try {
            const response = await authFetch('/api/billing/plan-change', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previewId: preview.id, storageOverageConsent: storageConsent }) });
            const operation = await response.json();
            if (!response.ok) throw new Error(operation.error || 'Could not apply this plan change.');
            setPreview(null);
            if (operation.state === 'canceled') {
                toast({ title: 'Plan change canceled', description: operation.error || 'Your existing paid plan is unchanged. Request a new quote to try again.', status: 'warning' });
                return;
            }
            if (operation.state === 'needs_review') {
                toast({ title: 'Plan change needs review', description: operation.error || 'Billing needs verification before the change can finish.', status: 'warning' });
                return;
            }
            window.location.reload();
        } catch (error) {
            toast({ title: 'Plan change needs attention', description: error instanceof Error ? error.message : 'Please try again.', status: 'danger' });
        } finally { setIsCheckingOut(false); }
    };
    const handleCancelPlanChange = async () => {
        if (!preview || preview.confirmable === false) return;
        setIsCheckingOut(true);
        try {
            const response = await authFetch('/api/billing/plan-change', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previewId: preview.id }) });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Could not cancel this pending change.');
            setPreview(null);
        } catch (error) { toast({ title: 'Plan change needs attention', description: error instanceof Error ? error.message : 'Please try again.', status: 'danger' }); }
        finally { setIsCheckingOut(false); }
    };

    const handleToggleOverage = async (newValue: boolean) => {
        setIsTogglingRules(true);
        try {
            const response = await authFetch('/api/billing/settings', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ allowOverage: newValue }),
            });

            const data: { error?: string; url?: string; operationId?: string } = await response.json();
            if (!response.ok) throw new Error(data.error || 'Failed to update settings');
            if (typeof data.url === 'string' && data.url) {
                window.location.assign(data.url);
                return;
            }
            if (data.operationId) {
                toast({ title: 'Usage billing setup is pending', description: 'Check billing for confirmation before starting new usage.', status: 'default' });
                refreshBillingStatus?.();
                return;
            }

            toast({
                title: `Pay per usage ${newValue ? 'enabled' : 'disabled'}`,
                status: 'success',
            });

            window.location.reload();
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : 'An unknown error occurred';
            toast({ title: 'Error', description: message, status: 'danger' });
        } finally {
            setIsTogglingRules(false);
        }
    };

    const handlePostpaidRetry = async (retry: NonNullable<PostpaidOverageStatus['retry']>) => {
        setIsRetryingPostpaidPayment(true);
        try {
            const response = await authFetch('/api/billing/settings', {
                method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ postpaidRetry: retry }),
            });
            const data: { error?: string } = await response.json();
            if (!response.ok) throw new Error(data.error || 'The payment retry could not be started.');
            toast({ title: 'Payment retry requested', description: 'Check billing for confirmation before taking another payment action.', status: 'default' });
        } catch (error) {
            toast({ title: 'Check payment status', description: error instanceof Error ? error.message : 'The payment retry could not be confirmed.', status: 'warning' });
        } finally {
            refreshBillingStatus?.();
            setIsRetryingPostpaidPayment(false);
        }
    };

    return {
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
    };
}
