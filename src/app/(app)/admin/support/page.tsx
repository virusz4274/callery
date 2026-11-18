import { connection } from 'next/server';
import { redirect } from 'next/navigation';
import { getCurrentAdmin } from '@/lib/admin-auth';
import { publicSitePolicy } from '@/lib/public-site-policy';
import { getSupportMessages } from '@/app/actions/admin-support';
import { AdminPageShell } from '@/components/admin/admin-page-shell';
import { SupportInbox } from '@/components/admin/support-inbox';

export default async function SupportInboxPage({ searchParams }: { searchParams: Promise<{ page?: string; status?: string }> }) {
    if (!await getCurrentAdmin() || !publicSitePolicy().managedEnabled) redirect('/');
    await connection();
    const params = await searchParams;
    let data: Awaited<ReturnType<typeof getSupportMessages>> | null = null;
    try { data = await getSupportMessages({ page: Number(params.page) || 1, status: params.status || 'all' }); } catch { /* Preserve a retry surface. */ }
    return <AdminPageShell eyebrow="Support" title="Support requests" description="Read saved requests and review email delivery. Earlier requests are sent again only when you queue them here.">
        <SupportInbox data={data} status={params.status || 'all'} />
    </AdminPageShell>;
}
