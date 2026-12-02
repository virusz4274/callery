import 'server-only';
import type { Db } from 'mongodb';
import { dodoPaymentProvider } from './dodo-payment-provider';
import { startMeteredStorageWindows } from './local-usage-ledger';
import { processMeteredUsageEvents, publishMeteredUsageEvents } from './metered-usage-events';
import { sweepPostpaidCollections } from './postpaid-collections';

export async function runMeteredUsageWorker(db: Db, drain = false) {
    const connection = await dodoPaymentProvider.loadWorker(db);
    const result = { delivered: 0, retried: 0, review: 0, failed: 0, more: false, postpaidChecked: 0 };
    if (!connection) return result;

    const deadline = Date.now() + 25_000;
    do {
        const storage = await startMeteredStorageWindows(db, connection.adapter.scope);
        const published = await publishMeteredUsageEvents(db, { limit: 50 });
        const delivery = await processMeteredUsageEvents(db, connection.adapter, { limit: 100 });
        result.delivered += delivery.delivered;
        result.retried += delivery.retried;
        result.review += delivery.review;
        result.failed += published.failed + storage.failed;
        result.more = storage.more || published.more || delivery.more;
    } while (drain && result.more && Date.now() < deadline);
    const { adapter, collectionStatus } = connection;
    const allowCharges = collectionStatus === 'ready';
    const now = new Date();
    const [live, archived] = await Promise.all([
        sweepPostpaidCollections(db, adapter, allowCharges, now),
        sweepPostpaidCollections(db, adapter, allowCharges, now, true),
    ]);
    result.postpaidChecked = live.checked + archived.checked;
    result.failed += live.failed + archived.failed;
    result.more ||= live.checked >= 10 || archived.checked >= 10;
    return result;
}
