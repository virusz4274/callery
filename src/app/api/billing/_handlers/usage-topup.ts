import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { getPrepaidState } from '@/lib/billing-runtime/account-ledger';
import { env } from '@/lib/env';
import { publicAutomaticTopUp } from './public-projection';
import { resolveLocalPaymentConnection } from '@/lib/billing-runtime/local-payment-connection';
import { startLocalWalletCheckout } from '@/lib/billing-runtime/local-wallet-checkout';
import { checkoutProviderForAccount, requireLegacyStripeAccount, usesLocalBilling } from '@/lib/billing-runtime/provider-selection';
import { getMongoDb } from '@/lib/mongodb';
import { automaticTopupDefaults, automaticTopupStatus } from '@/lib/billing/automatic-topup';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { updateLocalAutomaticTopup } from '@/lib/billing-runtime/automatic-topups';
const Body = z.object({ amountMinor: z.number().int().min(500).max(100000), currency: z.literal('usd').default('usd') }).strict();
const Settings = z.object({ enabled: z.boolean(), coverRequestedUsage: z.boolean().optional(), coverStorageUploads: z.boolean().optional(), thresholdMinor: z.number().int().nonnegative().optional(),
    amountMinor: z.number().int().min(500).max(100000).optional(), dailyCapMinor: z.number().int().min(500).max(1000000).optional(),
    monthlyCapMinor: z.number().int().min(500).max(1000000).optional() }).strict();
async function purchaseCredit(req: NextRequest, legacy: boolean) {
    try {
        const user = await requireBillingUser(req), body = Body.safeParse(await req.json().catch(() => null));
        if (!body.success) return NextResponse.json({ error: 'Choose a usage-credit amount between USD 5 and USD 1,000.' }, { status: 400 });
        const origin = new URL(env.NEXT_PUBLIC_APP_URL).origin;
        const urls = { success: `${origin}/settings?tab=billing&topup=success`, cancel: `${origin}/settings?tab=billing&topup=canceled` };
        if (legacy) requireLegacyStripeAccount(user);
        if (usesLocalBilling(user)) {
            const purchase = await startLocalWalletCheckout(await getMongoDb(), user.authSubject, body.data.amountMinor, urls, resolveLocalPaymentConnection);
            return NextResponse.json(purchase, { status: purchase.url ? 200 : 202 });
        }
        if (checkoutProviderForAccount(user) !== 'stripe') throw new PaymentProviderError('unsupported', 'Usage credit requires an existing paid account.');
        const { createUsageTopup } = await import('@/lib/stripe/prepaid-topup');
        try { return NextResponse.json(await createUsageTopup(user.authSubject, body.data.amountMinor, urls)); }
        catch (error) { return (await import('@/lib/stripe/http')).billingErrorResponse(error); }
    } catch (error) { return billingErrorResponse(error); }
}
export const POST = (req: NextRequest) => purchaseCredit(req, false);
export const legacyPOST = (req: NextRequest) => purchaseCredit(req, true);

async function setAutomaticTopup(req: NextRequest, legacy: boolean) {
    try {
        const user = await requireBillingUser(req), body = Settings.safeParse(await req.json().catch(() => null));
        if (legacy) requireLegacyStripeAccount(user);
        if (!body.success) return NextResponse.json({ error: 'Choose valid automatic top-up limits.' }, { status: 400 });
        if (usesLocalBilling(user)) {
            const db = await getMongoDb();
            const preferences = { ...automaticTopupDefaults, ...body.data };
            if (!preferences.enabled) return NextResponse.json(await updateLocalAutomaticTopup(db, user, preferences));
            const customer = user.localBilling?.customer;
            if (!customer) throw new PaymentProviderError('unsupported', 'Automatic top-ups require an existing paid account.');
            const { adapter, automaticTopupOffer: offer } = await resolveLocalPaymentConnection(db, customer);
            if (!offer) throw new PaymentProviderError('unsupported', 'Automatic usage top-ups are unavailable.');
            const url = new URL('/settings?tab=billing', env.NEXT_PUBLIC_APP_URL);
            return NextResponse.json(await updateLocalAutomaticTopup(db, user, preferences, {
                adapter, offer, returnUrl: url.href, cancelUrl: url.href,
            }));
        }
        if (checkoutProviderForAccount(user) !== 'stripe') throw new PaymentProviderError('unsupported', 'Automatic top-ups require an existing paid account.');
        const { enabled, thresholdMinor = 500, amountMinor = 1000, dailyCapMinor = 2000, monthlyCapMinor = 10000 } = body.data;
        const { updateAutomaticTopup } = await import('@/lib/stripe/prepaid-topup');
        try { await updateAutomaticTopup(user.authSubject, { enabled, thresholdMinor, amountMinor, dailyCapMinor, monthlyCapMinor }); }
        catch (error) { return (await import('@/lib/stripe/http')).billingErrorResponse(error); }
        return NextResponse.json({ updated: true });
    } catch (error) { return billingErrorResponse(error); }
}

export const PATCH = (req: NextRequest) => setAutomaticTopup(req, false);
export const legacyPATCH = (req: NextRequest) => setAutomaticTopup(req, true);

async function getPrepaidBalance(req: NextRequest, legacy: boolean) {
    try {
        const user = await requireBillingUser(req, false);
        if (legacy) requireLegacyStripeAccount(user);
        return NextResponse.json({
            ...getPrepaidState(user),
            autoTopup: legacy ? user.automaticTopup
                : usesLocalBilling(user) ? automaticTopupStatus(user.localAutomaticTopup) : publicAutomaticTopUp(user.automaticTopup),
        }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}

export const GET = (req: NextRequest) => getPrepaidBalance(req, false);
export const legacyGET = (req: NextRequest) => getPrepaidBalance(req, true);
