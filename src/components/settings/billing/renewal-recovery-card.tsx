import { useState } from 'react';
import { Button } from '@heroui/react';
import { authFetch } from '@/lib/api-client';
import type { RenewalRecoveryStatus } from '@/lib/billing/public-types';

type Action = { action: 'preview' } | { action: 'confirm'; operationId: string; confirmed: true };

export function RenewalRecoveryCard({ initial, onPaymentConfirmed, onStatusChanged, onPortal }: {
    initial: RenewalRecoveryStatus;
    onPaymentConfirmed: () => void;
    onStatusChanged?: () => void;
    onPortal?: () => void;
}) {
    const [observed, setObserved] = useState<RenewalRecoveryStatus>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    const status = observed ?? initial;
    const ready = status.state === 'ready' ? status : undefined;
    const amount = ready && new Intl.NumberFormat('en-US', { style: 'currency', currency: ready.currency }).format(ready.amountMinor / 100);

    async function request(action?: Action) {
        setBusy(true);
        setError(undefined);
        try {
            const response = await authFetch('/api/billing/subscription/recovery', action ? {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
            } : undefined);
            if (!response.ok) {
                const body = await response.json().catch(() => null);
                throw new Error(body?.error || 'The renewal status is temporarily unavailable.');
            }
            const result = await response.json() as RenewalRecoveryStatus;
            setObserved(result);
            if (result.state === 'paid') onPaymentConfirmed();
        } catch (failure) {
            // The confirmation may have reached the server. Check the saved
            // action before allowing the customer to start another review.
            if (action?.action === 'confirm') setObserved({ state: 'pending' });
            setError(failure instanceof Error ? failure.message : 'The renewal status is temporarily unavailable.');
        } finally {
            if (action?.action === 'confirm' || !action) onStatusChanged?.();
            setBusy(false);
        }
    }

    return <section className="space-y-3 rounded-xl border border-border p-4 text-sm" aria-label="Overdue renewal">
        <h4 className="font-semibold">Overdue renewal</h4>
        {status.state === 'available' && <p>Review the outstanding renewal and the amount due.</p>}
        {ready && <>
            <p>Pay {amount} for service from {new Date(ready.startsAt).toLocaleDateString()} through {new Date(ready.endsAt).toLocaleDateString()}.</p>
            <p>This payment uses your saved payment method and includes applicable tax. Access resumes after payment is confirmed.</p>
        </>}
        {status.state === 'automatic' && <p>Your payment provider is scheduled to retry on {new Date(status.at).toLocaleString()}.</p>}
        {status.state === 'cooldown' && <p>You can review a manual retry after {new Date(status.at).toLocaleString()}.</p>}
        {status.state === 'pending' && <p role="status">The payment provider is confirming this renewal. Check its status before taking another payment action.</p>}
        {status.state === 'declined' && <p role="status">The renewal retry did not succeed. Review your saved payment method.</p>}
        {status.state === 'unavailable' && <p>Manual retry is currently unavailable for this renewal.</p>}
        {error && <p role="alert" className="text-danger">{error}</p>}
        <div className="flex flex-wrap gap-2">
            {['available', 'automatic', 'cooldown', 'unavailable'].includes(status.state) && <Button variant="secondary" isPending={busy}
                onPress={() => void request({ action: 'preview' })}>Review renewal</Button>}
            {ready && <Button isPending={busy} onPress={() => void request({ action: 'confirm', operationId: ready.id, confirmed: true })}>Retry {amount} payment</Button>}
            {status.state === 'pending' && <Button variant="secondary" isPending={busy} onPress={() => void request()}>Check payment status</Button>}
            {onPortal && status.state !== 'pending' && status.state !== 'paid' && <Button variant="ghost" isDisabled={busy} onPress={onPortal}>Manage payment method</Button>}
        </div>
    </section>;
}
