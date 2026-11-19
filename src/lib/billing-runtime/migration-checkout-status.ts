import 'server-only';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { findPublishedOffer } from '@/lib/billing/offer-catalog';
import { findMigrationPurchase } from '@/lib/billing/purchases';
import type { BillingAccountStatus } from '@/lib/billing/public-types';
import { getPlanDisplayName } from '@/lib/plans';
import { publicOffer } from './offer-views';
import type { ConfiguredDodoRuntime } from './dodo-config';

export async function readMigrationCheckoutStatus(db: Db, user: User, runtime: ConfiguredDodoRuntime | null, now = new Date()) {
    const migration = user.billingMigration;
    if (migration?.state !== 'authorized') return undefined;

    const { hasCurrentMigrationSource, matchesMigrationDestination } = await import('./migration-handoff');
    const destination = migration.destinationOffer;
    const purchase = await findMigrationPurchase(user.authSubject, destination, migration.authorizationId, migration.reviewId, db);
    const currentSource = Boolean(runtime && await hasCurrentMigrationSource(db, user));
    const published = runtime?.publication;
    let offerMatches = false;
    if (published && runtime.collectionEnabled && now >= migration.authorizedAt && now < migration.checkoutUntil) {
        try {
            offerMatches = matchesMigrationDestination(migration, findPublishedOffer(published, destination.planKey, destination.catalogVersion));
        } catch { /* The approved offer is no longer available for a new checkout. */ }
    }

    const state: NonNullable<BillingAccountStatus['migration']>['state'] = !runtime ? 'paused'
        : !currentSource ? 'review'
        : purchase ? 'pending'
        : now < migration.authorizedAt || now >= migration.checkoutUntil ? 'expired'
        : offerMatches ? 'ready' : 'paused';

    const offer = publicOffer({
        ...destination, name: destination.displayName ?? getPlanDisplayName(destination.planKey), description: '', features: [],
    });
    return { purchase, migration: {
        state, checkoutUntil: migration.checkoutUntil.toISOString(),
        offer: { ...offer, isPurchasable: state === 'ready' },
        canResume: state === 'pending' && Boolean(purchase?.url),
    } };
}
