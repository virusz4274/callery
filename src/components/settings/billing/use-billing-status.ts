import { useEffect, useEffectEvent, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { authFetch } from '@/lib/api-client';
import type { BillingAccountStatus } from '@/lib/billing/public-types';
import type { ProviderPurchaseStatus } from '@/lib/billing/purchases';

function activeOperation(status?: BillingAccountStatus) {
    return status?.replacementSubscription?.purchase?.operationId ?? status?.purchase?.operationId;
}

export function setPaymentOperation(operationId: string) {
    // Passing Next's internal history state back to replaceState skips the router update.
    const state = window.history.state?.callerySettingsSection ? { callerySettingsSection: true } : null;
    const params = new URLSearchParams(window.location.search);
    if (params.get('tab') !== 'billing') return;
    params.set('paymentOperation', operationId);
    window.history.replaceState(state, '', `?${params}${window.location.hash}`);
}

export function useBillingStatus(owner: string | undefined, refetchProfile: () => Promise<void>) {
    const [billingRefresh, setBillingRefresh] = useState(0);
    const [billingRead, setBillingRead] = useState<{ owner: string; status?: BillingAccountStatus; error?: string }>();
    const [purchaseRead, setPurchaseRead] = useState<{ owner: string; purchase: ProviderPurchaseStatus }>();
    const [stopped, setStopped] = useState<{ owner: string; operationId: string; refresh: number }>();
    const currentBilling = billingRead?.owner === owner ? billingRead : undefined;
    const callback = useSearchParams().get('paymentOperation');
    const validCallback = callback && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(callback) ? callback : undefined;
    const paymentOperation = currentBilling ? activeOperation(currentBilling.status) ?? validCallback : undefined;
    const observed = purchaseRead?.owner === owner ? purchaseRead?.purchase : undefined;
    const providerPurchase = observed && observed.operationId === paymentOperation ? observed : null;
    const paused = stopped?.owner === owner && stopped?.operationId === paymentOperation && stopped?.refresh === billingRefresh;
    const refetchBillingProfile = useEffectEvent(() => refetchProfile());

    useEffect(() => {
        if (!owner) return;
        const controller = new AbortController();
        void (async () => {
            try {
                const response = await authFetch('/api/billing/status', { signal: controller.signal });
                if (!response.ok) throw new Error('Billing status could not be loaded.');
                const status = await response.json() as BillingAccountStatus;
                if (controller.signal.aborted) return;
                setBillingRead({ owner, status });
                // An old return link must not retake precedence after the current checkout settles.
                const current = activeOperation(status);
                if (current && validCallback && current !== validCallback
                    && new URLSearchParams(window.location.search).get('paymentOperation') === validCallback) {
                    setPaymentOperation(current);
                }
            } catch {
                if (!controller.signal.aborted) setBillingRead({ owner, error: 'Billing status could not be loaded.' });
            }
        })();
        return () => controller.abort();
    }, [owner, billingRefresh, observed?.status, validCallback]);

    useEffect(() => {
        if (!owner || !paymentOperation || paused) return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let attempts = 0;
        const check = async () => {
            attempts++;
            try {
                const response = await authFetch(`/api/billing/purchases/${encodeURIComponent(paymentOperation)}`, { signal: controller.signal });
                if (!response.ok) throw new Error('Payment status unavailable.');
                const purchase = await response.json() as ProviderPurchaseStatus;
                if (controller.signal.aborted) return;
                setPurchaseRead({ owner, purchase });
                if (purchase.status === 'paid') void refetchBillingProfile();
                if (['paid', 'failed', 'canceled'].includes(purchase.status)) return;
            } catch { /* Keep the last confirmed status visible while retrying. */ }
            if (controller.signal.aborted) return;
            if (attempts < 30) timer = setTimeout(() => { void check(); }, 2000);
            else setStopped({ owner, operationId: paymentOperation, refresh: billingRefresh });
        };
        void check();
        return () => { controller.abort(); clearTimeout(timer); };
    }, [owner, paymentOperation, billingRefresh, paused]);

    return {
        billingAccountStatus: currentBilling?.status,
        billingStatusError: currentBilling?.error ?? (paused ? 'Automatic payment checks have stopped. Refresh billing to check again.' : undefined),
        refreshBillingStatus: () => {
            setBillingRefresh(version => version + 1);
            void refetchProfile();
        },
        providerPurchase,
        checkingProviderPurchase: Boolean(paymentOperation && !providerPurchase && !paused),
    };
}
