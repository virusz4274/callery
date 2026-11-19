import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { requireLegacyStripeAccount } from '@/lib/billing-runtime/provider-selection';
import { getMongoDb } from '@/lib/mongodb';
import { createConfiguredDodoAdapter } from '@/lib/billing-runtime/dodo-config';
import { dodoPlanChangeAdapter } from './dodo-plan-change';
import { cancelLocalPlanChange, scheduleLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';

const Body = z.object({ previewId: z.string().uuid(), storageOverageConsent: z.boolean().default(false) }).strict();
async function confirm(req: NextRequest, legacy: boolean) {
    try {
        const user = await requireBillingUser(req);
        if (legacy) requireLegacyStripeAccount(user);
        const body = Body.safeParse(await req.json().catch(() => null));
        if (!body.success) return NextResponse.json({ error: 'A valid billing preview is required.' }, { status: 400 });
        if (user.localBilling) {
            const db = await getMongoDb();
            const adapter = await dodoPlanChangeAdapter(db, user.localBilling.customer);
            const result = await scheduleLocalPlanChange(db, adapter, user.authSubject, body.data.previewId, body.data.storageOverageConsent);
            return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
        }
        requireLegacyStripeAccount(user);
        const { confirmStripePlanChange } = await import('./stripe-plan-change');
        return await confirmStripePlanChange(user.authSubject, body.data.previewId, body.data.storageOverageConsent, legacy);
    } catch (error) { return billingErrorResponse(error); }
}

export const POST = (req: NextRequest) => confirm(req, false);
export const legacyPOST = (req: NextRequest) => confirm(req, true);
async function cancel(req: NextRequest, legacy: boolean) {
    try {
        const user = await requireBillingUser(req);
        if (legacy) requireLegacyStripeAccount(user);
        const body = z.object({ previewId: z.string().uuid() }).strict().safeParse(await req.json().catch(() => null));
        if (!body.success) return NextResponse.json({ error: 'A valid billing operation is required.' }, { status: 400 });
        if (user.localBilling) {
            const db = await getMongoDb();
            const adapter = await createConfiguredDodoAdapter(db, { scope: user.localBilling.customer });
            const result = await cancelLocalPlanChange(db, adapter, user.authSubject, body.data.previewId);
            return NextResponse.json(result, { status: result.canceled ? 200 : 202, headers: { 'Cache-Control': 'private, no-store' } });
        }
        requireLegacyStripeAccount(user);
        const { cancelStripePlanChange } = await import('./stripe-plan-change');
        return await cancelStripePlanChange(user.authSubject, body.data.previewId);
    } catch (error) { return billingErrorResponse(error); }
}

export const DELETE = (req: NextRequest) => cancel(req, false);
export const legacyDELETE = (req: NextRequest) => cancel(req, true);
