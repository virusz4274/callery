'use client';

import { Spinner } from '@heroui/react';
import { SWRConfig } from 'swr';
import { useUser } from '@/lib/auth/client';
import type { AppUser } from '@/lib/auth/types';
import { usePasswordSettings } from '@/hooks/settings/use-password-settings';
import { PasswordSettings } from '@/components/settings/profile-settings';
import { IntegrationSettings } from '@/components/settings/integration-settings';
import { AccountClosureSettings } from '@/components/settings/account-closure-settings';

function PasswordControl({ user }: { user: AppUser }) {
    const { passwordForm, isSavingPassword, handleChangePassword } = usePasswordSettings(user);
    return user.canChangePassword
        ? <PasswordSettings passwordForm={passwordForm} isPasswordSaving={isSavingPassword} onChangePassword={handleChangePassword} />
        : <p className="text-muted">Changing a password here requires an email and password sign-in. For Google accounts, manage your password with Google.</p>;
}

export function AccountControls({ subject, isAdmin, section, returnPath }: {
    subject: string; isAdmin: boolean; section: 'password' | 'close' | 'integrations'; returnPath: string;
}) {
    const { user, isUserLoading } = useUser();
    if (isUserLoading) return <div className="mx-auto py-12"><Spinner aria-label="Checking account" /></div>;
    if (!user || user.id !== subject) return <p className="mx-auto max-w-xl px-5 py-12">Your browser session changed. Return to Callery on your phone to continue.</p>;
    return <div className="mx-auto w-full max-w-2xl space-y-6 px-4 py-8 sm:py-12">
        <header className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">{section === 'integrations' ? 'Integrations' : 'Account security'}</h1>
            <p className="break-words text-sm text-muted">Signed in as {user.email}</p>
        </header>
        {section === 'integrations' && <SWRConfig value={{ provider: () => new Map() }}>
            <IntegrationSettings isAdmin={isAdmin} expectedSubject={subject} />
        </SWRConfig>}
        {section === 'password' && <PasswordControl user={user} />}
        {section === 'close' && <AccountClosureSettings user={user} mobileReturn={returnPath} />}
        <p className="text-sm text-muted">When you’re done, close this tab to return to Callery.</p>
    </div>;
}
