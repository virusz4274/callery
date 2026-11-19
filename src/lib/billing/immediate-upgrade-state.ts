import type { LocalBillingOffer } from './local-account';
import type { ExternalReference } from './providers/contract';
import type { ImmediateUpgradeInvoiceTerms, UpgradeInvoiceDraft } from './upgrade-invoice';

export interface ImmediateUpgradeRecord {
    id: string;
    phase: 'quoted' | 'drafting' | 'draft' | 'finalizing' | 'checkout' | 'payment_pending' | 'paid' | 'switching'
        | 'voiding' | 'returning' | 'review' | 'applied' | 'canceled';
    terms: ImmediateUpgradeInvoiceTerms;
    target: LocalBillingOffer;
    sourceContractId: string;
    sourceOfferVersion: string;
    sourcePayment: ExternalReference<'payment'>;
    sourcePaidFrom: Date;
    quoteExpiresAt: Date;
    taxMinor: number;
    nextCheckAt?: Date;
    draft?: UpgradeInvoiceDraft;
    payment?: ExternalReference<'payment'>;
    refund?: ExternalReference<'refund'>;
    url?: string;
    hostedExpiresAt?: string;
    cancelRequested?: true;
    voidedAsDraft?: true;
    resultReview?: true;
}

export function immediateUpgradeInProgress(upgrade: ImmediateUpgradeRecord | undefined): boolean {
    return Boolean(upgrade && !['quoted', 'applied', 'canceled'].includes(upgrade.phase));
}
