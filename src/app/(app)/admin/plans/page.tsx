import { redirect } from 'next/navigation';
import { getCurrentAdmin } from '@/app/actions/admin';
import { getPlans } from '@/app/actions/admin-plans';
import { PlansList } from '@/components/admin/plans-list';
import { AdminPageShell } from '@/components/admin/admin-page-shell';
import { getLocalOfferReview } from '@/app/actions/admin-local-offers';
import { LocalOffersPanel } from '@/components/admin/local-offers-panel';
import { FounderSalesPanel } from '@/components/admin/founder-sales-panel';

export default async function PlansPage() {
    const admin = await getCurrentAdmin();
    if (!admin) {
        redirect('/');
    }

    const [plans, localOffers] = await Promise.all([getPlans(), getLocalOfferReview()]);

    return (
        <AdminPageShell
            eyebrow="Billing and access"
            title="Plans and offers"

            stats={[
                {
                    label: 'Plans',
                    value: plans.length,
                    helper: 'Total plans currently configured',
                    iconName: 'CreditCard',
                },
                {
                    label: 'Default',
                    value: plans.find((plan) => plan.isDefault)?.name || 'None',
                    helper: 'Plan assigned to new signups by default',
                    iconName: 'ShieldCheck',
                },
            ]}
        >
            <div className="space-y-6">
                {localOffers && <>
                    <FounderSalesPanel review={localOffers} />
                    <LocalOffersPanel key={localOffers.reviewScope} review={localOffers} />
                </>}
                <PlansList initialPlans={plans} />
            </div>
        </AdminPageShell>
    );
}
