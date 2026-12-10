import 'server-only';
import type { Db } from 'mongodb';
import { dodoPaymentProvider } from './dodo-payment-provider';
import { startPostpaidStorageWindows } from './local-usage-ledger';
import { sweepPostpaidCollections } from './postpaid-collections';

export async function runPostpaidUsageWorker(db: Db, drain = false) {
    const connection = await dodoPaymentProvider.loadWorker(db);
    const result = { failed: 0, more: false, postpaidChecked: 0 };
    if (!connection) return result;

    const { adapter, collectionStatus } = connection;
    const deadline = Date.now() + 25_000;
    do {
        const storage = await startPostpaidStorageWindows(db, adapter.scope);
        result.failed += storage.failed;
        result.more = storage.more;
    } while (drain && result.more && result.failed === 0 && Date.now() < deadline);

    const allowNewCharges = collectionStatus === 'ready';
    const now = new Date();
    const [live, archived] = await Promise.all([
        sweepPostpaidCollections(db, adapter, allowNewCharges, now),
        sweepPostpaidCollections(db, adapter, allowNewCharges, now, true),
    ]);
    result.postpaidChecked = live.checked + archived.checked;
    result.failed += live.failed + archived.failed;
    result.more ||= live.checked >= 10 || archived.checked >= 10;
    return result;
}
