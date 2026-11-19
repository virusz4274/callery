// The legacy engine and provider-neutral billing share the persisted account fence.
export { BillingBusyError, billingFence, withBillingLease } from '@/lib/billing-runtime/account-lock';
