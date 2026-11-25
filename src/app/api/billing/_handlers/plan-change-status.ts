import { NextRequest, NextResponse } from 'next/server';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { getMongoDb } from '@/lib/mongodb';

import { isPendingLocalPlanChange, observeScheduledPlanChange, publicLocalPlanChange, quotedLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';

import { createConfiguredDodoAdapter } from '@/lib/billing-runtime/dodo-config';

type RouteParams = { params: Promise<{ id: string }> };

export async function GET(req: NextRequest, context: RouteParams) {
    try {
        const user = await requireBillingUser(req, false);
        const { id } = await context.params;
        if (!user.localBilling) throw new PaymentProviderError('unsupported', 'An active billing account is required.');
        let change = user.localBilling.planChange;
        if (change?.id === id && isPendingLocalPlanChange(change) && user.localBilling.subscription) {
            try {
                const db = await getMongoDb();
                const adapter = await createConfiguredDodoAdapter(db, { scope: user.localBilling.customer });
                const remote = await adapter.recurring?.retrieve(user.localBilling.subscription);
                if (remote) change = await observeScheduledPlanChange(db, user, remote);
            } catch { /* Retain the saved status on an unavailable provider. */ }
        }
        if (!change || change.id !== id) return NextResponse.json({ error: 'Billing change not found.' }, { status: 404 });
        const at = new Date();
        const currentQuote = change.state === 'quoted' && at < change.expiresAt;
        return NextResponse.json({ ...publicLocalPlanChange(change), canCancel: currentQuote
            || ['scheduled', 'needs_review'].includes(change.state) && at < change.effectiveAt,
            ...(currentQuote ? { preview: quotedLocalPlanChange(change) } : {}) },
        { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}
