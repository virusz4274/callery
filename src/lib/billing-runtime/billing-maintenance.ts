import 'server-only';
import type { Db } from 'mongodb';
import { logger } from '@/lib/logger';
import { ensureBillingIndexes } from './account-indexes';
import { repairErasedUsageDelivery } from './erased-usage-delivery';
import { processLocalAccountCloseouts } from './local-account-closeout';
import { reconcilePaymentProvider } from './reconciliation';
import { repairTranscriptionReceipts } from './repair-transcription-receipts';
import { billingWorkerScopeKey, type LoadLocalBillingWorkerConnection, type LocalBillingWorkerConnection } from './worker-connection';
import { processArchiveRecovery } from './archive-recovery';
import { processUncoveredRemovals } from './storage-recovery-removal';
import { processStorageRecovery } from './storage-recovery';

async function loadWorkerConnections(db: Db, loaders: readonly LoadLocalBillingWorkerConnection[]) {
    const loaded = await Promise.allSettled(loaders.map(async load => load(db)));
    const scoped = new Map<string, LocalBillingWorkerConnection | null>();
    let failed = false;
    for (const entry of loaded) {
        if (entry.status === 'rejected') { failed = true; continue; }
        if (!entry.value) continue;
        const key = billingWorkerScopeKey(entry.value.adapter.scope);
        if (scoped.has(key)) {
            // Competing configurations must not pick a collection policy by registration order.
            scoped.set(key, null);
            failed = true;
        } else scoped.set(key, entry.value);
    }
    if (failed) logger.error('A configured payment connection is unavailable or conflicting');
    return { connections: [...scoped.values()].filter(connection => connection !== null), failed };
}

async function reconcileConnection(db: Db, { adapter, collectionStatus }: LocalBillingWorkerConnection) {
    try {
        const result = await reconcilePaymentProvider(db, adapter);
        const storageRecovery = await processStorageRecovery(db, adapter.scope).catch(() => {
            logger.error('Storage coverage check failed');
            return { failed: 1 } as const;
        });
        return { enabled: true, environment: adapter.scope.environment, collectionStatus, ...result, storageRecovery } as const;
    } catch {
        logger.error('Local provider billing reconciliation failed');
        return { enabled: true, failed: true } as const;
    }
}

/** Run the shared billing work and reconcile each authorized merchant/mode independently. */
export async function processLocalBillingMaintenance(db: Db, loaders: readonly LoadLocalBillingWorkerConnection[]) {
    await ensureBillingIndexes(db);
    const repaired = await repairTranscriptionReceipts(db);
    const erasedUsage = await repairErasedUsageDelivery(db);
    const { connections, failed: configFailed } = await loadWorkerConnections(db, loaders);
    const runs = await Promise.all(connections.map(connection => reconcileConnection(db, connection)));
    const providerFailed = configFailed || runs.some(run => 'failed' in run);
    const provider = runs.length < 2 && !configFailed ? runs[0] ?? { enabled: false }
        : { enabled: true, ...(providerFailed ? { failed: true } : {}), ...(runs.length ? { connections: runs } : {}) };
    const localCloseout = await processLocalAccountCloseouts(db).catch(() => {
        logger.error('Local billing account closeout failed');
        return { failed: 1 } as const;
    });
    const local = { repaired, erasedUsage, provider, localCloseout };
    const healthy = !providerFailed && !localCloseout.failed && !erasedUsage.failed;
    const recovery = await processArchiveRecovery(db, 50, undefined, healthy ? connections : []);
    const storageFailed = runs.some(run => 'storageRecovery' in run && run.storageRecovery?.failed);
    const clean = healthy && !storageFailed && !recovery.failed && runs.every(run => 'events' in run
        && !run.events.retried && !run.events.review && !run.purchases.failed && !run.reversals.failed
        && !run.postpaidSetup.failed && !run.reversalDiscovery.failed);
    const removals = clean ? await Promise.all(connections.map(connection =>
        processUncoveredRemovals(db, connection).catch(() => ({ failed: 1, claimed: 0 })))) : [];
    const status = healthy && !storageFailed && !removals.some(result => result.failed) ? 200 : 503;
    return { local, status, recovery, removals };
}
