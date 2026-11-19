import type { ReserveCostInput } from './ledger';

export { BillingSyncPendingError, OperatingFundingUnavailableError, PrepaidFundingRequiredError } from '@/lib/billing/local-usage-errors';

/** Pure admission signal; remote cancellation must happen outside the ledger CAS. */
export class PendingPlanCreditBlocksUsageError extends Error {
    constructor(public operationId: string, public requiredRetainedMicros: number, public request: ReserveCostInput) {
        super('The unpaid upgrade is reserving funds needed by your current paid plan.');
    }
}
