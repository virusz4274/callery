import type { Db } from 'mongodb';
import type { PaymentProviderAdapter, ProviderScope } from '@/lib/billing/providers/contract';

export interface LocalBillingWorkerConnection {
    adapter: PaymentProviderAdapter;
    collectionStatus: 'ready' | 'paused' | 'publication_required' | 'acceptance_required';
}

export type LoadLocalBillingWorkerConnection = (db: Db) => Promise<LocalBillingWorkerConnection | null>;
export function billingWorkerScopeKey({ provider, merchantAccount, environment }: ProviderScope) {
    return JSON.stringify([provider, merchantAccount, environment]);
}
