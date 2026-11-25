import type { ObjectId } from 'mongodb';

export type SupportMessageDeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped' | 'needs_review';

/** Non-secret, immutable email content for one explicitly queued delivery. */
export interface SupportDelivery {
    version: 1;
    generation: string;
    provider: 'resend' | 'smtp';
    to: string;
    from: string;
    subject: string;
    html: string;
    key: string;
    messageId: string;
    queuedAt: Date;
    firstSubmittedAt?: Date;
}

export interface SupportDeliveryHistory {
    generation?: string;
    status: SupportMessageDeliveryStatus;
    attempts: number;
    endedAt: Date;
    error?: string;
}

export interface SupportMessageDocument {
    _id: ObjectId;
    authSubject: string | null;
    name: string;
    email: string;
    subject: string;
    message: string;
    userAgent?: string;
    ipAddress?: string;
    deliveryStatus: SupportMessageDeliveryStatus;
    deliveryAttempts: number;
    lastDeliveryError?: string | null;
    emailedAt?: Date;
    createdAt: Date;
    delivery?: SupportDelivery;
    nextAttemptAt?: Date;
    leaseOwner?: string;
    leaseUntil?: Date;
    providerMessageId?: string;
    deliveryHistory?: SupportDeliveryHistory[];
}
