import { NextRequest, NextResponse } from 'next/server';
import { billingErrorResponse, requireBillingUser } from '@/lib/billing-runtime/http';
import { InvalidUsageStatementCursor, readUsageStatement } from '@/lib/billing-runtime/usage-statement';
import { getMongoDb } from '@/lib/mongodb';

export async function GET(req: NextRequest) {
    const headers = { 'Cache-Control': 'private, no-store' };
    try {
        const user = await requireBillingUser(req, false);
        if (!user.localBilling) {
            return NextResponse.json({ error: 'This account does not have a prepaid usage statement.' }, { status: 404, headers });
        }
        const cursor = req.nextUrl.searchParams.get('cursor') ?? undefined;
        const limit = Number(req.nextUrl.searchParams.get('limit') ?? 12);
        const page = await readUsageStatement(await getMongoDb(), user, cursor, limit);
        return NextResponse.json(page, { headers });
    } catch (error) {
        if (error instanceof InvalidUsageStatementCursor) return NextResponse.json({ error: error.message }, { status: 400, headers });
        const response = billingErrorResponse(error);
        if (response.status >= 500) return NextResponse.json({ error: 'The usage statement is temporarily unavailable.' }, { status: 503, headers });
        response.headers.set('Cache-Control', headers['Cache-Control']);
        return response;
    }
}
