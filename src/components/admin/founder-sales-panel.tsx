'use client';

import { useState, useTransition } from 'react';
import { Button, Card } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { updateFounderSales, type getLocalOfferReview } from '@/app/actions/admin-local-offers';

type Review = NonNullable<Awaited<ReturnType<typeof getLocalOfferReview>>>;
type Mode = Review['founder']['mode'];
const modes = { public: 'Public', invite: 'Invite only', closed: 'Closed' } as const;
const inputClass = 'rounded-xl border border-border bg-default px-3 py-2 text-sm';

export function FounderSalesPanel({ review }: { review: Review }) {
    const router = useRouter();
    const [pending, startTransition] = useTransition();
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const { mode, revision, invitations, canInvite } = review.founder;
    const [choice, setChoice] = useState<{ mode: Mode; revision: string | null }>();
    const selected = choice?.revision === revision ? choice.mode : mode;

    function save(command: Parameters<typeof updateFounderSales>[0], success: string, form?: HTMLFormElement) {
        setError('');
        setMessage('');
        startTransition(async () => {
            try {
                const result = await updateFounderSales(command, review.reviewScope, review.activeId);
                if (result.error) { setError(result.error); return; }
                form?.reset();
                setMessage(success);
                router.refresh();
            } catch {
                setError('Could not confirm the change. Reload the page to check the current settings.');
            }
        });
    }

    return <Card className="space-y-4 p-5 sm:p-6">
        <div>
            <h2 className="text-lg font-semibold">Founder sales · Dodo {review.environment}</h2>
            <p className="mt-2 text-sm text-muted">Current mode · {modes[mode]}. Existing owners keep access and can set up usage billing.</p>
            <p className="text-sm text-muted">{review.founder.pending} pending Founder checkouts. Buyers can finish an open checkout after sales close.</p>
        </div>
        <form className="space-y-3" onSubmit={event => {
            event.preventDefault();
            if (selected !== mode) save({ action: 'mode', mode: selected, revision }, 'Founder sales updated.');
        }}>
            <fieldset disabled={pending}>
                <legend className="mb-2 text-sm font-medium">Who can start a new checkout?</legend>
                <div className="flex flex-wrap gap-x-5 gap-y-2">
                    {(Object.keys(modes) as Mode[]).map(key => <label key={key} className="flex items-center gap-2 text-sm">
                        <input type="radio" name="mode" value={key} checked={selected === key} onChange={() => setChoice({ mode: key, revision })} />
                        {modes[key]}
                    </label>)}
                </div>
            </fieldset>
            <p className="text-sm text-muted">
                {selected === 'public' ? 'Eligible customers can see a published Founder offer and buy it when collection is enabled.'
                    : selected === 'invite' ? 'Only invited accounts can see and buy the published Founder offer in Billing.'
                        : 'Founder stays hidden and new checkouts are blocked.'}
                {' '}Sync pricing and republish the separate website whenever public availability changes.
            </p>
            {mode === 'invite' && selected !== mode && invitations.length > 0 &&
                <p role="alert" className="text-sm text-warning">Saving this change revokes all unused invitations.</p>}
            <Button type="submit" variant="primary" isDisabled={pending || mode === selected}>Save sales mode</Button>
        </form>
        {mode === 'invite' && revision && <div className="space-y-3 border-t border-border pt-4">
            <h3 className="text-sm font-semibold">Invite a verified trial account</h3>
            {canInvite ? <>
                <p className="text-sm text-muted">The buyer pays $200 once and pays separately for usage. One checkout per invitation. Tell the buyer to open Billing and select “Choose a plan”. No email is sent.</p>
                <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
                    event.preventDefault();
                    const form = event.currentTarget;
                    const data = new FormData(form);
                    save({ action: 'invite', revision, email: String(data.get('email')), days: Number(data.get('days')) }, 'Invitation created.', form);
                }}>
                    <label className="grid min-w-0 flex-1 gap-1 text-sm">Account email
                        <input type="email" name="email" required autoComplete="off" maxLength={254} disabled={pending} className={inputClass + ' min-w-0'} />
                    </label>
                    <label className="grid gap-1 text-sm">Valid for (days)
                        <input name="days" type="number" min={1} max={30} defaultValue={7} required disabled={pending} className={inputClass} />
                    </label>
                    <Button type="submit" variant="primary" isDisabled={pending}>Invite buyer</Button>
                </form>
            </> : <p className="text-sm text-muted">Publish a verified $200 Founder offer before inviting buyers.</p>}
            {invitations.length > 0 && <ul className="divide-y divide-border">
                {invitations.map(invite => <li key={invite.id} className="flex flex-wrap items-center justify-between gap-3 py-2 text-sm">
                    <div className="min-w-0">
                        <p className="break-all">{invite.email ?? 'Account unavailable'}</p>
                        <p className="text-muted">{invite.current ? 'Expires' : 'Inactive · expiry'} {new Date(invite.expiresAt).toUTCString()}</p>
                    </div>
                    <Button type="button" size="sm" variant="secondary" isDisabled={pending} onPress={() => save({
                        action: 'revoke', revision, account: invite.account, id: invite.id,
                    }, 'Invitation removed.')}>{invite.current ? 'Revoke' : 'Remove'}</Button>
                </li>)}
            </ul>}
        </div>}
        {canInvite && <details className="border-t border-border pt-4 text-sm">
            <summary className="cursor-pointer font-semibold">Waive Founder access fee</summary>
            <form className="mt-3 max-w-xl space-y-3" onSubmit={event => {
                event.preventDefault();
                const form = event.currentTarget;
                const data = new FormData(form);
                if (data.get('confirmed') !== 'on') return;
                save({ action: 'waive', email: String(data.get('email')), reason: String(data.get('reason')), confirmed: true },
                    'Founder access granted. The recipient can set up paid usage in Billing.', form);
            }}>
                <p className="text-muted">This permanent grant ends the recipient’s trial and waives the $200 access fee. The recipient must choose a spending limit and confirm a payment method before using storage or transcription. No email is sent.</p>
                <label className="grid gap-1">Verified trial account email
                    <input type="email" name="email" required autoComplete="off" maxLength={254} disabled={pending} className={inputClass} />
                </label>
                <label className="grid gap-1">Reason for waiver (admin records)
                    <input type="text" name="reason" required maxLength={500} disabled={pending} className={inputClass} />
                </label>
                <label className="flex items-start gap-2">
                    <input type="checkbox" name="confirmed" required disabled={pending} className="mt-1" />
                    I verified the recipient and approve lifetime access without the $200 fee.
                </label>
                <Button type="submit" variant="primary" isDisabled={pending}>Waive Founder access fee</Button>
            </form>
        </details>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {message && <p role="status" className="text-sm text-success">{message}</p>}
    </Card>;
}
