/** A verified shortage of spendable prepaid credit. */
export class PrepaidFundingRequiredError extends Error {
    constructor(message: string, readonly automaticFundingOperationId?: string) { super(message); }
}

export class BillingSyncPendingError extends Error {
    readonly code = 'billing_sync_pending';
    constructor(message = 'Your billing change is being synchronized. Retry shortly.') {
        super(message);
        this.name = 'BillingSyncPendingError';
    }
}

/** Operator commitments are distinct from confirmed customer credit. */
export class OperatingFundingUnavailableError extends Error {
    readonly code = 'operating_funds_unavailable';
}
