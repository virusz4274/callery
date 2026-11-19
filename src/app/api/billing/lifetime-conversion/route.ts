import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getMongoDb } from '@/lib/mongodb';
import { env } from '@/lib/env';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { billingErrorResponse, requireBillingUser } from '@/lib/billing-runtime/http';
import { loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { readLifetimeConversion, startLifetimeConversion } from '@/lib/billing-runtime/lifetime-conversion';

const headers = { 'Cache-Control': 'private, no-store' };
const Consent = z.object({
    planKey: z.string().min(1).max(120), catalogVersion: z.string().min(1).max(240),
    priceMinor: z.int().positive(), currency: z.literal('USD'), coverageEnd: z.iso.datetime(),
    storageBytes: z.int().nonnegative(), storageMicros: z.int().nonnegative(), acceptStorageAndTerms: z.literal(true),
});

export async function GET(req: NextRequest) {
    try {
        const user = await requireBillingUser(req, false);
        if (!user.localBilling) return NextResponse.json({ error: 'Account unavailable for Lifetime conversion.' }, { status: 404, headers });
        const db = await getMongoDb();
        const runtime = await loadConfiguredDodoRuntime(db).catch(() => null);
        return NextResponse.json(await readLifetimeConversion(db, user, runtime), { headers });
    } catch (error) { return billingErrorResponse(error); }
}

export async function POST(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const consent = Consent.safeParse(await req.json().catch(() => null));
        if (!consent.success) throw new PaymentProviderError('invalid_request', 'Review the Lifetime offer and confirm the terms.');
        const db = await getMongoDb(), runtime = await loadConfiguredDodoRuntime(db);
        if (!runtime?.collectionEnabled || runtime.scope.environment !== 'test') {
            throw new PaymentProviderError('unsupported', 'New Lifetime conversions are paused.');
        }
        return NextResponse.json(await startLifetimeConversion(db, runtime, user.authSubject, consent.data, env.NEXT_PUBLIC_APP_URL), { headers });
    } catch (error) { return billingErrorResponse(error); }
}
