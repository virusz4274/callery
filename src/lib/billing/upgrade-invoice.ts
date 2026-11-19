import type { ExternalReference, Money, SubscriptionSnapshot } from './providers/contract';

export interface ImmediateUpgradeInvoiceTerms {
    operationId: string;
    customer: ExternalReference<'customer'>;
    subscription: ExternalReference<'subscription'>;
    sourceOffer: ExternalReference<'offer'>;
    targetOffer: ExternalReference<'offer'>;
    interval: 'month' | 'year';
    sourcePaidThrough: string;
    targetPrice: Money;
    principal: Money;
    gross: Money;
    expiresAt: string;
}

export interface UpgradeInvoiceDraft {
    invoice: ExternalReference<'invoice'>;
    revision: string;
}

export interface UpgradeInvoicePayable {
    invoice: ExternalReference<'invoice'>;
    redirectUrl: string;
    expiresAt: string;
}

export type UpgradeInvoiceObservation =
    | { state: 'draft' | 'unpaid' | 'pending' | 'void' }
    | { state: 'paid'; payment: ExternalReference<'payment'> };

export interface UpgradeInvoiceCapability {
    /** Repeating the same operation and terms discovers its original draft. */
    createDraft(terms: ImmediateUpgradeInvoiceTerms): Promise<UpgradeInvoiceDraft>;
    makePayable(terms: ImmediateUpgradeInvoiceTerms, draft: UpgradeInvoiceDraft): Promise<UpgradeInvoicePayable>;
    /** Allow a missing invoice only after durably claiming deletion of this verified unpaid draft. */
    inspect(terms: ImmediateUpgradeInvoiceTerms, invoice: ExternalReference<'invoice'>,
        options?: { allowDeletedDraft?: boolean }): Promise<UpgradeInvoiceObservation>;
    voidUnpaid(terms: ImmediateUpgradeInvoiceTerms, invoice: ExternalReference<'invoice'>): Promise<UpgradeInvoiceObservation>;
    /** Submit once after a durable application claim. Reconcile a lost response by reading the target subscription. */
    switchPaid(terms: ImmediateUpgradeInvoiceTerms, invoice: ExternalReference<'invoice'>,
        payment: ExternalReference<'payment'>): Promise<SubscriptionSnapshot>;
    /** Read-only proof of the exact target offer and renewal price, for recovering a submitted switch. */
    verifyAppliedSwitch(terms: ImmediateUpgradeInvoiceTerms): Promise<SubscriptionSnapshot | undefined>;
}
