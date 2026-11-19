import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getMongoDb } from '@/lib/mongodb';
import { billingErrorResponse, requireBillingUser } from '@/lib/billing-runtime/http';
import { assertConfiguredDodoScope, createDodoSettlementAdapter, loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import {
    confirmRenewalRecovery, dodoRenewalRetryEnabled, previewRenewalRecovery, publicRenewalRecovery, reconcileRenewalRecovery,
} from '@/lib/billing-runtime/renewal-recovery';
import { PaymentProviderError } from '@/lib/billing/providers/contract';

const headers = { 'Cache-Control': 'private, no-store' };
const Action = z.discriminatedUnion('action', [
    z.object({ action: z.literal('preview') }).strict(),
    z.object({ action: z.literal('confirm'), operationId: z.uuid(), confirmed: z.literal(true) }).strict(),
]);

function errorResponse(error: unknown) {
    const response = billingErrorResponse(error);
    response.headers.set('Cache-Control', headers['Cache-Control']);
    return response;
}

export async function GET(req: NextRequest) {
    try {
        const user = await requireBillingUser(req, false);
        const account = user.localBilling;
        if (!account?.subscription) return NextResponse.json({ state: 'unavailable' }, { headers });
        const db = await getMongoDb();
        const current = await reconcileRenewalRecovery(db, createDodoSettlementAdapter(process.env, account.subscription), user)
            .catch(() => publicRenewalRecovery(user, false));
        return NextResponse.json(current ?? { state: 'unavailable' }, { headers });
    } catch (error) {
        return errorResponse(error);
    }
}

export async function POST(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const action = Action.safeParse(await req.json().catch(() => undefined));
        if (!action.success) throw new PaymentProviderError('invalid_request', 'Review and confirm the exact overdue renewal.');
        const subscription = user.localBilling?.subscription;
        if (!subscription || !dodoRenewalRetryEnabled(subscription.environment)) {
            throw new PaymentProviderError('unsupported', 'Manual renewal retry is unavailable for this subscription.');
        }
        const db = await getMongoDb();
        const runtime = await loadConfiguredDodoRuntime(db);
        assertConfiguredDodoScope(runtime, subscription);
        if (!runtime.collectionEnabled) throw new PaymentProviderError('unsupported', 'New billing collection is paused.');
        const state = action.data.action === 'preview'
            ? await previewRenewalRecovery(db, runtime.adapter, user.authSubject)
            : await confirmRenewalRecovery(db, runtime.adapter, user.authSubject, action.data.operationId);
        return NextResponse.json(state, { headers });
    } catch (error) {
        return errorResponse(error);
    }
}
