import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { billingErrorResponse, requireBillingUser } from '@/lib/billing-runtime/http';
import { scheduleStorageAddon } from '@/lib/billing-runtime/storage-addon';
import { getMongoDb } from '@/lib/mongodb';

const Change = z.strictObject({
    version: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    expectedRenewalAt: z.iso.datetime({ offset: true }),
    expectedChangeId: z.uuid().nullable(),
});

export async function PATCH(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const change = Change.safeParse(await req.json().catch(() => null));
        if (!change.success) return NextResponse.json({ error: 'Invalid storage pack selection.' }, { status: 400 });
        await scheduleStorageAddon(await getMongoDb(), user.authSubject, change.data);
        return NextResponse.json({ success: true }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) {
        return billingErrorResponse(error);
    }
}
