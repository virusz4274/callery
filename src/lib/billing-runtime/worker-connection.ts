import type { Db } from 'mongodb';
import type { PaymentProviderAdapter, ProviderScope } from '@/lib/billing/providers/contract';

export interface LocalBillingWorkerConnection {
    adapter: PaymentProviderAdapter;
    collectionStatus: 'ready' | 'paused' | 'publication_required' | 'acceptance_required';
    allowAutomaticTopups: boolean;
}

export type LoadLocalBillingWorkerConnection = (db: Db) => Promise<LocalBillingWorkerConnection | null>;
export type BillingWorkerAdapters = PaymentProviderAdapter | readonly PaymentProviderAdapter[];

export function billingWorkerScopeKey({ provider, merchantAccount, environment }: ProviderScope) {
    return JSON.stringify([provider, merchantAccount, environment]);
}

export function adapterForWorkerScope(scope: ProviderScope, configured?: BillingWorkerAdapters) {
    if (!configured) return;
    const adapters = 'scope' in configured ? [configured] : configured;
    const key = billingWorkerScopeKey(scope);
    return adapters.find(adapter => billingWorkerScopeKey(adapter.scope) === key);
}
