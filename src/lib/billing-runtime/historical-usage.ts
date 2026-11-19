import type { Db } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { billingEnabled } from '@/lib/config';
import type { UsageOptions } from '@/lib/stripe/usage';

async function hasMeterOutbox(db: Db, subject?: string) {
    const filter = { ...(subject ? { authSubject: subject } : {}),
        'billingAccount.version': 2, 'billingAccount.outbox': { $type: 'object' as const, $ne: {} } };
    for (const name of [Collections.USERS, Collections.BILLING_DELETED_ACCOUNTS]) {
        if (await db.collection(name).findOne(filter, { projection: { _id: 1 } })) return true;
    }
    return false;
}

export async function drainHistoricalMeterOutbox(db?: Db, subject?: string, onFailure?: () => void) {
    const database = db ?? await getMongoDb();
    if (!await hasMeterOutbox(database, subject)) return 0;
    const { drainLedgerOutbox } = await import('@/lib/stripe/usage');
    return drainLedgerOutbox(subject, database, onFailure);
}

export async function reportHistoricalUsage(subject: string, type: 'storage' | 'transcription', quantity: number, options?: UsageOptions) {
    if (!billingEnabled() || type === 'transcription' && options?.acceptedBilling === null) return;
    const { reportUsage } = await import('@/lib/stripe/usage');
    return reportUsage(subject, type, quantity, options);
}

/** New execution-policy jobs never enter the historical expense engine. Keep
 * actual unresolved journals, including malformed old evidence, recoverable. */
export async function hasLegacyProviderCostWork(db: Db, provider?: string): Promise<boolean> {
    const evidence = db.collection<{ receiptId: string; appliedAt?: Date }>('billing_provider_cost_evidence');
    if (await evidence.findOne({ ...(provider ? { provider } : {}), appliedAt: { $exists: false } })) return true;
    const attempts = db.collection<{ _id: string; receipt: { id: string } }>('billing_provider_attempts').find({
        ...(provider ? { provider } : {}), 'receipt.costPolicyVersion': { $type: 'string' },
        'receipt.executionPolicy': { $exists: false }, 'receipt.accountingMode': { $ne: 'retail_only' },
    });
    for await (const attempt of attempts) {
        if (!await evidence.findOne({ receiptId: attempt.receipt.id, appliedAt: { $exists: true } })) return true;
    }
    return false;
}

/** Settlement for previously accepted metered work survives disabling new Stripe collection. */
export async function reconcileHistoricalUsage(db: Db) {
    let outbox = 0, outboxFailed = 0;
    try {
        outbox = await drainHistoricalMeterOutbox(db, undefined, () => { outboxFailed++; });
    } catch { outboxFailed++; }

    let providerCosts = 0;
    let sonioxCosts: { verified: number; pending: number } | { review: boolean } = { verified: 0, pending: 0 };
    try {
        if (await hasLegacyProviderCostWork(db)) {
            const { reconcilePendingProviderCosts, reconcileSonioxCosts } = await import('@/lib/stripe/provider-costs');
            providerCosts = await reconcilePendingProviderCosts(db);
            sonioxCosts = await reconcileSonioxCosts(db);
        }
    } catch { sonioxCosts = { review: true }; }
    return { outbox, outboxFailed, providerCosts, sonioxCosts };
}
