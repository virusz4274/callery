import 'server-only';
import type { Db } from 'mongodb';
import { logger } from '@/lib/logger';
import { ensureBillingIndexes } from './account-indexes';
import { sweepAutomaticTopups } from './automatic-topups';
import { processLocalBillingNotifications } from './customer-billing-alerts';
import { repairErasedUsageDelivery } from './erased-usage-delivery';
import { reconcileHistoricalUsage } from './historical-usage';
import { processLocalAccountCloseouts } from './local-account-closeout';
import { processLocalBillingRecovery } from './local-billing-recovery';
import { processLocalUsageTariffRollouts } from './local-tariff-rollouts';
import { reconcilePaymentProvider } from './reconciliation';
import { repairTranscriptionReceipts } from './repair-transcription-receipts';
import { billingWorkerScopeKey, type LoadLocalBillingWorkerConnection, type LocalBillingWorkerConnection } from './worker-connection';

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
        return { enabled: true, environment: adapter.scope.environment, collectionStatus, ...result } as const;
    } catch {
        logger.error('Local provider billing reconciliation failed');
        return { enabled: true, failed: true } as const;
    }
}

async function sweepConnectionTopups(db: Db, { adapter, allowAutomaticTopups }: LocalBillingWorkerConnection, now: Date) {
    try {
        const current = await sweepAutomaticTopups(db, adapter, allowAutomaticTopups, now);
        const erased = await sweepAutomaticTopups(db, adapter, false, now, true);
        return { checked: current.checked + erased.checked, failed: current.failed + erased.failed, erased: erased.checked };
    } catch {
        logger.error('Automatic usage top-up reconciliation failed');
        return { checked: 0, failed: 1, erased: 0 };
    }
}

/** Run the shared billing work and reconcile each authorized merchant/mode independently. */
export async function processLocalBillingMaintenance(db: Db, loaders: readonly LoadLocalBillingWorkerConnection[]) {
    await ensureBillingIndexes(db);
    const repaired = await repairTranscriptionReceipts(db);
    const erasedUsage = await repairErasedUsageDelivery(db);
    const historicalUsage = await reconcileHistoricalUsage(db);
    const { connections, failed: configFailed } = await loadWorkerConnections(db, loaders);
    const runs = await Promise.all(connections.map(connection => reconcileConnection(db, connection)));
    const providerFailed = configFailed || runs.some(run => 'failed' in run);
    const provider = runs.length < 2 && !configFailed ? runs[0] ?? { enabled: false }
        : { enabled: true, ...(providerFailed ? { failed: true } : {}), ...(runs.length ? { connections: runs } : {}) };
    const tariffRollouts = await processLocalUsageTariffRollouts(db).catch(() => {
        logger.error('Local usage-rate notice processing failed');
        return { failed: 1 } as const;
    });
    const now = new Date();
    const topups = await Promise.all(connections.map(connection => sweepConnectionTopups(db, connection, now)));
    const automaticTopups = topups.length ? topups.reduce((totals, run) => ({ checked: totals.checked + run.checked,
        failed: totals.failed + run.failed, erased: totals.erased + run.erased }), { checked: 0, failed: 0, erased: 0 }) : { checked: 0, failed: 0 };
    const adapters = connections.map(connection => connection.adapter);
    const localRecovery = await processLocalBillingRecovery(db, adapters).catch(() => {
        logger.error('Local billing recovery failed');
        return { failed: 1 } as const;
    });
    const localCloseout = await processLocalAccountCloseouts(db, new Date(), 12, adapters).catch(() => {
        logger.error('Local billing account closeout failed');
        return { failed: 1 } as const;
    });
    const notifications = await processLocalBillingNotifications(db).catch(() => {
        logger.error('Customer billing notifications failed');
        return { failed: 1 } as const;
    });
    const local = { repaired, erasedUsage, ...historicalUsage, provider, tariffRollouts, automaticTopups, localRecovery, localCloseout, notifications };
    const status = providerFailed || tariffRollouts.failed || automaticTopups.failed || localRecovery.failed || localCloseout.failed
        || erasedUsage.failed || notifications.failed || historicalUsage.outboxFailed ? 503 : 200;
    return { local, status };
}
