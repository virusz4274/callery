'use server';

import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { findUserByAuthSubject } from '@/lib/db/users';
import { loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { publicOffer } from '@/lib/billing-runtime/offer-views';
import { readReplacementSubscription } from '@/lib/billing-runtime/replacement-subscription';
import { getMongoDb } from '@/lib/mongodb';
import { billingEnabled } from '@/lib/config';
import type { PublicPlan } from '@/lib/billing/public-types';
import { dodoPaymentProvider } from '@/lib/billing-runtime/dodo-payment-provider';

export async function getPublishedPlans(strict = false): Promise<PublicPlan[]> {
    if (!billingEnabled()) return [];
    return dodoPaymentProvider.readPublicPlans(await getMongoDb(), strict);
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
        return runtime?.publication?.offers.filter(offer => offer.interval === 'month')
            .map(publicOffer).sort((left, right) => left.price - right.price || left.name.localeCompare(right.name)) ?? [];
    }
    if (user?.localBilling) return [];
    return dodoPaymentProvider.readPublicPlans(await getMongoDb(), false, user);
}
