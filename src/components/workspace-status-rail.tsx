'use client';

import { ActionLink } from '@/components/action-link';
import React from 'react';
import type { AppUser as User } from '@/lib/auth/types';
import type { UserResponse, AnnouncementResponse } from '@/lib/db/types';
import { Button, Spinner, Surface } from '@heroui/react';
import { AlertCircle, Bell, CreditCard, MailWarning, X } from 'lucide-react';
import { getActiveAnnouncements } from '@/app/actions/admin-announcements';
import { isFreeTrialPlanKey } from '@/lib/plans';
import { publicEnv } from '@/lib/public-env';

type WorkspaceStatusRailProps = {
    user: User | null;
    userProfile: UserResponse | null;
    onResendVerification: () => Promise<void>;
};

type StatusItem = {
    id: string;
    title: string;
    description: string;
    tone: 'danger' | 'warning' | 'accent';
    actionLabel?: string;
    actionHref?: string;
    action?: () => Promise<void> | void;
    icon: typeof MailWarning;
};

export function WorkspaceStatusRail(props: WorkspaceStatusRailProps) {
    const owner = props.user?.id ?? props.userProfile?.id;
    if (!owner) return null;
    // Account changes and cleared billing warnings reset transient dismissals.
    const status = props.userProfile?.billingStatus;
    const episode = status?.needsAttention ? status.attentionSince ?? 'attention' : 'ok';
    return <AccountStatusRail key={`${owner}:${episode}`} storageKey={`callery:workspace-status:${owner}`} {...props} />;
}

function AccountStatusRail({ user, userProfile, onResendVerification, storageKey }: WorkspaceStatusRailProps & { storageKey: string }) {
    const [announcements, setAnnouncements] = React.useState<AnnouncementResponse[]>([]);
    const [dismissedIds, setDismissedIds] = React.useState<Set<string>>(new Set());
    const [pendingActionId, setPendingActionId] = React.useState<string | null>(null);

    React.useEffect(() => {
        try {
            const parsed: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? '[]');
            if (Array.isArray(parsed) && parsed.every(id => typeof id === 'string')) {
                // Browser storage hydration runs once after the server render.
                // eslint-disable-next-line react-hooks/set-state-in-effect
                setDismissedIds(new Set(parsed.filter(id => id.startsWith('announcement:'))));
            }
        } catch {
            // Dismissals still work for this page when storage is unavailable.
        }
    }, [storageKey]);

    React.useEffect(() => {
        let active = true;
        let loading = false;
        const refresh = async () => {
            if (loading || document.hidden) return;
            loading = true;
            try {
                const data = await getActiveAnnouncements();
                if (active) setAnnouncements(data);
            } catch {
                // Retry on the next refresh without losing existing notices.
            } finally { loading = false; }
        };
        void refresh();
        const timer = window.setInterval(refresh, 30_000);
        document.addEventListener('visibilitychange', refresh);
        return () => {
            active = false;
            window.clearInterval(timer);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, []);

    const dismiss = (id: string) => {
        const next = new Set(dismissedIds).add(id);
        setDismissedIds(next);
        if (id.startsWith('announcement:')) {
            const current = Array.from(next).filter(key => key.startsWith('announcement:')).slice(-100);
            try { window.localStorage.setItem(storageKey, JSON.stringify(current)); } catch { /* Page-only dismissal. */ }
        }
    };

    const items = React.useMemo<StatusItem[]>(() => {
        const nextItems: StatusItem[] = [];
        const isEmailPasswordProvider = user?.canChangePassword;

        if (user && !user.emailVerified && isEmailPasswordProvider) {
            nextItems.push({
                id: 'email-verification',
                title: 'Verify your email',
                description: 'Your account is still unverified.',
                tone: 'danger',
                actionLabel: 'Resend',
                action: onResendVerification,
                icon: MailWarning,
            });
        }

        if (publicEnv.NEXT_PUBLIC_ENABLE_BILLING && userProfile) {
            const isPastDue = userProfile.billingStatus?.paymentPastDue ?? false;
            const trialEndsAt = userProfile.trialEndsAt ? new Date(userProfile.trialEndsAt) : null;
            const isTrialExpired = isFreeTrialPlanKey(userProfile.planKey) &&
                trialEndsAt &&
                new Date() > trialEndsAt;

            if ((userProfile.billingStatus?.needsAttention ?? isPastDue) && !isTrialExpired) {
                nextItems.push({
                    id: isPastDue ? 'billing-past-due' : 'billing-attention',
                    title: isPastDue ? 'Payment failed' : 'Billing needs attention',
                    description: 'Resolve billing to start new uploads and transcription. Existing recordings remain available.',
                    tone: 'danger',
                    actionLabel: 'Open billing',
                    actionHref: '/settings?tab=billing',
                    icon: AlertCircle,
                });
            } else if (isTrialExpired) {
                nextItems.push({
                    id: 'billing-trial-expired',
                    title: 'Trial ended',
                    description: 'Upgrade to continue uploading and transcribing.',
                    tone: 'warning',
                    actionLabel: 'View plans',
                    actionHref: '/settings?tab=billing',
                    icon: CreditCard,
                });
            }
        }

        for (const announcement of announcements) {
            nextItems.push({
                id: `announcement:${announcement.id}:${announcement.updatedAt ?? announcement.createdAt}`,
                title: announcement.title,
                description: announcement.message,
                tone: announcement.type === 'alert'
                    ? 'danger'
                    : announcement.type === 'warning'
                        ? 'warning'
                        : 'accent',
                icon: Bell,
            });
        }

        return nextItems.filter((item) => !dismissedIds.has(item.id));
    }, [announcements, dismissedIds, onResendVerification, user, userProfile]);

    if (items.length === 0) {
        return null;
    }

    return (
        <div className="space-y-2">
            {items.map((item) => {
                const Icon = item.icon;
                const toneClasses =
                    item.tone === 'danger'
                        ? 'border-danger/20 bg-danger/5 text-danger'
                        : item.tone === 'warning'
                            ? 'border-warning/20 bg-warning/5 text-warning'
                            : 'border-accent/20 bg-accent/5 text-accent';

                return (
                    <Surface
                        key={item.id}
                        variant="default"
                        className={`rounded-xl border px-4 py-3 shadow-none ${toneClasses}`}
                    >
                        <div className="flex items-start gap-3">
                            <div className="mt-0.5 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-background/80">
                                <Icon className="h-4 w-4" />
                            </div>

                            <div className="min-w-0 flex-1 space-y-1">
                                <div className="text-sm font-semibold text-foreground">{item.title}</div>
                                <p className="line-clamp-2 text-sm text-default-600">{item.description}</p>
                            </div>

                            <div className="flex items-center gap-2">
                                {item.actionHref && item.actionLabel && (
                                    <ActionLink href={item.actionHref} size="sm" variant="ghost" className="font-medium">
                                            {item.actionLabel}
                                        </ActionLink>
                                )}
                                {item.action && item.actionLabel && (
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        className="rounded-full font-medium"
                                        isDisabled={pendingActionId === item.id}
                                        onPress={async () => {
                                            setPendingActionId(item.id);
                                            try {
                                                await item.action?.();
                                            } finally {
                                                setPendingActionId(null);
                                            }
                                        }}
                                    >
                                        {pendingActionId === item.id ? <Spinner size="sm" color="current" /> : null}
                                        {item.actionLabel}
                                    </Button>
                                )}
                                <Button
                                    isIconOnly
                                    size="sm"
                                    variant="ghost"
                                    className="rounded-full text-default-400"
                                    onPress={() => dismiss(item.id)}
                                    aria-label={`Dismiss ${item.title}`}
                                >
                                    <X className="h-4 w-4" />
                                </Button>
                            </div>
                        </div>
                    </Surface>
                );
            })}
        </div>
    );
}
