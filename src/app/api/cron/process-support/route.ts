import { NextRequest, NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { serverEnv } from '@/lib/config';
import { processSupportMessages } from '@/lib/support-message-queue';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const maxDuration = 120;

export async function GET(request: NextRequest) {
    if (!isAuthorizedCronRequest(request.headers.get('authorization'), serverEnv.CRON_SECRET)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    try {
        return NextResponse.json(await processSupportMessages(), { headers: { 'Cache-Control': 'no-store' } });
    } catch {
        logger.error('[Support] Delivery queue could not be processed.');
        return NextResponse.json({ error: 'Support delivery could not be processed.' }, { status: 500 });
    }
}
