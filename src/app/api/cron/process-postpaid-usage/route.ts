import { billingEnabled, serverEnv } from '@/lib/config';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { runPostpaidUsageWorker } from '@/lib/billing-runtime/postpaid-usage-worker';
import { getMongoDb } from '@/lib/mongodb';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(request: Request) {
    if (!isAuthorizedCronRequest(request.headers.get('authorization'), serverEnv.CRON_SECRET)) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!billingEnabled()) return Response.json({ billingEnabled: false });
    const result = await runPostpaidUsageWorker(await getMongoDb(), true);
    return Response.json(result, { status: result.failed ? 503 : 200, headers: { 'Cache-Control': 'no-store' } });
}
