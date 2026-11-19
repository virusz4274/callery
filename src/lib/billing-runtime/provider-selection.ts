import 'server-only';
import type { User } from '@/lib/db/types';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { isFreeTrialPlanKey } from '@/lib/plans';
import { registeredLocalPaymentProviders } from './local-payment-providers';

type Settings = Readonly<Record<string, string | undefined>>;

export function defaultCheckoutProvider(settings: Settings = process.env): string {
    const provider = settings.BILLING_NEW_CHECKOUT_PROVIDER?.trim();
    if (!provider || provider === 'stripe') return 'stripe';
    if (registeredLocalPaymentProviders.has(provider)) return provider;
    throw new PaymentProviderError('invalid_request', 'The configured payment provider is invalid.');
}

/** A pilot uses authenticated account IDs while the public checkout default stays Stripe. */
export function newAccountCheckoutProvider(subject: string, settings: Settings = process.env): string {
    const provider = defaultCheckoutProvider(settings);
    const rawPilot = settings.DODO_PAYMENTS_PILOT_SUBJECTS_JSON?.trim();
    if (provider !== 'stripe' || !rawPilot) return provider;
    let subjects: unknown;
    try { subjects = JSON.parse(rawPilot); }
    catch { throw new PaymentProviderError('invalid_request', 'The configured billing pilot account list is invalid.'); }
    if (!Array.isArray(subjects) || subjects.length > 5000
        || subjects.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id))) {
        throw new PaymentProviderError('invalid_request', 'The configured billing pilot account list is invalid.');
    }
    return subjects.includes(subject) ? 'dodo' : provider;
}

export function usesLocalBilling(user: Pick<User, 'billingProviderSelection' | 'localBilling'>): boolean {
    return Boolean(user.billingProviderSelection || user.localBilling);
}

/** Compatibility routes are available only to accounts assigned to legacy billing. */
export function requireLegacyStripeAccount(user: Pick<User, 'billingProviderSelection' | 'localBilling'>) {
    if (user.billingProviderSelection || user.localBilling) {
        throw new PaymentProviderError('unsupported', 'This billing action is unavailable for your payment account.');
    }
}

export function hasLegacyBilling(user: User & { stripeCustomerSync?: unknown }): boolean {
    return Boolean(user.stripeCustomerId || user.stripeCustomerSync || user.stripeSubscriptionId || user.stripeSubscriptionStatus
        || user.stripeCustomerGeneration || user.pendingCheckout || user.billingOperation || user.lifetimePurchase
        || Object.keys(user.billingAccount?.fundingLots ?? {}).length
        || user.billingEntitlement?.source === 'subscription' || user.billingEntitlement?.source === 'lifetime');
}

export function checkoutProviderForAccount(user: User, settings: Settings = process.env): string {
    if (usesLocalBilling(user)) {
        const provider = user.localBilling?.customer.provider ?? user.billingProviderSelection;
        // This selector reserves Stripe's route for the legacy engine. Paid local accounts keep the provider recorded at purchase.
        if (provider && provider !== 'stripe' && (!user.billingProviderSelection || user.billingProviderSelection === provider)) return provider;
        throw new PaymentProviderError('unsupported', 'The configured checkout provider does not match the saved billing account.');
    }
    if (user.billingMigration?.state === 'authorized') {
        const provider = user.billingMigration.destinationOffer?.offer?.provider;
        if (provider && provider !== 'stripe') return provider;
        throw new PaymentProviderError('unsupported', 'The saved migration payment connection is unavailable.');
    }
    if (hasLegacyBilling(user) || user.billingEntitlement?.source === 'admin' || !isFreeTrialPlanKey(user.planKey)) return 'stripe';
    return newAccountCheckoutProvider(user.authSubject, settings);
}
