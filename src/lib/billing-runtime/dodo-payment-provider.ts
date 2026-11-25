import 'server-only';
import { externalReference, type ExternalReference } from '@/lib/billing/providers/contract';
import { startDodoPlanCheckout } from './customer-routing';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime, type ConfiguredDodoRuntime } from './dodo-config';
import { publicOffer } from './offer-views';
import { startDodoReplacementCheckout } from './replacement-subscription';
import type { LocalPaymentConnection } from './local-payment-connection';
import type { LocalPaymentProvider } from './local-payment-providers';

export function dodoPaymentConnection(runtime: ConfiguredDodoRuntime | null, customer: ExternalReference<'customer'>): LocalPaymentConnection {
    assertConfiguredDodoScope(runtime, customer);
    const { adapter, collectionEnabled, manualWalletProduct, automaticTopupProduct } = runtime;
    return {
        adapter, collectionEnabled,
        manualWalletOffer: collectionEnabled && manualWalletProduct ? externalReference(adapter.scope, 'offer', manualWalletProduct) : undefined,
        automaticTopupOffer: collectionEnabled && automaticTopupProduct ? externalReference(adapter.scope, 'offer', automaticTopupProduct) : undefined,
    };
}

export const dodoPaymentProvider: LocalPaymentProvider = {
    start: async ({ subject, body, urls, database }) => startDodoPlanCheckout(subject, body.planKey, body.catalogVersion, urls, await database()),
    replace: async ({ subject, body, urls, database }) => {
        const db = await database();
        return startDodoReplacementCheckout(db, await loadConfiguredDodoRuntime(db), subject, body.planKey, body.catalogVersion, urls);
    },
    async readPublicPlans(db, strict) {
        const runtime = await loadConfiguredDodoRuntime(db);
        if (!runtime) {
            if (strict) throw new Error('Published pricing requires a configured Dodo connection.');
            return [];
        }
        if (runtime.publication) return runtime.publication.offers.map(offer => ({
            ...publicOffer(offer), isPurchasable: runtime.collectionEnabled,
        })).sort((a, b) => a.price - b.price || a.name.localeCompare(b.name));
        if (strict) throw new Error('Published pricing requires a Dodo offer catalog.');
        return [];
    },
    connect: async (db, customer) => dodoPaymentConnection(await loadConfiguredDodoRuntime(db), customer),
    async loadWorker(db) {
        const runtime = await loadConfiguredDodoRuntime(db);
        if (!runtime) return null;
        return { adapter: runtime.adapter, collectionStatus: runtime.collectionStatus,
            allowAutomaticTopups: runtime.collectionEnabled && Boolean(runtime.automaticTopupProduct) };
    },
};
