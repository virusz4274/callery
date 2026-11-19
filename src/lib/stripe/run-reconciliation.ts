import 'server-only';
import type { Db } from 'mongodb';
import { getStripe } from '@/lib/stripe';
import { refreshCatalogDiscovery } from './catalog-discovery';
import { processFinancialSettlements } from './financial-settlement';
import { reconcileUsageGrantScopes } from './grant-transfer';
import { reconcileUsageInvoices } from './invoice-reconciliation';
import { reconcileBilling } from './reconcile';
import { processBillingRecovery } from './recovery';
import { processUsagePriceRollouts } from './usage-price-rollout';
import { flushUsageEvents, reconcileUsageProcessing } from './usage-queue';
import { recheckRetiredStripeReversalEvents } from './retired-source-events';

export async function reconcileStripeBilling(db: Db) {
    const stripe = getStripe();
    const dependencies = { db, stripe };
    const key = process.env.STRIPE_SECRET_KEY?.trim() || '';
    const keyMode = /^(?:sk|rk)_(live|test)_/.exec(key)?.[1];
    const retiredReversals = keyMode === 'live' || keyMode === 'test'
        ? await recheckRetiredStripeReversalEvents(db, stripe, keyMode).catch(() => ({ checked: 0, failed: 1 }))
        : { checked: 0, failed: 0 };
    const catalog = await refreshCatalogDiscovery(dependencies);
    const grantScopes = await reconcileUsageGrantScopes(dependencies);
    const priceRollouts = await processUsagePriceRollouts(dependencies);
    const billing = await reconcileBilling(20, dependencies);
    const usage = await flushUsageEvents();
    const processed = await reconcileUsageProcessing(50, db, stripe);
    const invoices = await reconcileUsageInvoices(db, stripe);
    const recovery = await processBillingRecovery(db);
    const settlements = await processFinancialSettlements(db, stripe);
    return { ...usage, catalog, grantScopes, priceRollouts, billing, processed, invoices, recovery, settlements, retiredReversals };
}
