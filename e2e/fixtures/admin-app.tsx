import React from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from '../../src/components/theme-provider';
import { ToastProvider } from '../../src/components/toast-provider';
import AdminLayout from '../../src/app/(app)/admin/layout';
import { AdminPageShell } from '../../src/components/admin/admin-page-shell';
import { AdminDashboard } from '../../src/components/pages/admin/admin-dashboard';
import { UserManagementTable } from '../../src/components/admin/user-management-table';
import { UserDetailsPage } from '../../src/components/pages/admin/user-details-page';
import { PlansList } from '../../src/components/admin/plans-list';
import { LocalOffersPanel } from '../../src/components/admin/local-offers-panel';
import { AnnouncementsList } from '../../src/components/admin/announcements-list';
import { SettingsForm } from '../../src/components/admin/settings-form';
import { AuditLogsTable } from '../../src/components/admin/audit-logs-table';
import { SupportInbox } from '../../src/components/admin/support-inbox';
import { AdminPageRetry } from '../../src/components/admin/admin-feedback';
import { usePathname, useSearchParams } from './admin-router';
import { adminAnnouncements, adminOfferDraft, adminPlans, adminProfile, adminUsers } from './admin-data';
import '../../src/app/globals.css';
import { TeamSettingsForm } from '../../src/components/admin/team-settings-form';
import { TeamInvitationsPanel } from '../../src/components/admin/team-invitations-panel';
import { CompanyRecordings } from '../../src/components/admin/company-recordings';
import { companyRecording, teamAdministration, teamSettings } from './team-data';
import { BillingSettings } from '../../src/components/settings/billing-settings';
import { useBillingStatus } from '../../src/components/settings/billing/use-billing-status';
import { ExportDataCard } from '../../src/components/settings/data-settings/ExportDataCard';
import { useExportJob } from '../../src/hooks/settings/use-export-job';
import { useToast } from '../../src/components/toast-provider';
import type { BillingAccountStatus } from '../../src/lib/billing/public-types';
import { storagePackBilling } from './storage-packs';
import { MANAGED_LAUNCH_WEIGHTS } from '../../shared/managed-launch-pricing';
import { USAGE_TERMS } from '../../shared/postpaid-terms';

function PersonalExportFixture() {
    const { toast } = useToast();
    const exportId = useSearchParams().get('exportId') ?? undefined;
    const state = useExportJob(toast, undefined, exportId);
    return <ExportDataCard exportJob={state.exportJob} exportLoaded={state.exportLoaded}
        latestArchiveHref={exportId ? '/admin/export-personal-fixture' : undefined} isExportStarting={state.isExportStarting}
        onStartExport={state.handleStartExport} onRetryExport={state.handleRetryExport} />;
}

function TrialBillingFixture() {
    const billing = useBillingStatus(adminProfile.id, async () => {});
    return <BillingSettings userProfile={{
        ...adminProfile, planKey: 'free-trial', planName: 'Free Trial',
        billingStatus: { entitlement: 'trial', lifetimePurchased: false, hasPaidAccount: false, needsAttention: false, paymentPastDue: false },
    }} {...billing} />;
}

function StoragePacksFixture() {
    const [status, setStatus] = React.useState<BillingAccountStatus>(storagePackBilling);
    const refresh = async () => {
        const response = await fetch('/api/billing/status');
        if (response.ok) setStatus(await response.json());
    };
    return <BillingSettings userProfile={{
        ...adminProfile, planKey: 'standard', planName: 'Standard', storageAllocation: storagePackBilling.storageAddons.baseBytes,
        billingStatus: { entitlement: 'subscription', lifetimePurchased: false, hasPaidAccount: true, needsAttention: false, paymentPastDue: false },
    }} billingAccountStatus={status} refreshBillingStatus={refresh} />;
}

function AdminFixture() {
    const pathname = usePathname();
    const params = useSearchParams();
    const empty = params.has('empty');
    const team = params.has('team');
    const search = params.get('search') || '';
    const users = adminUsers.filter(user => `${user.name} ${user.email}`.toLowerCase().includes(search.toLowerCase()));
    const page = Number(params.get('page') || 1);
    let content: React.ReactNode;
    if (pathname === '/admin') content = <AdminDashboard stats={{ totalUsers: 25, totalRecordings: 42, totalStorageUsed: 1024 ** 3, totalTranscriptionUsed: 3600 }} orphanedCount={2} />;
    else if (pathname === '/admin/export-personal-fixture') content = <AdminPageShell eyebrow="" title="Export"><PersonalExportFixture /></AdminPageShell>;
    else if (pathname.startsWith('/admin/users/')) content = <UserDetailsPage user={adminUsers.find(user => pathname.endsWith(user.id)) || adminProfile} recordings={[]} />;
    else if (pathname === '/admin/users') content = <AdminPageShell eyebrow="" title={team ? 'Employees' : 'User management'}>{team && <TeamInvitationsPanel data={teamAdministration} />}<UserManagementTable teamMode={team} initialUsers={empty ? [] : users.slice((page - 1) * 10, page * 10)} totalUsers={empty ? 0 : users.length} currentPage={page} totalPages={Math.ceil(users.length / 10)} initialSearch={search} plans={adminPlans} /></AdminPageShell>;
    else if (pathname === '/admin/recordings') content = <AdminPageShell eyebrow="" title="Company recordings"><CompanyRecordings key={JSON.stringify([params.get('employeeId'), search, params.get('startDate'), params.get('endDate'), page])} administration={teamAdministration} data={{ recordings: [companyRecording], total: 26, page, totalPages: 2 }} /></AdminPageShell>;
    else if (pathname === '/admin/team-settings') content = <AdminPageShell eyebrow="" title="Company setup"><TeamSettingsForm initial={params.has('setup') ? undefined : teamSettings} providers={[]} /></AdminPageShell>;
    else if (pathname === '/admin/storage-packs-fixture') content = <AdminPageShell eyebrow="" title="Storage billing"><StoragePacksFixture /></AdminPageShell>;
    else if (pathname === '/admin/billing-plan-picker-fixture') content = <AdminPageShell eyebrow="" title="Trial billing"><TrialBillingFixture /></AdminPageShell>;
    else if (pathname === '/admin/billing-fixture') {
        const ready = params.get('usage') === 'ready';
        const unpaidMinor = ready ? 240 : USAGE_TERMS.lifetime.thresholdMinor;
        const usage = { transcription: true, storage: true, monthlyLimitMinor: 3500 };
        content = <AdminPageShell eyebrow="" title="Billing recovery"><BillingSettings userProfile={{
            ...adminProfile, planKey: 'lifetime', planName: 'Founder Lifetime Access', storageAllocation: 0, transcriptionAllocation: 0,
            billingSettings: { usage },
            billingStatus: { entitlement: 'lifetime', lifetimePurchased: true, hasPaidAccount: true,
                needsAttention: !ready, paymentPastDue: false },
        }} billingAccountStatus={{ paymentProvider: 'dodo', collection: 'ready',
            capabilities: { portal: true },
            postpaidOverage: { usage, thresholdMinor: USAGE_TERMS.lifetime.thresholdMinor, unpaidMinor,
                nextChargeMinor: unpaidMinor, nextChargeAt: '2099-04-01T00:00:00.000Z', baseMinor: 0, receipts: [],
                ...(ready ? {} : { issue: 'payment_failed', usageNeedsAttention: true, pendingMinor: unpaidMinor }) },
        }} /></AdminPageShell>;
    }
    else if (pathname === '/admin/dodo-products-fixture') content = <AdminPageShell eyebrow="" title="Plans and offers">
        <LocalOffersPanel review={{
            environment: 'test', reviewScope: 'fixture', activeId: null, source: JSON.stringify(adminOfferDraft),
            offers: [], storageAddons: [], founder: { mode: 'public', revision: null, pending: 0, canInvite: false, invitations: [] },
        }} />
    </AdminPageShell>;
    else if (pathname === '/admin/plans') content = <AdminPageShell eyebrow="" title="Plans and offers"><PlansList initialPlans={empty ? [] : adminPlans} /></AdminPageShell>;
    else if (pathname === '/admin/announcements') content = <AdminPageShell eyebrow="" title="Announcements"><AnnouncementsList announcements={empty ? [] : adminAnnouncements} /></AdminPageShell>;
    else if (pathname === '/admin/support') content = <AdminPageShell eyebrow="" title="Support requests"><SupportInbox status={params.get('status') || 'all'} data={params.has('fail') ? null : { messages: empty ? [] : [{
        id: '000000000000000000000002', name: 'Synthetic Support User', email: 'user@example.test', subject: 'Synthetic delivery question',
        createdAt: '2030-01-01T00:00:00Z', status: 'needs_review', label: 'Needs review', attempts: 1, nextAttemptAt: null,
        generation: '07826f60-3724-4cae-aacd-92067a33d58a', recipient: 'inbox@example.test',
        reason: 'The previous email may have been delivered.', canRetry: true, duplicateWarning: true,
    }], total: empty ? 0 : 1, page, totalPages: empty ? 0 : 1 }} /></AdminPageShell>;
    else if (pathname === '/admin/settings') {
        const managed = params.has('managed');
        const plans = managed ? adminPlans.map((plan, index) => index === 0 ? { ...plan, key: 'free-trial', name: 'Free Trial', isActive: true } : plan) : adminPlans;
        content = <AdminPageShell eyebrow="" title="System settings">{params.has('fail') ? <AdminPageRetry title="Could not load system settings" /> : <SettingsForm settings={{
            id: 'settings', transcriptionPolicyMode: managed ? 'managed' : 'self-hosted', allowSignups: true,
            maintenanceMode: false, defaultPlanId: plans[0].id,
            transcriptionMultipliers: managed ? MANAGED_LAUNCH_WEIGHTS : { soniox: 1, elevenlabs: 2, gemini: 3, openai_compat: 1 },
            updatedAt: adminProfile.createdAt,
        }} plans={plans} />}</AdminPageShell>;
    }
    else content = <AdminPageShell eyebrow="" title="Audit logs"><AuditLogsTable initialLogs={empty ? [] : [{ id: 'audit-1', adminEmail: adminProfile.email, adminId: adminProfile.id, action: 'USER_ROLE_UPDATE', targetType: 'USER', targetId: adminUsers[0].id, details: { role: 'admin', note: 'A long detail '.repeat(40) }, createdAt: adminProfile.createdAt }]} totalLogs={params.has('fail') ? null : empty ? 0 : 1} loadError={params.has('fail') ? 'Fixture audit outage' : null} currentPage={1} totalPages={1} initialActionFilter={params.get('action') || undefined} initialStartDate={params.get('startDate') || undefined} initialEndDate={params.get('endDate') || undefined} /></AdminPageShell>;
    return <ThemeProvider attribute="class" defaultTheme="light"><ToastProvider><div className="mx-auto max-w-[1600px] px-3 py-4 font-sans md:px-8 md:py-8"><AdminLayout>{content}</AdminLayout></div></ToastProvider></ThemeProvider>;
}
createRoot(document.getElementById('root')!).render(<AdminFixture />);
