import { NextRequest, NextResponse } from 'next/server';
import { getPublicAppOrigin } from '@/lib/public-url';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { resolveLocalPaymentConnection } from '@/lib/billing-runtime/local-payment-connection';
import { assertProviderReference, PaymentProviderError } from '@/lib/billing/providers/contract';
import { getMongoDb } from '@/lib/mongodb';
import { withBillingLease } from '@/lib/billing-runtime/account-lock';
import { publicRenewalRecovery } from '@/lib/billing-runtime/renewal-recovery';
import { checkoutProviderForAccount, requireLegacyStripeAccount } from '@/lib/billing-runtime/provider-selection';

async function openPortal(req: NextRequest, legacy: boolean) {
    try {
        const user = await requireBillingUser(req);
        if (legacy) requireLegacyStripeAccount(user);
        if (user.billingReview?.reason === 'customer_deleted_with_financial_history') {
            return NextResponse.json({ error: 'Contact support to reconcile the removed billing customer before reconnecting payment.' }, { status: 409 });
        }
        const body = await req.json().catch(() => ({}));
        let returnUrl = new URL('/settings?tab=billing', getPublicAppOrigin(req)).toString();
        if (body?.returnUrl && typeof body.returnUrl === 'string') {
            try { const url = new URL(body.returnUrl, getPublicAppOrigin(req)); if (url.origin === new URL(returnUrl).origin) returnUrl = url.toString(); }
            catch { /* Retain the configured safe return URL. */ }
        }
        const headers = { 'Cache-Control': 'private, no-store' };
        if (user.localBilling) {
            const db = await getMongoDb();
            return await withBillingLease(db, user.authSubject, async latest => {
                const customer = latest.localBilling?.customer;
                if (!customer || latest.disabled || latest.softDelete?.isDeleted || latest.teamInvitationPending) {
                    throw new PaymentProviderError('unsupported', 'The billing portal is unavailable for this account.');
                }
                if (publicRenewalRecovery(latest, false)?.state === 'pending') {
                    throw new PaymentProviderError('unsupported', 'Check the pending renewal payment before changing your payment method.');
                }
                const { adapter } = await resolveLocalPaymentConnection(db, customer);
                if (!adapter.customerPortal) throw new PaymentProviderError('unsupported', 'The billing portal is unavailable for this account.');
                assertProviderReference(adapter.scope, 'customer', customer);
                const url = await adapter.customerPortal.create(customer, returnUrl);
                return NextResponse.json({ url }, { headers });
            });
        }
        if (checkoutProviderForAccount(user) !== 'stripe') throw new PaymentProviderError('unsupported', 'The billing portal requires an existing paid account.');
        requireLegacyStripeAccount(user);
        const { openStripeAccountPortal } = await import('@/lib/billing-runtime/stripe-portal');
        try {
            const url = await openStripeAccountPortal(await getMongoDb(), user.authSubject, returnUrl, getPublicAppOrigin(req));
            return NextResponse.json({ url }, { headers });
        } catch (error) { return (await import('@/lib/stripe/http')).billingErrorResponse(error); }
    } catch (error) { return billingErrorResponse(error); }
}

export const POST = (req: NextRequest) => openPortal(req, false);
export const legacyPOST = (req: NextRequest) => openPortal(req, true);
