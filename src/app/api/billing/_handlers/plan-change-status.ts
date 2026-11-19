import { NextRequest, NextResponse } from 'next/server';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { requireLegacyStripeAccount } from '@/lib/billing-runtime/provider-selection';
import { getMongoDb } from '@/lib/mongodb';

import { isPendingLocalPlanChange, observeScheduledPlanChange, publicLocalPlanChange, quotedLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';

import { createConfiguredDodoAdapter } from '@/lib/billing-runtime/dodo-config';

type RouteParams = { params: Promise<{ id: string }> };

async function getOperation(req: NextRequest, context: RouteParams, legacy: boolean) {
    try {
        const user = await requireBillingUser(req, false);
        if (legacy) requireLegacyStripeAccount(user);
        const { id } = await context.params;
        if (user.localBilling) {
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
        }
        requireLegacyStripeAccount(user);
        const { readStripePlanChange } = await import('./stripe-plan-change');
        return await readStripePlanChange(user.authSubject, id, legacy);
    } catch (error) { return billingErrorResponse(error); }
}

export const GET = (req: NextRequest, context: RouteParams) => getOperation(req, context, false);
export const legacyGET = (req: NextRequest, context: RouteParams) => getOperation(req, context, true);
