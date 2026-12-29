import 'server-only';
import { MANAGED_LAUNCH_OFFERS } from '../../../shared/managed-launch-pricing';
import { createDodoAdapter } from '@/lib/billing/providers/dodo';
import { scopedDodoConfiguration } from './provider-resolver';
import type { DodoSettings } from './dodo-settings';

const terms = [
    ...MANAGED_LAUNCH_OFFERS.map(plan => ({
        role: plan.key, name: plan.name, recurring: plan.interval === 'monthly', amountMinor: plan.price * 100,
    })),
    { role: 'lifetimeUsage' as const, name: 'Founder Lifetime usage', recurring: true, amountMinor: 0 },
];

export type DodoCatalogProduct = { id: string; name: string; role: typeof terms[number]['role'] };

/** Read-only admin discovery. Publication and checkout independently reverify the selected products. */
export async function listDodoCatalogProducts(settings: DodoSettings = process.env): Promise<DodoCatalogProduct[]> {
    const config = scopedDodoConfiguration(settings);
    const products = await createDodoAdapter(config).listFixedProducts(terms);
    const privateValue = (text: string) => text.includes(config.apiKey) || text.includes(config.webhookSecret)
        || /dodo_(?:test|live)_|whsec_/i.test(text);
    return products.flatMap(({ id, name, recurring, amountMinor }) => {
        const term = terms.find(row => row.recurring === recurring && row.amountMinor === amountMinor);
        if (!term || privateValue(id)) return [];
        // Names are optional and operator-entered. Never pass links, markup or credentials to the client.
        const label = name?.trim() ?? '';
        const safe = /^[\p{L}\p{M}\p{N} $()&,'’+_-]{1,120}$/u.test(label) && !privateValue(label);
        return [{ id, role: term.role, name: safe ? label : term.name }];
    });
}
