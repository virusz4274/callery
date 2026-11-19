import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { localServiceCovers } from '@/lib/billing/local-account';
import { BillingSyncPendingError } from '@/lib/billing/local-usage-errors';

export async function ensurePaidServiceForNewWork(user: User, db?: Db) {
    if (user.localBilling) {
        if (!localServiceCovers(user.localBilling)) throw new BillingSyncPendingError('Paid service for this usage window is being confirmed.');
    } else if (user.billingEntitlement?.source === 'subscription') {
        const { ensurePaidBaseForNewWork } = await import('@/lib/stripe/ledger');
        await ensurePaidBaseForNewWork(user, db);
    }
}
