import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { MANAGED_LAUNCH_OFFERS, MANAGED_STORAGE_PACKS } from '../../../shared/managed-launch-pricing';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from './amounts';
import type { LocalBillingOffer } from './local-account';
import { externalReference, PaymentProviderError, type ProviderScope } from './providers/contract';
import { compareStoragePacks, type StorageAddonTier } from './storage-addon';
import { canonicalUnitAmountDecimal, createUsageTariffSnapshot } from './usage-tariff';

const PlanKey = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const Minor = z.number().int().positive().max(MAX_PAYMENT_PRINCIPAL_MINOR);
const Decimal = z.string().trim().regex(/^\d{1,9}(?:\.\d{1,12})?$/).refine(value => /[1-9]/.test(value)).transform(canonicalUnitAmountDecimal);
const ProviderOfferId = z.string().min(1).max(200).refine(value => value.trim() === value && !/\p{C}/u.test(value));
const Terms = z.object({
    key: PlanKey,
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(600),
    features: z.array(z.string().trim().min(1).max(180)).max(20),
    interval: z.enum(['month', 'lifetime']),
    amountMinor: Minor,
    storageBytes: z.number().int().nonnegative(),
    weightedSeconds: z.number().int().nonnegative(),
    storageCentsPerMilliGiB: Decimal,
    transcriptionCentsPerWeightedBlock: Decimal,
    postpaid: z.literal(true),
    lifetimeUsageProductId: ProviderOfferId.optional(),
}).strict();

const StorageAddon = z.strictObject({
    key: PlanKey,
    name: z.string().trim().min(1).max(120),
    storageBytes: z.int().positive(),
    amountMinor: Minor,
});

const Input = z.object({
    offers: z.array(Terms).min(1).max(40),
    bindings: z.array(z.object({ key: PlanKey, productId: ProviderOfferId }).strict()).min(1).max(40),
    storageAddons: z.array(StorageAddon).max(40).optional(),
}).strict();

export type CommercialOffer = Omit<LocalBillingOffer, 'offer' | 'lifetimeUsageOffer' | 'initialStorageAddon'> & Pick<z.infer<typeof Terms>, 'name' | 'description' | 'features' | 'lifetimeUsageProductId'>;
type Binding = { offerVersion: string; productId: string };
type Publication = {
    _id: string; schemaVersion: 1; scope: ProviderScope; offers: CommercialOffer[]; bindings: Binding[];
    storageAddons?: StorageAddonTier[]; publishedAt: Date; publishedBy: string;
};
type Pointer = { _id: string; publicationId: string };

const publications = (db: Db) => db.collection<Publication>('billing_offer_publications');
const pointers = (db: Db) => db.collection<Pointer>('billing_offer_pointers');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scopeKey = (scope: ProviderScope) => hash([scope.provider, scope.merchantAccount, scope.environment]);

function storageAddonVersion({ key, name, storageBytes, amountMinor }: z.infer<typeof StorageAddon>) {
    return hash({ version: 1, currency: 'USD', key, name, storageBytes, amountMinor });
}

/** The buyer may select a version, never a quantity, amount or custom entitlement. */
export function initialStorageAddons(offer: Pick<LocalBillingOffer, 'planKey' | 'interval' | 'allowance' | 'price' | 'replacement'>,
    tiers: StorageAddonTier[] = []) {
    if (offer.replacement || offer.interval !== 'month' || !['standard', 'pro'].includes(offer.planKey) || offer.price.currency !== 'USD') return [];
    return tiers.filter(tier => Number.isSafeInteger(offer.allowance.storageBytes + tier.storageBytes)
        && offer.price.amountMinor + tier.amountMinor <= MAX_PAYMENT_PRINCIPAL_MINOR).sort(compareStoragePacks);
}

/** Recompute from the exact saved pack on replay, even if the catalog has changed. */
export function initialCheckoutPrice(terms: LocalBillingOffer) {
    const tier = terms.initialStorageAddon;
    if (!tier) return terms.price;
    const { version, ...row } = tier;
    if (!StorageAddon.safeParse(row).success || version !== storageAddonVersion(row) || !initialStorageAddons(terms, [tier]).length) {
        throw new PaymentProviderError('invalid_request', 'The storage pack does not match this purchase.');
    }
    return { ...terms.price, amountMinor: terms.price.amountMinor + tier.amountMinor };
}

export type DodoProductRole = (typeof MANAGED_LAUNCH_OFFERS)[number]['key'] | 'lifetimeUsage';

/** Fresh drafts are deliberately unbound until an administrator selects the products. */
export function managedLaunchOfferDraft(products?: Record<DodoProductRole, string>) {
    return {
        offers: MANAGED_LAUNCH_OFFERS.map(({ key, name, description, features, interval, price, storageBytes, weightedMinutes, tariff }) => ({
            key, name, description, features: [...features], interval: interval === 'monthly' ? 'month' : 'lifetime',
            amountMinor: price * 100, storageBytes, weightedSeconds: weightedMinutes * 60,
            storageCentsPerMilliGiB: canonicalUnitAmountDecimal((tariff.storageGiB * 100 / 1000).toFixed(12)),
            transcriptionCentsPerWeightedBlock: canonicalUnitAmountDecimal((tariff.weightedMinute * 100 / 4).toFixed(12)),
            postpaid: true,
            ...(key === 'lifetime' ? { lifetimeUsageProductId: products?.lifetimeUsage ?? '' } : {}),
        })),
        bindings: MANAGED_LAUNCH_OFFERS.map(({ key }) => ({ key, productId: products?.[key] ?? '' })),
        storageAddons: MANAGED_STORAGE_PACKS.map(pack => ({ ...pack })),
    };
}

export function prepareOfferPublication(input: unknown, scope: ProviderScope) {
    const parsed = Input.safeParse(input);
    if (scope.provider !== 'dodo') {
        throw new PaymentProviderError('invalid_request', 'Select a configured Dodo connection before preparing a catalog.');
    }
    if (!parsed.success) {
        throw new PaymentProviderError('invalid_request', 'Enter valid offers and product bindings.');
    }
    const rows = parsed.data.offers.sort((left, right) => left.key.localeCompare(right.key));
    const products = new Map(parsed.data.bindings.map(binding => [binding.key, binding.productId]));
    const allProducts = [...products.values(), ...rows.flatMap(row => row.lifetimeUsageProductId ? [row.lifetimeUsageProductId] : [])];
    if (new Set(rows.map(row => row.key)).size !== rows.length || products.size !== rows.length
        || parsed.data.bindings.length !== rows.length || new Set(allProducts).size !== allProducts.length
        || rows.some(row => !products.has(row.key))) {
        throw new PaymentProviderError('invalid_request', 'Each offer needs its own plan key and provider product.');
    }
    const offers = rows.map((row): CommercialOffer => {
        const lifetime = row.interval === 'lifetime';
        if (!['standard', 'pro', 'lifetime'].includes(row.key) || (row.key === 'lifetime') !== lifetime
            || (lifetime && (row.storageBytes || row.weightedSeconds))) {
            throw new PaymentProviderError('invalid_request', 'Use Standard or Pro monthly, or Lifetime with no included allowance. Trial and administrator plans have no paid offer.');
        }
        if (row.amountMinor < 100) {
            throw new PaymentProviderError('invalid_request', 'Postpaid checkout requires a price of at least one USD.');
        }
        if (Boolean(row.lifetimeUsageProductId) !== lifetime) {
            throw new PaymentProviderError('invalid_request', 'Lifetime requires a separate zero-base monthly authorization product.');
        }
        const catalogVersion = hash({ version: 1, currency: 'USD', ...row });
        const usageTier = lifetime ? 'lifetime' : 'recurring';
        return {
            planKey: row.key, catalogVersion, name: row.name, description: row.description, features: row.features,
            price: { currency: 'USD', amountMinor: row.amountMinor }, interval: row.interval,
            allowance: { storageBytes: row.storageBytes, transcriptionSeconds: row.weightedSeconds },
            postpaid: true,
            ...(row.lifetimeUsageProductId ? { lifetimeUsageProductId: row.lifetimeUsageProductId } : {}),
            tariffs: {
                storage: createUsageTariffSnapshot({ catalogVersion, usageTier, currency: 'usd', kind: 'storage',
                    quantityUnit: 'milliGiB', unitAmountDecimal: row.storageCentsPerMilliGiB, minimumChargeMicros: 0 }),
                transcription: createUsageTariffSnapshot({ catalogVersion, usageTier, currency: 'usd', kind: 'transcription',
                    quantityUnit: 'weighted_15s_block', unitAmountDecimal: row.transcriptionCentsPerWeightedBlock,
                    minimumChargeMicros: 0 }),
            },
        };
    });
    const bindings = offers.map(offer => ({ offerVersion: offer.catalogVersion, productId: products.get(offer.planKey)! }));
    const storageAddons = parsed.data.storageAddons?.sort((left, right) => left.key.localeCompare(right.key))
        .map(tier => ({ ...tier, version: storageAddonVersion(tier) })) ?? [];
    if (new Set(storageAddons.map(tier => tier.key)).size !== storageAddons.length) {
        throw new PaymentProviderError('invalid_request', 'Each storage pack needs its own key.');
    }
    return {
        _id: hash(storageAddons.length ? [scopeKey(scope), bindings, storageAddons] : [scopeKey(scope), bindings]),
        schemaVersion: 1 as const, scope, offers, bindings, ...(storageAddons.length ? { storageAddons } : {}),
    };
}

export function offerPublicationInput(publication: Pick<Publication, 'offers' | 'bindings' | 'storageAddons'>) {
    return {
        offers: publication.offers.map(offer => ({
            key: offer.planKey, name: offer.name, description: offer.description, features: offer.features,
            interval: offer.interval, amountMinor: offer.price.amountMinor,
            storageBytes: offer.allowance.storageBytes, weightedSeconds: offer.allowance.transcriptionSeconds,
            storageCentsPerMilliGiB: offer.tariffs.storage.unitAmountDecimal,
            transcriptionCentsPerWeightedBlock: offer.tariffs.transcription.unitAmountDecimal,
            postpaid: offer.postpaid,
            ...(offer.lifetimeUsageProductId ? { lifetimeUsageProductId: offer.lifetimeUsageProductId } : {}),
        })),
        bindings: publication.bindings.map(binding => ({
            key: publication.offers.find(offer => offer.catalogVersion === binding.offerVersion)?.planKey,
            productId: binding.productId,
        })),
        ...(publication.storageAddons?.length ? { storageAddons: publication.storageAddons.map(({ key, name, storageBytes, amountMinor }) =>
            ({ key, name, storageBytes, amountMinor })).sort(compareStoragePacks) } : {}),
    };
}

function assertOfferPublicationIntegrity(publication: Omit<Publication, 'publishedAt' | 'publishedBy'>) {
    try {
        const rebuilt = prepareOfferPublication(offerPublicationInput(publication), publication.scope);
        if (rebuilt._id !== publication._id || !isDeepStrictEqual(rebuilt.offers, publication.offers)
            || !isDeepStrictEqual(rebuilt.bindings, publication.bindings)
            || !isDeepStrictEqual(rebuilt.storageAddons, publication.storageAddons)) throw new Error('Catalog content hash differs');
    } catch {
        throw new PaymentProviderError('unavailable', 'The saved offer catalog differs from its published terms.');
    }
}

export async function readOfferPublication(db: Db, scope: ProviderScope): Promise<Publication | null> {
    const current = await pointers(db).findOne({ _id: scopeKey(scope) });
    if (!current) return null;
    const published = await publications(db).findOne({ _id: current.publicationId, schemaVersion: 1,
        'scope.provider': scope.provider, 'scope.merchantAccount': scope.merchantAccount, 'scope.environment': scope.environment });
    if (!published) throw new PaymentProviderError('unavailable', 'The active offer catalog needs reconciliation.');
    assertOfferPublicationIntegrity(published);
    return published;
}

export async function publishOfferCatalog(
    db: Db,
    draft: ReturnType<typeof prepareOfferPublication>,
    expectedActiveId: string | null,
    publishedBy: string,
    verify: (offer: LocalBillingOffer) => Promise<void>,
) {
    assertOfferPublicationIntegrity(draft);
    const current = await readOfferPublication(db, draft.scope);
    const alreadyPublished = current?._id === draft._id;
    if (!alreadyPublished && (current?._id ?? null) !== expectedActiveId) {
        throw new PaymentProviderError('invalid_request', 'The active catalog changed. Reload it before publishing.');
    }
    for (const offer of draft.offers) {
        await verify(bindPublishedOffer(draft, offer));
    }
    if (alreadyPublished) {
        const active = await readOfferPublication(db, draft.scope);
        if (active?._id === draft._id) return active;
        throw new PaymentProviderError('invalid_request', 'Another catalog was published. Reload it before trying again.');
    }
    const publication = { ...draft, publishedAt: new Date(), publishedBy };
    await publications(db).updateOne({ _id: draft._id }, { $setOnInsert: publication }, { upsert: true });
    try {
        const changed = await pointers(db).updateOne({ _id: scopeKey(draft.scope),
            publicationId: expectedActiveId ?? { $exists: false } },
        { $set: { publicationId: draft._id } }, { upsert: expectedActiveId === null });
        if (!changed.matchedCount && !changed.upsertedCount) throw new Error('Catalog publication changed');
    } catch (error) {
        const active = await readOfferPublication(db, draft.scope);
        if (active?._id === draft._id) return active;
        if (active?._id !== current?._id) throw new PaymentProviderError('invalid_request', 'Another catalog was published. Reload it before trying again.');
        throw error;
    }
    const saved = await publications(db).findOne({ _id: draft._id });
    if (!saved) throw new PaymentProviderError('unavailable', 'The published offer catalog needs reconciliation.');
    return saved;
}

function bindPublishedOffer(publication: Pick<Publication, 'bindings' | 'scope'>, offer: CommercialOffer): LocalBillingOffer {
    const binding = publication.bindings.find(row => row.offerVersion === offer.catalogVersion);
    if (!binding) throw new PaymentProviderError('unavailable', 'This offer has no verified payment product.');
    return { planKey: offer.planKey, displayName: offer.name, catalogVersion: offer.catalogVersion,
        price: offer.price, interval: offer.interval, tariffs: offer.tariffs, allowance: offer.allowance,
        postpaid: offer.postpaid,
        ...(offer.lifetimeUsageProductId ? { lifetimeUsageOffer: externalReference(publication.scope, 'offer', offer.lifetimeUsageProductId) } : {}),
        offer: externalReference(publication.scope, 'offer', binding.productId) };
}

export function findPublishedOffer(publication: Publication, planKey: string, version: string): LocalBillingOffer {
    const offer = publication.offers.find(row => row.planKey === planKey && row.catalogVersion === version);
    if (!offer) throw new PaymentProviderError('invalid_request', 'The published offer changed. Reload pricing before checking out.');
    return bindPublishedOffer(publication, offer);
}
