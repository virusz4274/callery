import { hasBlockingBillingReview } from './financial-review';
import type { BillingEntitlement } from './funding-source';

export interface StripeMetering {
    subscriptionId: string;
    storagePriceId: string;
    transcriptionPriceId: string;
    verifiedAt: Date;
}
export interface BillingReview { reason: string; createdAt: Date }

interface MeteringAccount {
    billingEntitlement?: BillingEntitlement;
    stripeSubscriptionId?: string;
    stripeSubscriptionStatus?: string;
    stripeMetering?: StripeMetering;
    billingReview?: BillingReview;
}
/** Local proof is written only after verifying the subscription's exact meter items. */
export function hasVerifiedMetering(user: MeteringAccount): boolean {
    return !hasBlockingBillingReview(user.billingReview) && ['subscription', 'lifetime'].includes(user.billingEntitlement?.source || '')
        && user.stripeSubscriptionStatus === 'active'
        && Boolean(user.stripeSubscriptionId && user.stripeMetering?.subscriptionId === user.stripeSubscriptionId
            && user.stripeMetering.storagePriceId && user.stripeMetering.transcriptionPriceId);
}
