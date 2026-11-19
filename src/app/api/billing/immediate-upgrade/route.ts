import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getMongoDb } from '@/lib/mongodb';
import { billingErrorResponse, requireBillingUser } from '@/lib/billing-runtime/http';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import {
    cancelImmediateUpgrade, checkImmediateUpgrade, confirmImmediateUpgrade, previewImmediateUpgrade, readImmediateUpgrade,
} from '@/lib/billing-runtime/immediate-upgrade';
import { paidImmediateUpgradeEnabled, projectImmediateUpgrade } from '../_handlers/dodo-plan-change';

const headers = { 'Cache-Control': 'private, no-store' };
const Actions = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('preview'), planKey: z.string().trim().min(1).max(100), catalogVersion: z.string().trim().min(1).max(240) }),
    z.strictObject({ action: z.literal('confirm'), quoteId: z.uuid(), amountMinor: z.int().positive(), currency: z.literal('USD'), accepted: z.literal(true) }),
    z.strictObject({ action: z.literal('check') }),
    z.strictObject({ action: z.literal('cancel'), operationId: z.uuid() }),
]);

function unavailable() {
    return new PaymentProviderError('unsupported', 'Immediate paid upgrades are unavailable for this billing account.');
}

function privateError(error: unknown) {
    const response = billingErrorResponse(error);
    response.headers.set('Cache-Control', headers['Cache-Control']);
    return response;
}

export async function GET(req: NextRequest) {
    try {
        const user = await requireBillingUser(req, false);
        const local = user.localBilling;
        if (local?.source !== 'subscription' || local.customer.provider !== 'dodo' || local.customer.environment !== 'test') throw unavailable();
        const view = readImmediateUpgrade(user);
        // Existing payment status remains visible when starting another payment is paused.
        const enabled = await loadConfiguredDodoRuntime(await getMongoDb()).then(runtime => {
            assertConfiguredDodoScope(runtime, local.customer);
            return paidImmediateUpgradeEnabled(runtime);
        }).catch(() => false);
        return NextResponse.json(projectImmediateUpgrade(view, enabled), { headers });
    } catch (error) { return privateError(error); }
}

export async function POST(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const local = user.localBilling;
        if (local?.source !== 'subscription' || local.customer.provider !== 'dodo' || local.customer.environment !== 'test') throw unavailable();
        const parsed = Actions.safeParse(await req.json().catch(() => null));
        if (!parsed.success) throw new PaymentProviderError('invalid_request', 'Choose a current quote or billing action.');
        const action = parsed.data;
        const db = await getMongoDb();
        const runtime = await loadConfiguredDodoRuntime(db);
        assertConfiguredDodoScope(runtime, local.customer);
        const enabled = paidImmediateUpgradeEnabled(runtime);
        if ((action.action === 'preview' || action.action === 'confirm') && !enabled) throw unavailable();
        const { adapter } = runtime, subject = user.authSubject;
        let result;
        switch (action.action) {
            case 'preview': result = await previewImmediateUpgrade(db, adapter, subject, action.planKey, action.catalogVersion); break;
            case 'confirm': result = await confirmImmediateUpgrade(db, adapter, subject, {
                quoteId: action.quoteId, amountMinor: action.amountMinor, currency: action.currency, accepted: action.accepted,
            }); break;
            case 'check': result = await checkImmediateUpgrade(db, adapter, subject); break;
            case 'cancel': result = await cancelImmediateUpgrade(db, adapter, subject, action.operationId); break;
        }
        return NextResponse.json(projectImmediateUpgrade(result, enabled), { headers });
    } catch (error) { return privateError(error); }
}
