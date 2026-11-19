import { NextRequest, NextResponse } from 'next/server';
import { billingEnabled } from '@/lib/config';
import { env } from '@/lib/env';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { getMongoDb } from '@/lib/mongodb';
import { logger } from '@/lib/logger';
import { processArchiveRecovery } from '@/lib/billing-runtime/archive-recovery';
import { processLocalBillingMaintenance } from '@/lib/billing-runtime/billing-maintenance';
import { registeredLocalPaymentProviders } from '@/lib/billing-runtime/local-payment-providers';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: NextRequest) {
    if (!isAuthorizedCronRequest(request.headers.get('authorization'), env.CRON_SECRET)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!billingEnabled()) return NextResponse.json({ sent: 0, failed: 0, billingEnabled: false });
    const db = await getMongoDb();
    const loaders = Array.from(registeredLocalPaymentProviders, ([provider, load]) => async (database: typeof db) => {
        const connection = await (await load()).loadWorker(database);
        if (connection && connection.adapter.scope.provider !== provider) throw new Error('Payment worker registration differs from the loaded connection.');
        return connection;
    });
    const { local, status } = await processLocalBillingMaintenance(db, loaders);
    if (!env.STRIPE_SECRET_KEY?.trim()) {
        const recovery = await processArchiveRecovery(db);
        return NextResponse.json({ ...local, sent: 0, failed: 0, recovery, stripeReconciliation: 'unconfigured' }, { status });
    }

    try {
        const { reconcileStripeBilling } = await import('@/lib/stripe/run-reconciliation');
        const stripe = await reconcileStripeBilling(db);
        return NextResponse.json({ ...local, ...stripe, stripeReconciliation: 'completed' }, { status });
    } catch (error) {
        logger.error('Stripe billing reconciliation failed', error);
        const recovery = await processArchiveRecovery(db);
        return NextResponse.json({ ...local, sent: 0, failed: 1, recovery, stripeReconciliation: 'failed' }, { status: 503 });
    }
}
