import type { User } from '@/lib/db/types';
import { localServiceCovers } from '@/lib/billing/local-account';
import { BillingSyncPendingError } from '@/lib/billing/local-usage-errors';

export function ensurePaidServiceForNewWork(user: User) {
    const paid = user.billingEntitlement?.source === 'subscription' || user.billingEntitlement?.source === 'lifetime';
    if ((paid || user.localBilling) && (!user.localBilling || !localServiceCovers(user.localBilling))) {
        throw new BillingSyncPendingError('Paid service for this usage window is being confirmed.');
    }
}
