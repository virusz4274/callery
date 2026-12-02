import 'server-only';
import type { Db } from 'mongodb';
import { dodoPaymentProvider } from './dodo-payment-provider';
import { startMeteredStorageWindows } from './local-usage-ledger';
import { processMeteredUsageEvents, publishMeteredUsageEvents } from './metered-usage-events';

export async function runMeteredUsageWorker(db: Db, drain = false) {
    const connection = await dodoPaymentProvider.loadWorker(db);
    const result = { delivered: 0, retried: 0, review: 0, failed: 0, more: false };
    if (!connection?.adapter.usage) return result;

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
    return result;
}
