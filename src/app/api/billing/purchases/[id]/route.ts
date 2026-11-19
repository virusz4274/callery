import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getMongoDb } from '@/lib/mongodb';
import { getProviderPurchaseForOwner } from '@/lib/billing/purchases';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { readReplacementSubscription } from '@/lib/billing-runtime/replacement-subscription';

export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
    try {
        const user = await requireBillingUser(req, false);
        const id = z.uuid().safeParse((await context.params).id);
        const db = await getMongoDb();
        const purchase = id.success ? await getProviderPurchaseForOwner(user.authSubject, id.data, db) : null;
        if (!purchase) return NextResponse.json({ error: 'Billing purchase not found.' }, { status: 404 });
        const replacement = purchase.replacement && purchase.status.status !== 'paid'
            ? await readReplacementSubscription(db, user, await loadConfiguredDodoRuntime(db).catch(() => null)) : undefined;
        return NextResponse.json(replacement?.purchase?.operationId === purchase.status.operationId ? replacement.purchase : purchase.status,
            { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}
