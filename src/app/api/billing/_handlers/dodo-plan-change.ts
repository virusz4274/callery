import type { Db } from 'mongodb';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime, type ConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { PaymentProviderError, type ProviderScope } from '@/lib/billing/providers/contract';
import type { ImmediateUpgradeView } from '@/lib/billing/public-types';

export function paidImmediateUpgradeEnabled(runtime: ConfiguredDodoRuntime | null) {
    return Boolean(runtime?.scope.environment === 'test' && runtime.collectionEnabled && runtime.planChangesEnabled
        && runtime.adapter.previewImmediatePlanChange && runtime.adapter.immediateUpgradeInvoices);
}

export function projectImmediateUpgrade(view: ImmediateUpgradeView, enabled: boolean): ImmediateUpgradeView {
    const operation = view.operation && { ...view.operation };
    if (operation && (!enabled || !['checkout_ready', 'payment_pending'].includes(operation.state))) delete operation.url;
    return { enabled, ...(operation ? { operation } : {}) };
}

export async function dodoPlanChangeAdapter(db: Db, scope: ProviderScope) {
    const runtime = await loadConfiguredDodoRuntime(db);
    assertConfiguredDodoScope(runtime, scope);
    if (!runtime.collectionEnabled || !runtime.planChangesEnabled) {
        throw new PaymentProviderError('unsupported', 'New plan changes are unavailable for this billing account.');
    }
    return runtime.adapter;
}
