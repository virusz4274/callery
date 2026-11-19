import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { requireLegacyStripeAccount } from '@/lib/billing-runtime/provider-selection';
import { getMongoDb } from '@/lib/mongodb';
import { dodoPlanChangeAdapter } from './dodo-plan-change';
import { previewLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';

const Body = z.object({ planKey: z.string().trim().min(1).max(100), catalogVersion: z.string().trim().min(1).max(200).optional(), timing: z.literal('immediate').optional() }).strict();
async function preview(req: NextRequest, legacy: boolean) {
    try {
        const user = await requireBillingUser(req);
        if (legacy) requireLegacyStripeAccount(user);
        const body = Body.safeParse(await req.json().catch(() => null));
        if (!body.success) return NextResponse.json({ error: 'Choose a valid target plan.' }, { status: 400 });
        if (user.localBilling) {
            if (!body.data.catalogVersion) return NextResponse.json({ error: 'Reload plans and choose the current offer.' }, { status: 400 });
            const db = await getMongoDb();
            const adapter = await dodoPlanChangeAdapter(db, user.localBilling.customer);
            const quote = await previewLocalPlanChange(db, adapter, user.authSubject, body.data.planKey, body.data.catalogVersion, body.data.timing);
            return NextResponse.json(quote, { headers: { 'Cache-Control': 'private, no-store' } });
        }
        requireLegacyStripeAccount(user);
        if (body.data.timing) return NextResponse.json({ error: 'Explicit immediate previews are unavailable for this account.' }, { status: 409 });
        const { previewStripePlanChange } = await import('./stripe-plan-change');
        return await previewStripePlanChange(user.authSubject, body.data.planKey, legacy);
    } catch (error) { return billingErrorResponse(error); }
}

export const POST = (req: NextRequest) => preview(req, false);
export const legacyPOST = (req: NextRequest) => preview(req, true);
