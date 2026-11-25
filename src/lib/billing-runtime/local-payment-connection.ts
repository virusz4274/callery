import 'server-only';
import type { Db } from 'mongodb';
import { assertProviderReference, PaymentProviderError, type ExternalReference, type PaymentProviderAdapter } from '@/lib/billing/providers/contract';

export interface LocalPaymentConnection {
    adapter: PaymentProviderAdapter;
    collectionEnabled: boolean;
    manualWalletOffer?: ExternalReference<'offer'>;
    automaticTopupOffer?: ExternalReference<'offer'>;
}

export type ResolveLocalPaymentConnection = (db: Db, customer: ExternalReference<'customer'>) => Promise<LocalPaymentConnection>;

/** A connected merchant supplies only the capabilities approved for its saved account and mode. */
export const resolveLocalPaymentConnection: ResolveLocalPaymentConnection = async (db, customer) => {
    if (customer.provider !== 'dodo') throw new PaymentProviderError('unsupported', 'The saved payment connection is unavailable.');
    const { dodoPaymentProvider } = await import('./dodo-payment-provider');
    const connection = await dodoPaymentProvider.connect(db, customer);
    assertProviderReference(connection.adapter.scope, 'customer', customer);
    return connection;
};
