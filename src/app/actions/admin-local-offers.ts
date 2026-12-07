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
        storageAddons: publication?.storageAddons ?? [],
        offers: publication?.offers.map(offer => ({
            key: offer.planKey,
            name: offer.name,
            amountMinor: offer.price.amountMinor,
            interval: offer.interval,
            storageBytes: offer.allowance.storageBytes,
            weightedSeconds: offer.allowance.transcriptionSeconds,
            storageRate: offer.tariffs.storage.unitAmountDecimal,
            transcriptionRate: offer.tariffs.transcription.unitAmountDecimal,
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
    const postpaid = adapter.postpaid;
    if (!postpaid) throw new Error('Dodo postpaid offer verification is unavailable.');
    const publication = await publishOfferCatalog(db, draft, expectedActiveId, admin._id.toString(), async offer => {
        if (offer.interval === 'month') {
            await postpaid.verifyOffer({ offer: offer.offer, price: offer.price, interval: 'month', mandateOnly: false });
            return;
        }
        await catalog.verifyOffer({ offer: offer.offer, price: offer.price, purpose: 'lifetime' });
        if (!offer.lifetimeUsageOffer) throw new Error('Lifetime usage requires a separate authorization product.');
        await postpaid.verifyOffer({ offer: offer.lifetimeUsageOffer,
            price: { currency: offer.price.currency, amountMinor: 0 }, interval: 'month', mandateOnly: true });
    });
    await logAdminAction(admin._id.toString(), 'PLAN_UPDATE', {
        purpose: 'local_offer_publication', provider: adapter.scope.provider, environment: adapter.scope.environment, publicationId: publication._id,
    }, publication._id, 'PLAN');
    revalidatePath('/admin/plans');
    revalidatePath('/');
    return { id: publication._id };
}
