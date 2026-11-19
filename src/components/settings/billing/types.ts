import type { UserResponse } from '@/lib/db/types';
import type { BillingAccountStatus } from '@/lib/billing/public-types';
import type { ProviderPurchaseStatus } from '@/lib/billing/purchases';
export type { BillingHistoryInvoice as Invoice } from '@/lib/billing/public-types';

export type BillingSettingsProps = {
    userProfile: UserResponse | null;
    providerPurchase?: ProviderPurchaseStatus | null;
    checkingProviderPurchase?: boolean;
    billingAccountStatus?: BillingAccountStatus;
    billingStatusError?: string;
    refreshBillingStatus?: () => void;
};
