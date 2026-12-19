// Better Auth verification and recovery share the configured email service.

export interface SendEmailInput {
    to: string;
    subject: string;
    html: string;
}

export interface IEmailService {
    readonly provider: 'resend' | 'smtp';
    send(input: SendEmailInput): Promise<void>;
}

/** A provider refusal is safe to retry. A missing response can mean the email already arrived. */
export class EmailRejectedError extends Error {}

export function definiteEmailRejection(error: unknown) {
    if (error instanceof EmailRejectedError) return true;
    const smtp = error as { responseCode?: number; code?: string; command?: string } | null;
    return Boolean(smtp?.responseCode && smtp.responseCode >= 400 && smtp.responseCode < 600)
        || ['ECONNREFUSED', 'EDNS', 'EAUTH'].includes(smtp?.code ?? '') || smtp?.command === 'CONN';
}
