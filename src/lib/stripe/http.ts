import { NextResponse } from 'next/server';
import { billingErrorResponse as providerErrorResponse } from '@/lib/billing-runtime/http';
import { BillingConfigurationError } from './metering';
import { BillingChangeError } from './plan-change';

export { requireBillingUser } from '@/lib/billing-runtime/http';
export { requireLegacyStripeAccount } from '@/lib/billing-runtime/provider-selection';

export function billingErrorResponse(error: unknown) {
    if (error instanceof BillingChangeError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof BillingConfigurationError) return NextResponse.json({ error: error.message }, { status: 400 });
    return providerErrorResponse(error);
}
