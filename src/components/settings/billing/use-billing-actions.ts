import type { UsagePreferences } from '@/lib/billing/usage-preferences';
import { useState } from 'react';
import { getUpgradeablePlans } from '@/app/actions/plans';
import type { PostpaidOverageStatus, PublicPlan } from '@/lib/billing/public-types';
import { authFetch } from '@/lib/api-client';
import type { Toast } from '@/components/toast-provider';
import { setPaymentOperation } from './use-billing-status';

type ToastFn = (props: Omit<Toast, 'id'>) => void;
export function useBillingActions(toast: ToastFn, refreshBillingStatus?: () => void) {
    const [isTogglingRules, setIsTogglingRules] = useState(false);
    const [isRetryingPostpaidPayment, setIsRetryingPostpaidPayment] = useState(false);
    const [isLoadingPortal, setIsLoadingPortal] = useState(false);
    const [isCheckingOut, setIsCheckingOut] = useState(false);
    const [availablePlans, setAvailablePlans] = useState<PublicPlan[]>([]);
    const [isLoadingPlans, setIsLoadingPlans] = useState(false);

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

    const handleCheckout = async (planKey: string, storageAddonVersion?: string, purpose?: 'replacement') => {
        setIsCheckingOut(true);
        try {
            const selectedPlan = availablePlans.find(plan => plan.key === planKey);
            if (!selectedPlan?.isPurchasable || !selectedPlan.catalogVersion) throw new Error('Reload the available plans and try again.');
            if (purpose === 'replacement' && selectedPlan.interval !== 'monthly') {
                throw new Error('Choose a recurring subscription from the available plans.');
            }
            const response = await authFetch('/api/billing/checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    planKey,
                    ...(storageAddonVersion ? { storageAddonVersion } : {}),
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
                setPaymentOperation(operationId);
                refreshBillingStatus?.();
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
    const handleReplacementCheckout = (planKey: string) => handleCheckout(planKey, undefined, 'replacement');

    const handleToggleOverage = async (usage: UsagePreferences, storageQuoteId?: string) => {
        setIsTogglingRules(true);
        try {
            const response = await authFetch('/api/billing/settings', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ usage, storageQuoteId }),
            });

            const data: { error?: string; url?: string; operationId?: string } = await response.json();
            if (!response.ok) {
                if (response.status === 409) refreshBillingStatus?.();
                throw new Error(data.error || 'Failed to update settings');
            }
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
                title: 'Usage settings saved',
                status: 'success',
            });

            if (refreshBillingStatus) refreshBillingStatus();
            else window.location.reload();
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
    };
}
