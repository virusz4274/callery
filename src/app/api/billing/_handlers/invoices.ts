import { NextRequest, NextResponse } from 'next/server';
import { billingErrorResponse, requireBillingUser } from '@/lib/billing-runtime/http';
import { listCustomerPaymentHistory } from '@/lib/billing-runtime/customer-history';
import { resolveSettlementAdapter } from '@/lib/billing-runtime/provider-resolver';

export async function GET(req: NextRequest) {
    const headers = { 'Cache-Control': 'private, no-store' };
    try {
        const user = await requireBillingUser(req, false);
        const customer = user.localBilling?.customer;
        if (!customer) return NextResponse.json({ invoices: [] }, { headers });
        const page = Number(req.nextUrl.searchParams.get('page') ?? '0');
        if (!Number.isSafeInteger(page) || page < 0 || page > 1_000) {
            return NextResponse.json({ error: 'Choose a valid billing history page.' }, { status: 400, headers });
        }
        const requestedLimit = Number(req.nextUrl.searchParams.get('limit') || '12');
        const limit = Number.isSafeInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 12) : 12;
        const history = await listCustomerPaymentHistory(await resolveSettlementAdapter(customer), customer, limit, page);
        return NextResponse.json(history, { headers });
    } catch (error) {
        const response = billingErrorResponse(error);
        response.headers.set('Cache-Control', headers['Cache-Control']);
        return response;
    }
}
