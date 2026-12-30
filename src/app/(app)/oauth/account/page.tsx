import { redirect } from 'next/navigation';
import { OAuthSignInAgain } from '@/components/oauth/sign-in-again';
import { AccountControls } from '@/components/oauth/account-controls';
import { buildLoginRedirectHref } from '@/lib/auth-redirect';
import { currentBrowserAccount } from '@/lib/auth/browser-account';

export const metadata = { title: 'Manage your account | Callery', robots: { index: false, follow: false }, referrer: 'no-referrer' as const };

export default async function AccountPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
    const { account, section } = await searchParams;
    if (typeof account !== 'string' || !/^[a-f0-9]{24}$/.test(account) ||
        (section !== 'close' && section !== 'integrations' && section !== 'password')) {
        return <p className="mx-auto max-w-xl px-5 py-12">Return to the app and open the account action again.</p>;
    }
    const returnPath = '/oauth/account?' + new URLSearchParams({ account, section });
    const loginUrl = buildLoginRedirectHref(returnPath);
    const current = await currentBrowserAccount();
    if (!current) redirect(loginUrl);
    if (current.id !== account) return <OAuthSignInAgain loginUrl={loginUrl} accountMismatch />;
    return <AccountControls key={current.subject} subject={current.subject} isAdmin={current.isAdmin} section={section} returnPath={returnPath} />;
}
