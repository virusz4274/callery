import { Resend } from 'resend';
import { emailFrom, emailProvider, resendApiKey, smtpConfig } from './config';
import { env } from './env';
import { siteProfile } from './site-profile';
import type { SupportDelivery } from './db/support-messages';

export const SUPPORT_SEND_TIMEOUT_MS = 30_000;

/** Errors deliberately contain no provider response, credentials or message content. */
export class SupportDeliveryError extends Error {
    constructor(public readonly code: 'temporary_rejection' | 'permanent_rejection' | 'delivery_unknown' | 'configuration_changed',
        public readonly outcome: 'not_accepted' | 'unknown', public readonly retryable: boolean) {
        super(code);
    }
}

export function supportDeliveryConfiguration() {
    const provider = emailProvider();
    const to = siteProfile.supportEmail?.trim() || env.SUPPORT_EMAIL?.trim();
    if (provider === 'none' || !to) return null;
    return { provider, to, from: emailFrom() };
}

export function sameSupportConfiguration(delivery: SupportDelivery, current: ReturnType<typeof supportDeliveryConfiguration>): boolean {
    return !!current && current.provider === delivery.provider && current.to === delivery.to && current.from === delivery.from;
}

export function classifySmtpDeliveryError(error: unknown): SupportDeliveryError {
    const value = error as { code?: string; responseCode?: number; command?: string } | null;
    // A completed SMTP rejection is definite. Network failures during DATA may
    // happen after acceptance, so never infer rejection from a timeout alone.
    if (value?.responseCode && value.responseCode >= 400 && value.responseCode < 600) {
        return new SupportDeliveryError(value.responseCode < 500 ? 'temporary_rejection' : 'permanent_rejection', 'not_accepted', value.responseCode < 500);
    }
    if (['ECONNREFUSED', 'EDNS', 'EAUTH'].includes(value?.code || '') || value?.command === 'CONN') {
        const retryable = value?.code !== 'EAUTH';
        return new SupportDeliveryError(retryable ? 'temporary_rejection' : 'permanent_rejection', 'not_accepted', retryable);
    }
    return new SupportDeliveryError('delivery_unknown', 'unknown', false);
}

/** One submission only; the durable queue, not an SDK, owns retries. */
export async function deliverSupportEmail(delivery: SupportDelivery): Promise<{ id?: string }> {
    const signal = AbortSignal.timeout(SUPPORT_SEND_TIMEOUT_MS);
    if (delivery.provider === 'resend') {
        try {
            const { data, error } = await new Resend(resendApiKey()).emails.send({ from: delivery.from, to: delivery.to,
                subject: delivery.subject, html: delivery.html, headers: { 'Message-ID': delivery.messageId } },
            { idempotencyKey: delivery.key, signal });
            if (error) {
                const status = error.statusCode;
                if (status && status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429) {
                    throw new SupportDeliveryError('permanent_rejection', 'not_accepted', false);
                }
                if (status === 429) throw new SupportDeliveryError('temporary_rejection', 'not_accepted', true);
                throw new SupportDeliveryError('delivery_unknown', 'unknown', true);
            }
            if (!data?.id) throw new SupportDeliveryError('delivery_unknown', 'unknown', true);
            return { id: data.id };
        } catch (error) {
            if (error instanceof SupportDeliveryError) throw error;
            throw new SupportDeliveryError('delivery_unknown', 'unknown', true);
        }
    }
    try {
        const { createTransport } = await import('nodemailer');
        const { host, port, secure, user, pass } = smtpConfig();
        const transport = createTransport({ host, port, secure, connectionTimeout: 10_000, greetingTimeout: 10_000,
            socketTimeout: SUPPORT_SEND_TIMEOUT_MS, ...(user && pass ? { auth: { user, pass } } : {}) });
        // The installed Nodemailer SMTP transport honors this signal by closing
        // its active connection. A timeout therefore does not leave a live send.
        const input = { from: delivery.from, to: delivery.to, subject: delivery.subject, html: delivery.html,
            messageId: delivery.messageId, signal };
        const result = await transport.sendMail(input);
        if (!result.accepted?.length) throw new SupportDeliveryError('permanent_rejection', 'not_accepted', false);
        return { id: result.messageId };
    } catch (error) {
        if (error instanceof SupportDeliveryError) throw error;
        throw classifySmtpDeliveryError(error);
    }
}
