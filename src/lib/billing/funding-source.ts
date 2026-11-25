/** Identifies the entitlement funding the operation. Persisted checkpoint values are stable. */
export type FundingSource = 'customer' | 'trial' | 'grant' | 'internal' | 'selfhost';

export interface BillingEntitlement {
    source: 'trial' | 'admin' | 'subscription' | 'lifetime';
    reference?: string;
    grantedAt: Date;
}

interface BillingEntitlementIdentity {
    billingEntitlement?: BillingEntitlement;
    planKey?: string;
}

/** Funding follows the entitlement, whether or not the account has a payment contract. */
export function resolveFundingSource(user: BillingEntitlementIdentity, managed: boolean): FundingSource | undefined {
    if (!managed) return 'selfhost';
    const source = user.billingEntitlement?.source;
    if (source === 'admin') return user.planKey === 'internal' ? 'internal' : 'grant';
    if (source === 'trial') return 'trial';
    if (source === 'subscription' || source === 'lifetime') return 'customer';
    return undefined;
}
