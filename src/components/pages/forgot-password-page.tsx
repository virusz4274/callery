'use client';

import { ActionLink } from '@/components/action-link';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button, Input, Label, Spinner, TextField } from '@heroui/react';
import { AuthShell } from '@/components/auth/auth-shell';
import { useAuthActions, useUser } from '@/lib/auth/client';
import { useToast } from '@/components/toast-provider';
import { buildAuthPageHref, resolvePostAuthRedirect } from '@/lib/auth-redirect';

export function ForgotPasswordPage() {
  const { toast } = useToast();
  const auth = useAuthActions();
  const { user, isUserLoading } = useUser();
  const router = useRouter();
  const searchParams = useSearchParams();
  const redirectParam = searchParams.get('redirect');
  const loginHref = buildAuthPageHref('/login', redirectParam);
  const postAuthPath = resolvePostAuthRedirect(redirectParam);

  const [email, setEmail] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [requestedEmail, setRequestedEmail] = useState<string | null>(null);

  useEffect(() => {
    if (user) {
      router.push(postAuthPath);
    }
  }, [postAuthPath, router, user]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const address = email.trim();
    setIsSubmitting(true);

    try {
      await auth.requestPasswordReset(address, postAuthPath);
      setRequestedEmail(address);
    } catch (error) {
      toast({ title: 'Reset Failed', description: error instanceof Error ? error.message : 'Failed to send reset email', status: 'danger' });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isUserLoading || user) {
    return (
      <div className="flex min-h-dvh items-center justify-center p-6">
        <Spinner size="lg" />
      </div>
    );
  }

  return (
    <AuthShell

      title="Reset your password"
      description="Enter your email to request a reset link."
      footer={
        <p className="text-sm text-default-500">
          Remembered it?{' '}
          <Link href={loginHref} className="font-semibold text-primary transition-colors hover:text-primary/80">
            Back to sign in
          </Link>
        </p>
      }
    >
      {!auth.passwordResetEnabled ? (
        <div className="space-y-4">
          <p className="text-sm text-default-600">Password recovery is unavailable on this instance. Contact its administrator.</p>
        </div>
      ) : requestedEmail ? (
        <div className="space-y-4">
          <div className="rounded-xl border border-success/20 bg-success/10 px-5 py-4">
            <p className="text-sm font-medium text-foreground">
              If an account exists for <span className="break-words font-semibold">{requestedEmail}</span>, check your inbox for a reset link.
            </p>
            <p className="mt-2 text-sm text-default-500">
              If it doesn’t arrive within a few minutes, check spam or try again.
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <ActionLink href={loginHref} variant="primary" className="h-12 w-full font-medium">
                Back to Sign In
              </ActionLink>
            <Button
              variant="ghost"
              className="h-12 rounded-full border border-default-200 bg-background/60"
              onPress={() => setRequestedEmail(null)}
            >
              Try again
            </Button>
          </div>
        </div>
      ) : (
        <form className="space-y-5" onSubmit={handleSubmit}>
          <TextField value={email} onChange={setEmail} isDisabled={isSubmitting} isRequired className="gap-2">
            <Label className="text-sm font-medium text-default-600">Email</Label>
            <Input
              type="email"
              autoComplete="email"
              inputMode="email"
              placeholder="you@company.com"
              className="bg-default-50/60"
            />
          </TextField>

          <Button
            type="submit"
            variant="primary"
            className="h-12 w-full rounded-lg font-medium"
            isDisabled={isSubmitting || !email.trim()}
            isPending={isSubmitting}
          >
            {isSubmitting ? <Spinner color="current" size="sm" /> : 'Send Reset Link'}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
