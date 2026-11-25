import { NextRequest, NextResponse } from 'next/server';
import { processActivityDigest } from '@/lib/email/digest-worker';
import { logger } from '@/lib/logger';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { workerBindings } from '@/lib/worker-bindings';
import { wakeMaintenance } from '@/lib/integrations/dispatch-wake';

export const maxDuration = 300;

/**
 * GET /api/cron/digest
 *
 * Sends weekly/monthly activity digests to users who opted in
 * (Settings → Notifications). Runs daily via vercel.json; each preference
 * resolves to at most one send day. Same CRON_SECRET guard as other jobs.
 */
export async function GET(request: NextRequest) {
    const secret = process.env.CRON_SECRET;
    if (!secret) {
        return NextResponse.json(
            { error: 'CRON_SECRET is not configured.' },
            { status: 500 }
        );
    }

    const auth = request.headers.get('authorization');
    if (!isAuthorizedCronRequest(auth, secret)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (workerBindings()?.MAINTENANCE_QUEUE) {
        wakeMaintenance('digest');
        return NextResponse.json({ success: true, queued: true }, { status: 202 });
    }

    try {
        const now = new Date();
        let sent = 0;
        let skipped = 0;
        let more: boolean;
        do {
            const result = await processActivityDigest(now);
            sent += result.sent;
            skipped += result.skipped;
            more = result.more;
        } while (more && Date.now() - now.valueOf() < 240_000);

        logger.info(`[cron/digest] sent=${sent} skipped=${skipped}`);
        return NextResponse.json({ success: true, sent, skipped, ...(more ? { more } : {}) });
    } catch (error) {
        logger.error('[cron/digest] failed:', error);
        return NextResponse.json(
            { error: 'Digest job failed' },
            { status: 500 }
        );
    }
}
