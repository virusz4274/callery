'use client';

import { Button } from '@heroui/react';
import { useState } from 'react';
import { useAuthActions } from '@/lib/auth/client';

export function ResendVerification({ email, redirect }: { email: string; redirect: string }) {
    const auth = useAuthActions();
    const [status, setStatus] = useState<'idle' | 'sending' | 'requested' | 'failed'>('idle');
    if (!auth.emailVerificationRequired) return null;

    async function resend() {
        setStatus('sending');
        try {
            await auth.sendVerificationEmail(email.trim(), redirect);
            setStatus('requested');
        } catch {
            setStatus('failed');
        }
    }

    return (
        <div className="space-y-2">
            <Button type="button" variant="secondary" className="min-h-11 w-full"
                isDisabled={!email.trim() || status === 'sending'} isPending={status === 'sending'} onPress={resend}>
                Resend verification email
            </Button>
            {status === 'requested' && <p role="status" className="text-sm">If your account needs verification, check your inbox for a new link. If nothing arrives, check spam, then try again or contact your administrator.</p>}
            {status === 'failed' && <p role="alert" className="text-sm text-danger">Could not request a new link. Check your email address and try again in a few minutes.</p>}
        </div>
    );
}
