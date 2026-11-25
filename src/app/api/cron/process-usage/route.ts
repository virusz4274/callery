import { NextRequest, NextResponse } from 'next/server';
import { billingEnabled, serverEnv } from '@/lib/config';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { getMongoDb } from '@/lib/mongodb';
import { processArchiveRecovery } from '@/lib/billing-runtime/archive-recovery';
import { processLocalBillingMaintenance } from '@/lib/billing-runtime/billing-maintenance';
import { dodoPaymentProvider } from '@/lib/billing-runtime/dodo-payment-provider';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: NextRequest) {
    if (!isAuthorizedCronRequest(request.headers.get('authorization'), serverEnv.CRON_SECRET)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!billingEnabled()) return NextResponse.json({ billingEnabled: false });
    const db = await getMongoDb();
    const { local, status } = await processLocalBillingMaintenance(db, [dodoPaymentProvider.loadWorker]);
    const recovery = await processArchiveRecovery(db);
    return NextResponse.json({ ...local, recovery }, { status });
}
