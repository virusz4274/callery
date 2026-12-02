import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth-utils';
import { readTranscriptionBatchProgress } from '@/lib/transcription/batches';
import { batchApiError } from '@/lib/transcription/batch-api';

export async function GET(request: NextRequest) {
    try {
        const owner = await getUserFromRequest(request);
        if (!owner) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        const batches = await readTranscriptionBatchProgress(owner, request.nextUrl.searchParams.getAll('batch'));
        return NextResponse.json({ batches }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return batchApiError(error); }
}
