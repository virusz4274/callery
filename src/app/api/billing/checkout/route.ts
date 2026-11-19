import type { NextRequest } from 'next/server';
import { handleBillingCheckout } from '@/lib/billing-runtime/checkout-routing';

export async function POST(request: NextRequest) {
    return handleBillingCheckout(request);
}
