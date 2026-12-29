import 'server-only';
import type { Db } from 'mongodb';
import type { PublicPlan } from '@/lib/billing/public-types';
import type { User } from '@/lib/db/types';
import type { CheckoutDispatch } from './checkout-http';
import type { ResolveLocalPaymentConnection } from './local-payment-connection';
import type { LocalBillingWorkerConnection } from './worker-connection';

export interface LocalPaymentProvider {
    start: CheckoutDispatch;
    replace: CheckoutDispatch;
    readPublicPlans(db: Db, strict: boolean, buyer?: User | null): Promise<PublicPlan[]>;
    connect: ResolveLocalPaymentConnection;
    loadWorker(db: Db): Promise<LocalBillingWorkerConnection | null>;
}
