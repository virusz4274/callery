'use server';

import { revalidatePath } from 'next/cache';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { requireCurrentAdmin } from '@/lib/admin-auth';
import { managedLaunchOfferDraft, offerPublicationInput, prepareOfferPublication, publishOfferCatalog, readOfferPublication } from '@/lib/billing/offer-catalog';
import { formatUsdAtoms, quoteUsageQuantity } from '@/lib/billing/usage-tariff';
import { compareStoragePacks } from '@/lib/billing/storage-addon';
import { createDodoSettlementAdapter } from '@/lib/billing-runtime/provider-resolver';
import { listDodoCatalogProducts } from '@/lib/billing-runtime/dodo-catalog-products';
import { getDodoCatalogScope } from '@/lib/billing-runtime/dodo-settings';
import { FOUNDER_MODES, founderSalesReview, founderTerms, FounderSalesError, inviteFounderBuyer,
    revokeFounderInvitation, setFounderMode, waiveFounderAccessFee } from '@/lib/billing-runtime/founder-sales';
import type { ProviderScope } from '@/lib/billing/providers/contract';
import { billingEnabled } from '@/lib/config';
import { getMongoDb } from '@/lib/mongodb';
import { logAdminAction } from './audit-log';

function reviewScope(scope: ProviderScope) {
    const brand = process.env.DODO_PAYMENTS_BRAND_ID?.trim();
    return createHash('sha256').update(JSON.stringify([scope.provider, scope.merchantAccount, scope.environment, brand])).digest('hex');
}

export async function discoverDodoProducts(expectedScope: string) {
    await requireCurrentAdmin();
    const scope = getDodoCatalogScope();
    if (!billingEnabled() || !scope || reviewScope(scope) !== expectedScope) {
        return { error: 'The Dodo connection changed. Reload the catalog.' } as const;
    }
    try {
        return { products: await listDodoCatalogProducts() } as const;
    } catch {
        return { error: 'Could not load products. Check the Dodo mode, brand and product read permission, then try again.' } as const;
    }
}

export async function getLocalOfferReview() {
    await requireCurrentAdmin();
    if (!billingEnabled()) return null;
    const scope = getDodoCatalogScope();
    if (!scope) return null;
    const db = await getMongoDb();
    const publication = await readOfferPublication(db, scope);
    return {
        environment: scope.environment,
        reviewScope: reviewScope(scope),
        activeId: publication?._id ?? null,
        founder: await founderSalesReview(db, scope, publication),
        source: JSON.stringify(publication ? offerPublicationInput(publication) : managedLaunchOfferDraft(), null, 2),
        storageAddons: publication?.storageAddons?.toSorted(compareStoragePacks) ?? [],
        offers: publication?.offers.map(offer => ({
            key: offer.planKey,
            name: offer.name,
            amountMinor: offer.price.amountMinor,
            interval: offer.interval,
            storageBytes: offer.allowance.storageBytes,
            weightedSeconds: offer.allowance.transcriptionSeconds,
            storageUsdPerGiB: formatUsdAtoms(quoteUsageQuantity(offer.tariffs.storage, 1000).exactAtoms),
            transcriptionUsdPerWeightedMinute: formatUsdAtoms(quoteUsageQuantity(offer.tariffs.transcription, 4).exactAtoms),
            storageRate: offer.tariffs.storage.unitAmountDecimal,
            transcriptionRate: offer.tariffs.transcription.unitAmountDecimal,
        })) ?? [],
    };
}

const founderChange = z.discriminatedUnion('action', [
    z.object({ action: z.literal('waive'), email: z.string().trim().toLowerCase().max(254).email(),
        reason: z.string().trim().min(1).max(500), confirmed: z.literal(true) }).strict(),
    z.object({ action: z.literal('mode'), revision: z.string().uuid().nullable(), mode: z.enum(FOUNDER_MODES) }).strict(),
    z.object({ action: z.literal('invite'), revision: z.string().uuid(), email: z.string().trim().toLowerCase().max(254).email(),
        days: z.number().int().min(1).max(30) }).strict(),
    z.object({ action: z.literal('revoke'), revision: z.string().uuid(), account: z.string().regex(/^[a-f0-9]{24}$/),
        id: z.string().uuid() }).strict(),
]);

export async function updateFounderSales(change: z.infer<typeof founderChange>, expectedScope: string, expectedActiveId: string | null) {
    const admin = await requireCurrentAdmin();
    const parsed = founderChange.safeParse(change);
    if (!parsed.success) return { error: 'Check the account and required fields.' };
    const scope = getDodoCatalogScope();
    if (!billingEnabled() || !scope || expectedScope !== reviewScope(scope)) return { error: 'The Dodo connection changed. Reload the page.' };
    const db = await getMongoDb();
    const publication = await readOfferPublication(db, scope);
    if ((publication?._id ?? null) !== expectedActiveId) return { error: 'The published catalog changed. Reload the page.' };
    const command = parsed.data;
    const adminId = admin._id.toString();
    const details = { purpose: 'founder_sales', action: command.action, environment: scope.environment, publicationId: expectedActiveId };
    try {
        if (command.action === 'waive') {
            if (!publication) return { error: 'Publish the Founder offer before waiving the access fee.' };
            const grant = await waiveFounderAccessFee(db, scope, publication._id, command.email, command.reason, adminId);
            Object.assign(details, grant);
        } else if (command.action === 'mode') {
            await setFounderMode(db, scope, command.revision, command.mode, adminId);
            Object.assign(details, { mode: command.mode });
        } else if (command.action === 'invite') {
            const terms = founderTerms(publication);
            if (!terms) return { error: 'Publish the Founder offer before inviting a buyer.' };
            const invitation = await inviteFounderBuyer(db, scope, command.revision, terms, command.email, command.days, adminId);
            Object.assign(details, invitation);
        } else {
            await revokeFounderInvitation(db, scope, command.revision, command.account, command.id);
            Object.assign(details, { account: command.account, id: command.id });
        }
    } catch (error) {
        if (error instanceof FounderSalesError) return { error: error.message };
        throw error;
    }
    await logAdminAction(adminId, 'PLAN_UPDATE', details, 'lifetime', 'PLAN');
    revalidatePath('/admin/plans');
    revalidatePath('/pricing');
    revalidatePath('/');
    return { error: null };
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
    const draft = prepareOfferPublication(input, adapter.scope);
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
