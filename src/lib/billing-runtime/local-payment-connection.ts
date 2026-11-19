import 'server-only';
import type { Db } from 'mongodb';
import { assertProviderReference, PaymentProviderError, type ExternalReference, type PaymentProviderAdapter } from '@/lib/billing/providers/contract';
import { registeredLocalPaymentProviders } from './local-payment-providers';

export interface LocalPaymentConnection {
    adapter: PaymentProviderAdapter;
    collectionEnabled: boolean;
    manualWalletOffer?: ExternalReference<'offer'>;
    automaticTopupOffer?: ExternalReference<'offer'>;
}

export type ResolveLocalPaymentConnection = (db: Db, customer: ExternalReference<'customer'>) => Promise<LocalPaymentConnection>;

/** A connected merchant supplies only the capabilities approved for its saved account and mode. */
export const resolveLocalPaymentConnection: ResolveLocalPaymentConnection = async (db, customer) => {
    const provider = await registeredLocalPaymentProviders.get(customer.provider)?.();
    if (!provider) throw new PaymentProviderError('unsupported', 'The saved payment connection is unavailable.');
    const connection = await provider.connect(db, customer);
    assertProviderReference(connection.adapter.scope, 'customer', customer);
    return connection;
};
