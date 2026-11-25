import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { getMongoDb } from '@/lib/mongodb';
import { createConfiguredDodoAdapter } from '@/lib/billing-runtime/dodo-config';
import { dodoPlanChangeAdapter } from './dodo-plan-change';
import { cancelLocalPlanChange, scheduleLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';

const Body = z.object({ previewId: z.string().uuid(), storageOverageConsent: z.boolean().default(false) }).strict();
export async function POST(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const body = Body.safeParse(await req.json().catch(() => null));
        if (!body.success) return NextResponse.json({ error: 'A valid billing preview is required.' }, { status: 400 });
        if (!user.localBilling) throw new PaymentProviderError('unsupported', 'An active billing account is required.');
        const db = await getMongoDb();
        const adapter = await dodoPlanChangeAdapter(db, user.localBilling.customer);
        const result = await scheduleLocalPlanChange(db, adapter, user.authSubject, body.data.previewId, body.data.storageOverageConsent);
        return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}

export async function DELETE(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const body = z.object({ previewId: z.string().uuid() }).strict().safeParse(await req.json().catch(() => null));
        if (!body.success) return NextResponse.json({ error: 'A valid billing operation is required.' }, { status: 400 });
        if (!user.localBilling) throw new PaymentProviderError('unsupported', 'An active billing account is required.');
        const db = await getMongoDb();
        const adapter = await createConfiguredDodoAdapter(db, { scope: user.localBilling.customer });
        const result = await cancelLocalPlanChange(db, adapter, user.authSubject, body.data.previewId);
        return NextResponse.json(result, { status: result.canceled ? 200 : 202, headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}
