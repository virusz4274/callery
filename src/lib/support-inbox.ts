import type { SupportMessageDocument, SupportMessageDeliveryStatus } from './db/support-messages';

export const SUPPORT_STATUS_LABELS: Record<SupportMessageDeliveryStatus, string> = {
    pending: 'Queued', sending: 'Sending', sent: 'Sent', failed: 'Failed', skipped: 'Email disabled', needs_review: 'Needs review',
};
const REASONS: Record<string, string> = {
    temporary_rejection: 'The email provider temporarily rejected delivery.',
    permanent_rejection: 'The email provider rejected delivery. Check its configuration before retrying.',
    delivery_unknown: 'The previous email may have been delivered. Review before retrying.',
    configuration_changed: 'Email settings changed. Review the recipient and queue delivery again.',
    delivery_limit_reached: 'The delivery attempt or time limit was reached.',
};
export type SupportInboxItem = {
    id: string; name: string; email: string; subject: string; createdAt: string;
    status: SupportMessageDeliveryStatus; label: string; attempts: number; nextAttemptAt: string | null;
    generation: string | null; recipient: string | null; reason: string | null; canRetry: boolean; duplicateWarning: boolean;
};

export function supportInboxItem(message: SupportMessageDocument): SupportInboxItem {
    const legacy = message.delivery?.version !== 1;
    const uncertainLegacy = legacy && ['pending', 'sending', 'failed'].includes(message.deliveryStatus);
    return { id: message._id.toString(), name: message.name, email: message.email, subject: message.subject,
        createdAt: message.createdAt.toISOString(), status: message.deliveryStatus,
        label: uncertainLegacy ? 'Delivery unconfirmed' : SUPPORT_STATUS_LABELS[message.deliveryStatus], attempts: message.deliveryAttempts,
        nextAttemptAt: message.nextAttemptAt?.toISOString() || null, generation: message.delivery?.generation || null,
        recipient: message.delivery?.to || null, reason: uncertainLegacy ? 'This earlier request is saved. Its email delivery has not been confirmed.'
            : message.lastDeliveryError ? REASONS[message.lastDeliveryError] || 'Delivery requires review.' : null,
        canRetry: message.deliveryStatus !== 'sent' && (legacy || !['pending', 'sending'].includes(message.deliveryStatus)),
        duplicateWarning: uncertainLegacy || message.deliveryStatus === 'needs_review' };
}
