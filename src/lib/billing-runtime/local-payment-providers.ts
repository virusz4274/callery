import 'server-only';
import type { Db } from 'mongodb';
import type { z } from 'zod';
import type { PublicPlan } from '@/lib/billing/public-types';
import type { PaymentProviderAdapter, ProviderScope } from '@/lib/billing/providers/contract';
import type { CheckoutBodySchema, CheckoutDispatch } from './checkout-http';
import type { ResolveLocalPaymentConnection } from './local-payment-connection';
import type { LocalBillingWorkerConnection } from './worker-connection';

export type DispatchCheckout = CheckoutDispatch<z.infer<typeof CheckoutBodySchema>>;
export interface LocalCheckoutConnection {
    start: DispatchCheckout;
    replace?: DispatchCheckout;
    releaseEnrollment?: (db: Db, subject: string) => Promise<boolean>;
}

export interface LocalPaymentProvider extends LocalCheckoutConnection {
    readPublicPlans(db: Db, strict: boolean): Promise<PublicPlan[]>;
    connect: ResolveLocalPaymentConnection;
    settlement(scope: ProviderScope, settings: Readonly<Record<string, string | undefined>>): PaymentProviderAdapter;
    loadWorker(db: Db): Promise<LocalBillingWorkerConnection | null>;
}

export const registeredLocalPaymentProviders: ReadonlyMap<string, () => Promise<LocalPaymentProvider>> = new Map([
    ['dodo', async () => (await import('./dodo-payment-provider')).dodoPaymentProvider],
]);
