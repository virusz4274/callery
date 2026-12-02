'use server';

import { revalidatePath } from 'next/cache';
import { createHash } from 'node:crypto';
import { requireCurrentAdmin } from '@/lib/admin-auth';
import { offerPublicationInput, prepareOfferPublication, publishOfferCatalog, readOfferPublication } from '@/lib/billing/offer-catalog';
import { createDodoSettlementAdapter, getDodoCatalogScope } from '@/lib/billing-runtime/dodo-config';
import type { ProviderScope } from '@/lib/billing/providers/contract';
import { billingEnabled } from '@/lib/config';
import { getMongoDb } from '@/lib/mongodb';
import { logAdminAction } from './audit-log';
import { scheduleLocalUsageTariffRollout } from '@/lib/billing-runtime/local-tariff-rollouts';

function reviewScope(scope: ProviderScope) {
    return createHash('sha256').update(JSON.stringify([scope.provider, scope.merchantAccount, scope.environment])).digest('hex');
}

export async function getLocalOfferReview() {
    await requireCurrentAdmin();
    if (!billingEnabled()) return null;
    const scope = getDodoCatalogScope();
    if (!scope) return null;
    const publication = await readOfferPublication(await getMongoDb(), scope);
    return {
        environment: scope.environment,
        reviewScope: reviewScope(scope),
        activeId: publication?._id ?? null,
        source: publication ? JSON.stringify(offerPublicationInput(publication), null, 2) : undefined,
        offers: publication?.offers.map(offer => ({
            key: offer.planKey,
            name: offer.name,
            amountMinor: offer.price.amountMinor,
            interval: offer.interval,
            storageBytes: offer.allowance.storageBytes,
            weightedSeconds: offer.allowance.transcriptionSeconds,
            storageRate: offer.tariffs.storage.unitAmountDecimal,
            transcriptionRate: offer.tariffs.transcription.unitAmountDecimal,
            metered: Boolean(offer.usageMeters || offer.postpaid),
        })) ?? [],
    };
}

export async function publishLocalOffers(json: string, expectedActiveId: string | null, reviewed: boolean, expectedScope: string) {
    const admin = await requireCurrentAdmin();
    if (!billingEnabled() || reviewed !== true || typeof json !== 'string' || json.length > 100_000
        || (expectedActiveId !== null && (typeof expectedActiveId !== 'string' || !/^[0-9a-f]{64}$/.test(expectedActiveId)))) {
        throw new Error('Review the amounts, allowances and usage rates before publishing.');
    }
    let input: unknown;
    try { input = JSON.parse(json); }
    catch { throw new Error('The catalog must be valid JSON.'); }
    const scope = getDodoCatalogScope();
    if (!scope || expectedScope !== reviewScope(scope)) throw new Error('The Dodo connection changed. Reload the catalog before publishing.');
    const adapter = createDodoSettlementAdapter(process.env, scope);
    const catalog = adapter.catalog;
    if (!catalog) throw new Error('The payment connection does not support offer verification.');
    const db = await getMongoDb();
    const draft = prepareOfferPublication(input, adapter.scope, { allowLive: scope.environment === 'live' });
    if (scope.environment === 'live' && draft.offers.some(offer => !offer.postpaid)) {
        throw new Error('Bind Dodo postpaid checkout products for every live offer before publishing.');
    }
    const publication = await publishOfferCatalog(db, draft, expectedActiveId, admin._id.toString(), async offer => {
        const interval = offer.interval === 'lifetime' ? undefined : offer.interval;
        if (offer.postpaid && interval) {
            if (!adapter.postpaid) throw new Error('Dodo postpaid offer verification is unavailable.');
            await adapter.postpaid.verifyOffer({ offer: offer.offer, price: offer.price, interval, mandateOnly: false });
            return;
        }
        await catalog.verifyOffer({ offer: offer.offer, price: offer.price, purpose: interval ? 'subscription' : 'lifetime', interval,
            ...(interval && offer.usageMeters ? { usageMeters: offer.usageMeters } : {}) });
        if (offer.postpaid && offer.lifetimeUsageOffer) {
            if (!adapter.postpaid) throw new Error('Dodo Lifetime usage offer verification is unavailable.');
            await adapter.postpaid.verifyOffer({ offer: offer.lifetimeUsageOffer,
                price: { currency: offer.price.currency, amountMinor: 0 }, interval: 'month', mandateOnly: true });
        }
        if (offer.lifetimeUsageOffer && offer.usageMeters) {
            await catalog.verifyOffer({ offer: offer.lifetimeUsageOffer, price: { currency: offer.price.currency, amountMinor: 0 },
                purpose: 'subscription', interval: 'month', usageMeters: offer.usageMeters });
        }
    });
    await logAdminAction(admin._id.toString(), 'PLAN_UPDATE', {
        purpose: 'local_offer_publication', provider: adapter.scope.provider, environment: adapter.scope.environment, publicationId: publication._id,
    }, publication._id, 'PLAN');
    revalidatePath('/admin/plans');
    revalidatePath('/');
    return { id: publication._id };
}

export async function schedulePublishedLocalUsageRates(publicationId: string, expectedScope: string) {
    const admin = await requireCurrentAdmin();
    const scope = getDodoCatalogScope();
    if (!billingEnabled() || !scope || expectedScope !== reviewScope(scope) || !/^[a-f0-9]{64}$/.test(publicationId)) {
        throw new Error('Review the current published catalog before scheduling new usage rates.');
    }
    const id = await scheduleLocalUsageTariffRollout(await getMongoDb(), scope, publicationId, admin._id.toString());
    await logAdminAction(admin._id.toString(), 'PLAN_UPDATE', {
        purpose: 'local_usage_tariff_rollout', provider: scope.provider, environment: scope.environment, publicationId,
    }, id, 'PLAN');
    return { id };
}
