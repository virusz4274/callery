import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { billingErrorResponse, requireBillingUser } from '@/lib/billing-runtime/http';
import { storageRecoveryPreview, saveStorageRecoverySelection } from '@/lib/billing-runtime/storage-recovery-preview';
import { getMongoDb } from '@/lib/mongodb';

const selection = z.strictObject({ version: z.string().regex(/^[0-9a-f]{64}$/),
    pinned: z.array(z.string().regex(/^[0-9a-f]{24}$/)).max(1000) });
const headers = { 'Cache-Control': 'private, no-store' };

function response(data: Awaited<ReturnType<typeof storageRecoveryPreview>>) {
    return data ? NextResponse.json(data, { headers })
        : NextResponse.json({ error: 'The archive or its coverage changed. Refresh billing before selecting recordings.' }, { status: 409, headers });
}

export async function GET(req: NextRequest) {
    try {
        const user = await requireBillingUser(req, false);
        return response(await storageRecoveryPreview(await getMongoDb(), user));
    } catch (error) { return billingErrorResponse(error); }
}

export async function PATCH(req: NextRequest) {
    try {
        const user = await requireBillingUser(req);
        const input = selection.safeParse(await req.json().catch(() => null));
        if (!input.success) return NextResponse.json({ error: 'Check the selected recordings.' }, { status: 400, headers });
        return response(await saveStorageRecoverySelection(await getMongoDb(), user.authSubject, input.data));
    } catch (error) { return billingErrorResponse(error); }
}
