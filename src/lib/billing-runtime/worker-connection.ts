import type { Db } from 'mongodb';
import type { PaymentProviderAdapter, ProviderScope } from '@/lib/billing/providers/contract';

export type BillingCollectionStatus = 'ready' | 'paused' | 'publication_required';

export interface LocalBillingWorkerConnection {
    adapter: PaymentProviderAdapter;
    collectionStatus: BillingCollectionStatus;
}

export type LoadLocalBillingWorkerConnection = (db: Db) => Promise<LocalBillingWorkerConnection | null>;
export function billingWorkerScopeKey({ provider, merchantAccount, environment }: ProviderScope) {
    return JSON.stringify([provider, merchantAccount, environment]);
}
