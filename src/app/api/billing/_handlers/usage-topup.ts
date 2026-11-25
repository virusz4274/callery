import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { getPrepaidState } from '@/lib/billing-runtime/account-ledger';
import { env } from '@/lib/env';
import { resolveLocalPaymentConnection } from '@/lib/billing-runtime/local-payment-connection';
import { startLocalWalletCheckout } from '@/lib/billing-runtime/local-wallet-checkout';
import { getMongoDb } from '@/lib/mongodb';
import { automaticTopupDefaults, automaticTopupStatus } from '@/lib/billing/automatic-topup';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { updateLocalAutomaticTopup } from '@/lib/billing-runtime/automatic-topups';
const Body = z.object({ amountMinor: z.number().int().min(500).max(100000), currency: z.literal('usd').default('usd') }).strict();
const Settings = z.object({ enabled: z.boolean(), coverRequestedUsage: z.boolean().optional(), coverStorageUploads: z.boolean().optional(), thresholdMinor: z.number().int().nonnegative().optional(),
    amountMinor: z.number().int().min(500).max(100000).optional(), dailyCapMinor: z.number().int().min(500).max(1000000).optional(),
    monthlyCapMinor: z.number().int().min(500).max(1000000).optional() }).strict();
export async function POST(req: NextRequest) {
    try {
        const user = await requireBillingUser(req), body = Body.safeParse(await req.json().catch(() => null));
        if (!body.success) return NextResponse.json({ error: 'Choose a usage-credit amount between USD 5 and USD 1,000.' }, { status: 400 });
        const origin = new URL(env.NEXT_PUBLIC_APP_URL).origin;
        const urls = { success: `${origin}/settings?tab=billing&topup=success`, cancel: `${origin}/settings?tab=billing&topup=canceled` };
        if (!user.localBilling) throw new PaymentProviderError('unsupported', 'Usage credit requires an existing paid account.');
        const purchase = await startLocalWalletCheckout(await getMongoDb(), user.authSubject, body.data.amountMinor, urls, resolveLocalPaymentConnection);
        return NextResponse.json(purchase, { status: purchase.url ? 200 : 202 });
    } catch (error) { return billingErrorResponse(error); }
}

export async function PATCH(req: NextRequest) {
    try {
        const user = await requireBillingUser(req), body = Settings.safeParse(await req.json().catch(() => null));
        if (!body.success) return NextResponse.json({ error: 'Choose valid automatic top-up limits.' }, { status: 400 });
        const customer = user.localBilling?.customer;
        if (!customer) throw new PaymentProviderError('unsupported', 'Automatic top-ups require an existing paid account.');
        const db = await getMongoDb();
        const preferences = { ...automaticTopupDefaults, ...body.data };
        if (!preferences.enabled) return NextResponse.json(await updateLocalAutomaticTopup(db, user, preferences));
        const { adapter, automaticTopupOffer: offer } = await resolveLocalPaymentConnection(db, customer);
        if (!offer) throw new PaymentProviderError('unsupported', 'Automatic usage top-ups are unavailable.');
        const url = new URL('/settings?tab=billing', env.NEXT_PUBLIC_APP_URL);
        return NextResponse.json(await updateLocalAutomaticTopup(db, user, preferences, {
            adapter, offer, returnUrl: url.href, cancelUrl: url.href,
        }));
    } catch (error) { return billingErrorResponse(error); }
}


export async function GET(req: NextRequest) {
    try {
        const user = await requireBillingUser(req, false);
        return NextResponse.json({
            ...getPrepaidState(user),
            autoTopup: automaticTopupStatus(user.localAutomaticTopup),
        }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}
