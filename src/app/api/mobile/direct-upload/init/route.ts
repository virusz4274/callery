import { NextRequest, NextResponse } from 'next/server';

import { getMobileSyncUserFromRequest } from '@/lib/auth-utils';
import { initializeDirectUploadForUser } from '@/lib/direct-upload-service';
import { InitDirectUploadBodySchema } from '@/lib/schemas';
import { idempotencyKey } from '@/lib/integrations/contracts';

export async function POST(request: NextRequest) {
    const authSubject = await getMobileSyncUserFromRequest(request);
    if (!authSubject) {
        return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 });
    }

    const rawBody = await request.json().catch(() => null);
    const parsed = InitDirectUploadBodySchema.safeParse(rawBody);
    if (!parsed.success) {
        return NextResponse.json({ success: false, error: 'Invalid request body' }, { status: 400 });
    }

    let key: string | undefined;
    try { if (request.headers.has('Idempotency-Key')) key = idempotencyKey(request.headers); }
    catch { return NextResponse.json({ success: false, error: 'Invalid Idempotency-Key' }, { status: 400 }); }
    const result = await initializeDirectUploadForUser(authSubject, parsed.data, key);
    return NextResponse.json(result, { status: result.success ? 200 : 400 });
}
