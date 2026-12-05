import { NextRequest, NextResponse } from 'next/server';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { serverEnv } from '@/lib/config';
import { processIngestion } from '@/lib/integrations/worker';
import { recordMaintenanceResult } from '@/lib/maintenance-status';
export const runtime = 'nodejs';
export const maxDuration = 300;
export async function GET(request: NextRequest) {
    if (!isAuthorizedCronRequest(request.headers.get('authorization'), serverEnv.CRON_SECRET)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    try {
        const result = await processIngestion();
        await recordMaintenanceResult('ingestion', result.failed === 0);
        return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
        await recordMaintenanceResult('ingestion', false);
        throw error;
    }
}
