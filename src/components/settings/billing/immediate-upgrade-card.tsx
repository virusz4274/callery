import { useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import type { ImmediateUpgradeOperation } from '@/lib/billing/public-types';

const statusMessages = {
    preparing: 'Preparing your payment. Check the status before taking another action.',
    checkout_ready: 'Your payment page is ready. Complete payment there to continue.',
    payment_pending: 'Your payment is being verified.',
    applying: 'Your payment was verified. We’re applying the new plan.',
    needs_review: 'The upgrade needs review. Check its status or contact support before trying again.',
    applied: 'Your upgraded plan is active.',
    canceled: 'The upgrade was canceled. Your current plan remains in place.',
} satisfies Record<Exclude<ImmediateUpgradeOperation['state'], 'quoted'>, string>;

export function ImmediateUpgradeCard({
    operation, enabled, uncertain, busy, onConfirm, onCheck, onCancel,
}: {
    operation?: ImmediateUpgradeOperation;
    enabled: boolean;
    uncertain: boolean;
    busy: boolean;
    onConfirm: (operation: ImmediateUpgradeOperation) => void;
    onCheck: () => void;
    onCancel: (operation: ImmediateUpgradeOperation) => void;
}) {
    const [accepted, setAccepted] = useState(false);
    const deadline = operation?.state === 'quoted' ? operation.quoteExpiresAt : operation?.acceptanceExpiresAt;
    const [elapsedDeadline, setElapsedDeadline] = useState(() => deadline && Date.parse(deadline) <= Date.now() ? deadline : undefined);
    const expired = deadline !== undefined && (elapsedDeadline === deadline || !Number.isFinite(Date.parse(deadline)));
    useEffect(() => {
        if (!deadline || !Number.isFinite(Date.parse(deadline))) return;
        const timer = window.setTimeout(() => setElapsedDeadline(deadline), Math.max(0, Date.parse(deadline) - Date.now()));
        return () => window.clearTimeout(timer);
    }, [deadline]);

    if (!operation) return uncertain ? <section aria-label="Immediate upgrade status" className="space-y-3 rounded-xl border border-border p-5">
        <p role="status" className="text-sm">Check the saved upgrade status before taking another payment action.</p>
        <Button variant="secondary" isPending={busy} onPress={onCheck}>Check status</Button>
    </section> : null;
    const { state } = operation;
    const quote = state === 'quoted';
    const terminal = state === 'applied' || state === 'canceled';
    const awaitingPayment = state === 'checkout_ready' || state === 'payment_pending';
    const checkoutUrl = !uncertain && !expired && enabled && awaitingPayment ? operation.url : undefined;
    const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: operation.currency });
    const gross = money.format(operation.grossMinor / 100);
    const paidThrough = new Date(operation.paidThrough).toLocaleDateString();
    const canAccept = quote && !expired && enabled && !uncertain;

    return <section aria-label="Immediate upgrade" className="space-y-4 rounded-xl border border-border p-5">
        <div className="space-y-1">
            <h4 className="font-semibold">Upgrade to {operation.planName}</h4>
            <p className="text-sm text-muted">This upgrade covers the current paid period through {paidThrough}.</p>
        </div>
        <dl className="space-y-1 text-sm tabular-nums">
            <div className="flex justify-between gap-4"><dt>Prorated upgrade</dt><dd>{money.format((operation.grossMinor - operation.taxMinor) / 100)}</dd></div>
            <div className="flex justify-between gap-4"><dt>Tax</dt><dd>{money.format(operation.taxMinor / 100)}</dd></div>
            <div className="flex justify-between gap-4 border-t border-border pt-2 font-semibold">
                <dt>{state === 'applied' || state === 'applying' ? 'Payment total' : 'Upgrade total'}</dt><dd>{gross}</dd>
            </div>
        </dl>
        <p className="text-sm text-muted">Renewal price before tax is {money.format(operation.renewalPriceMinor / 100)}.</p>
        {!terminal && <p className="text-sm">Your current plan stays available for its paid period while we verify and apply the upgrade. Your usage window and prepaid credit carry forward.</p>}
        {uncertain ? <p role="status" className="text-sm">Check the saved upgrade status before taking another payment action.</p>
            : quote && expired ? <p role="status" className="text-sm">This quote has expired. Choose the plan again to review a current amount.</p>
                : awaitingPayment && expired ? <p role="status" className="text-sm">The payment window ended. Check the saved status before taking another action.</p>
                : quote && !enabled ? <p role="status" className="text-sm">New payments are currently paused.</p>
                    : !quote ? <p role="status" className="text-sm">{statusMessages[state]}</p> : null}
        {canAccept && <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={accepted} disabled={busy} onChange={event => setAccepted(event.target.checked)} />
            I approve the one-time charge of {gross}, including tax.
        </label>}
        {canAccept && <p className="text-xs text-muted">Approve by <time dateTime={operation.quoteExpiresAt}>{new Date(operation.quoteExpiresAt).toLocaleTimeString()}</time>.</p>}
        {checkoutUrl && operation.acceptanceExpiresAt && <p className="text-xs text-muted">Pay by <time dateTime={operation.acceptanceExpiresAt}>{new Date(operation.acceptanceExpiresAt).toLocaleString()}</time>.</p>}
        <div className="flex flex-wrap gap-2">
            {canAccept && <Button isPending={busy} isDisabled={!accepted} onPress={() => onConfirm(operation)}>Continue to pay {gross}</Button>}
            {checkoutUrl && <Button isDisabled={busy} onPress={() => window.location.assign(checkoutUrl)}>Continue to payment</Button>}
            {(!quote && !terminal || uncertain) && <Button variant="secondary" isPending={busy} onPress={onCheck}>Check status</Button>}
            {operation.canCancel && !uncertain && !terminal && <Button variant="ghost" isDisabled={busy}
                onPress={() => onCancel(operation)}>{quote ? 'Cancel quote' : 'Cancel upgrade'}</Button>}
        </div>
    </section>;
}
