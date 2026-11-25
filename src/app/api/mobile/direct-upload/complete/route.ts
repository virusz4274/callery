import { wakeRecordingJobs } from '@/lib/integrations/dispatch-wake';
import { NextRequest, NextResponse } from 'next/server';

import { getMobileSyncUserFromRequest } from '@/lib/auth-utils';
import { completeDirectUploadForUser } from '@/lib/direct-upload-service';
import { CompleteDirectUploadBodySchema } from '@/lib/schemas';

export async function POST(request: NextRequest) {
    const authSubject = await getMobileSyncUserFromRequest(request);
    if (!authSubject) {
        return NextResponse.json({ success: false, error: 'Not authenticated' }, { status: 401 });
    }

    const rawBody = await request.json().catch(() => null);
    const parsed = CompleteDirectUploadBodySchema.safeParse(rawBody);
    if (!parsed.success) {
        return NextResponse.json({ success: false, error: 'Invalid request body' }, { status: 400 });
    }

    const result = await completeDirectUploadForUser(authSubject, parsed.data);
    if (result.success) wakeRecordingJobs();

    return NextResponse.json(result, { status: result.success ? 200 : 400 });
}
