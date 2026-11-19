'use server';

import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { findUserByAuthSubject } from '@/lib/db/users';
import type { User } from '@/lib/db/types';
import { loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { checkoutProviderForAccount, defaultCheckoutProvider } from '@/lib/billing-runtime/provider-selection';
import { sameExternalReference } from '@/lib/billing/local-account';
import { canScheduleAtRenewal } from '@/lib/billing/renewal-boundary';
import { isPendingLocalPlanChange, isSupportedImmediateUpgrade, isSupportedRenewalChange } from '@/lib/billing-runtime/scheduled-plan-change';
import { publicOffer } from '@/lib/billing-runtime/offer-views';
import { readReplacementSubscription } from '@/lib/billing-runtime/replacement-subscription';
import { getMongoDb } from '@/lib/mongodb';
import { billingEnabled } from '@/lib/config';
import type { PublicPlan } from '@/lib/billing/public-types';
import { registeredLocalPaymentProviders } from '@/lib/billing-runtime/local-payment-providers';

async function getPlansForCheckout(strict: boolean, provider: string): Promise<PublicPlan[]> {
    if (!billingEnabled()) return [];
    if (provider !== 'stripe') {
        const local = await registeredLocalPaymentProviders.get(provider)?.();
        if (local) return local.readPublicPlans(await getMongoDb(), strict);
        if (strict) throw new Error('Published pricing requires a configured payment provider.');
        return [];
    }
    const { readLegacyPublicPlans } = await import('@/lib/billing-runtime/legacy-public-plans');
    return readLegacyPublicPlans(await getMongoDb(), strict);
}

export async function getPublishedPlans(strict = false): Promise<PublicPlan[]> {
    return getPlansForCheckout(strict, defaultCheckoutProvider());
}

async function checkoutOffersForAccount(user: User | null): Promise<PublicPlan[]> {
    const available = await getPlansForCheckout(false, user ? checkoutProviderForAccount(user) : defaultCheckoutProvider());
    const migration = user?.billingMigration;
    if (migration?.state !== 'authorized') return available;
    return available.filter(plan => plan.key === migration.destinationOffer.planKey && plan.catalogVersion === migration.destinationOffer.catalogVersion);
}

export async function getPublishedPlansForViewer(): Promise<PublicPlan[]> {
    if (!billingEnabled()) return [];
    const subject = await getAuthSubjectFromSession();
    return checkoutOffersForAccount(subject ? await findUserByAuthSubject(subject) : null);
}

export async function getUpgradeablePlans(purpose?: 'replacement'): Promise<PublicPlan[]> {
    if (!billingEnabled()) return [];
    const subject = await getAuthSubjectFromSession();
    const user = subject ? await findUserByAuthSubject(subject) : null;
    if (purpose === 'replacement') {
        if (!user?.localBilling) return [];
        const db = await getMongoDb();
        const runtime = await loadConfiguredDodoRuntime(db);
        const replacement = await readReplacementSubscription(db, user, runtime);
        if (!replacement?.available || replacement.purchase) return [];
        return runtime?.publication?.offers.filter(offer => offer.interval === 'month' || offer.interval === 'year')
            .map(publicOffer).sort((left, right) => left.price - right.price || left.name.localeCompare(right.name)) ?? [];
    }
    if (user && user.localBilling) {
        const local = user.localBilling;
        const dodo = await loadConfiguredDodoRuntime(await getMongoDb());
        if (!dodo?.planChangesEnabled || !sameExternalReference(local.customer, { ...dodo.scope, kind: 'customer', id: local.customer.id })
            || !canScheduleAtRenewal(local) || isPendingLocalPlanChange(local.planChange)) return [];
        const sandbox = dodo.scope.environment === 'test';
        return dodo.publication?.offers.filter(offer => isSupportedRenewalChange(local, offer, sandbox))
            .map(offer => ({
                ...publicOffer(offer),
                ...(sandbox && dodo.adapter.previewImmediatePlanChange && isSupportedImmediateUpgrade(local, offer)
                    ? { immediateEstimateAvailable: true } : {}),
            })).sort((a, b) => a.price - b.price) ?? [];
    }
    return checkoutOffersForAccount(user);
}
