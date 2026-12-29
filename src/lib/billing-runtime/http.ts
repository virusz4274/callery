import { NextRequest, NextResponse } from 'next/server';
import { billingEnabled, serverEnv } from '@/lib/config';
import { getAuthSubjectFromSession, getUserFromRequest } from '@/lib/auth-utils';
import { findUserByAuthSubject } from '@/lib/db/users';
import { isOriginAllowed } from '@/lib/rate-limit';
import { PostpaidUsageBlockedError } from '@/lib/billing/postpaid-usage';
import { BillingSyncPendingError } from '@/lib/billing/local-usage-errors';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { logger } from '@/lib/logger';
import { BillingBusyError } from './account-lock';

class BillingRequestError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
}

export async function requireBillingUser(req: NextRequest, mutation = true) {
    if (!billingEnabled()) throw new BillingRequestError('Billing is disabled on this instance.', 403);
    const origin = req.headers.get('origin');
    if (mutation && (!origin || !isOriginAllowed(origin, new URL(serverEnv.NEXT_PUBLIC_APP_URL).origin))) {
        throw new BillingRequestError('Invalid request origin.', 403);
    }
    const subject = await getAuthSubjectFromSession() || await getUserFromRequest(req);
    if (!subject) throw new BillingRequestError('Unauthorized', 401);
    const user = await findUserByAuthSubject(subject);
    if (!user || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending) throw new BillingRequestError('Account unavailable.', 403);
    return user;
}

export function billingErrorResponse(error: unknown) {
    if (error instanceof PostpaidUsageBlockedError) return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    if (error instanceof BillingSyncPendingError) return NextResponse.json({ error: error.message, code: error.code, retryable: true }, { status: 409 });
    if (error instanceof BillingRequestError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof BillingBusyError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof PaymentProviderError) return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.code === 'unsupported' ? 409 : error.code === 'invalid_request' ? 400 : 503 },
    );
    logger.error('Billing request could not be completed', error);
    return NextResponse.json({ error: 'Billing could not be updated. The request is retained for recovery; please retry shortly.' }, { status: 503 });
}
