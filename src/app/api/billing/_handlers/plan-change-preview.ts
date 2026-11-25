import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { getMongoDb } from '@/lib/mongodb';
import { dodoPlanChangeAdapter } from './dodo-plan-change';
import { previewLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';

const Body = z.object({ planKey: z.string().trim().min(1).max(100), catalogVersion: z.string().trim().min(1).max(200).optional(), timing: z.literal('immediate').optional() }).strict();
export async function POST(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const body = Body.safeParse(await req.json().catch(() => null));
        if (!body.success) return NextResponse.json({ error: 'Choose a valid target plan.' }, { status: 400 });
        if (!user.localBilling) throw new PaymentProviderError('unsupported', 'An active billing account is required.');
        if (!body.data.catalogVersion) return NextResponse.json({ error: 'Reload plans and choose the current offer.' }, { status: 400 });
        const db = await getMongoDb();
        const adapter = await dodoPlanChangeAdapter(db, user.localBilling.customer);
        const quote = await previewLocalPlanChange(db, adapter, user.authSubject, body.data.planKey, body.data.catalogVersion, body.data.timing);
        return NextResponse.json(quote, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}
