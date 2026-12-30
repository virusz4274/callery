import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import { useToast } from '@/components/toast-provider';
import { useAuthActions } from '@/lib/auth/client';
import { authClient } from '@/lib/auth/auth-client';
import type { AppUser } from '@/lib/auth/types';
import { useSettingsForm } from './use-settings-form';
import { passwordFormSchema } from './use-settings-page-utils';

export function usePasswordSettings(user: AppUser | null) {
    const { toast } = useToast();
    const auth = useAuthActions();
    const [isSavingPassword, setSavingPassword] = useState(false);
    const { form: passwordForm } = useSettingsForm<z.infer<typeof passwordFormSchema>>(user?.id, {
        currentPassword: '', newPassword: '', confirmPassword: '',
    }, {
        resolver: zodResolver(passwordFormSchema),
    });
    const passwordSubject = useRef(user?.id);
    useEffect(() => { passwordSubject.current = user?.id; }, [user?.id]);

    const handleChangePassword = async (values: z.infer<typeof passwordFormSchema>) => {
        if (!user || !user.email || isSavingPassword) {
            return;
        }
        const subject = user.id;
        setSavingPassword(true);
        try {
            const session = await authClient.getSession();
            if (session.data?.user.id !== subject) throw new Error('The signed-in account changed. Reload before continuing.');
            await auth.changePassword(values.currentPassword, values.newPassword);
            if (passwordSubject.current !== subject) return;
            toast({ title: 'Password Changed', description: 'Please log in again.', status: 'success' });
            setTimeout(async () => {
                if (passwordSubject.current !== subject) return;
                const session = await authClient.getSession();
                if (session.data?.user.id === subject) await auth.signOut();
            }, 3000);
        } catch (error: unknown) {
            if (passwordSubject.current !== subject) return;
            const message = error instanceof Error ? error.message : 'Password change failed.';
            toast({ title: 'Password Change Failed', description: message, status: 'danger' });
        } finally {
            setSavingPassword(false);
            if (passwordSubject.current === subject) passwordForm.reset(undefined, { keepDirtyValues: false });
        }
    };

    return { passwordForm, isSavingPassword, handleChangePassword };
}
