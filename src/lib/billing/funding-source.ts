/** Identifies the entitlement funding the operation. Persisted checkpoint values are stable. */
export type FundingSource = 'customer' | 'trial' | 'grant' | 'internal' | 'selfhost';

export interface BillingEntitlement {
    source: 'trial' | 'admin' | 'subscription' | 'lifetime';
    reference?: string;
    grantedAt: Date;
}

export interface BillingEntitlementIdentity {
    billingEntitlement?: BillingEntitlement;
    planKey?: string;
    stripeSubscriptionId?: string;
    stripeSubscriptionStatus?: string;
}

/** Legacy administrator plans did not persist their source. Old subscription links require explicit entitlement. */
export function effectiveBillingEntitlementSource(user: BillingEntitlementIdentity): BillingEntitlement['source'] | undefined {
    const source = user.billingEntitlement?.source;
    if (source !== undefined) return source;
    if ((user.planKey === 'internal' || user.planKey === 'custom') && !user.stripeSubscriptionId && !user.stripeSubscriptionStatus) return 'admin';
    return undefined;
}

/** Funding follows the entitlement, never the administrator role or a selected paid plan. */
export function resolveFundingSource(user: BillingEntitlementIdentity, managed: boolean): FundingSource | undefined {
    if (!managed) return 'selfhost';
    const source = effectiveBillingEntitlementSource(user);
    if (source === 'admin') return user.planKey === 'internal' ? 'internal' : 'grant';
    if (source === 'trial' || (!source && user.planKey === 'free-trial' && !user.stripeSubscriptionId && !user.stripeSubscriptionStatus)) return 'trial';
    if (source === 'subscription' || source === 'lifetime') return 'customer';
    return undefined;
}

export function sourcePlanUsableWhileAwaitingPayment(user: { billingOperation?: { state: string; sourcePlanUsable?: boolean } }): boolean {
    return user.billingOperation?.state === 'awaiting_payment' && user.billingOperation.sourcePlanUsable === true;
}
