import { getCurrentAdmin, getUserById, getUserPayments, getUserRecordings } from '@/app/actions/admin';
import { UserDetailsPage } from '@/components/pages/admin/user-details-page';
import { notFound, redirect } from 'next/navigation';
import { getTeamSettings } from '@/lib/team-policy';
import { billingEnabled } from '@/lib/config';

export default async function UserPage({
    params,
}: {
    params: Promise<{ id: string }>;
}) {
    const admin = await getCurrentAdmin();
    if (!admin) {
        redirect('/');
    }

    const { id } = await params;
    const user = await getUserById(id);

    if (!user) {
        notFound();
    }

    const teamMode = (await getTeamSettings()).enabled;
    const [recordings, paymentHistory] = await Promise.all([
        getUserRecordings(id),
        !teamMode && billingEnabled() ? getUserPayments(id) : undefined,
    ]);

    return (
        <UserDetailsPage
            user={user}
            recordings={recordings}
            paymentHistory={paymentHistory}
            teamMode={teamMode}
        />
    );
}
