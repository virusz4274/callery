import { NextRequest, NextResponse } from 'next/server';
import { getAuthSubjectFromSession, getUserFromRequest } from '@/lib/auth-utils';
import { findUserByAuthSubject } from '@/lib/db/users';
import { env } from '@/lib/env';
import { getMongoDb } from '@/lib/mongodb';
import { logger } from '@/lib/logger';
import { billingErrorResponse } from '@/lib/billing-runtime/http';
import { requireLegacyStripeAccount } from '@/lib/billing-runtime/provider-selection';
import { collectBillingHistory, listCustomerPaymentHistory } from '@/lib/billing-runtime/customer-history';
import { resolveSettlementAdapter } from '@/lib/billing-runtime/provider-resolver';
import { PaymentProviderError } from '@/lib/billing/providers/contract';

async function getInvoices(req: NextRequest, legacy: boolean) {
    const headers = { 'Cache-Control': 'private, no-store' };
    if (!env.NEXT_PUBLIC_ENABLE_BILLING) {
        return NextResponse.json({ error: 'Billing is disabled on this instance.' }, { status: 403, headers });
    }

    try {
        let uid = await getAuthSubjectFromSession();
        if (!uid) {
            uid = await getUserFromRequest(req);
        }

        if (!uid) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
        }

        const user = await findUserByAuthSubject(uid);
        if (!user) {
            return NextResponse.json({ error: 'User not found' }, { status: 404, headers });
        }
        if (legacy) requireLegacyStripeAccount(user);

        const requestedLimit = Number(req.nextUrl.searchParams.get('limit') || '12');
        const limit = Number.isSafeInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 50) : 12;
        if (user.localBilling) {
            if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending) {
                return NextResponse.json({ error: 'Account unavailable.' }, { status: 403, headers });
            }
            const page = Number(req.nextUrl.searchParams.get('page') ?? '0');
            if (!Number.isSafeInteger(page) || page < 0 || page > 1_000) return NextResponse.json({ error: 'Choose a valid billing history page.' }, { status: 400, headers });
            const customer = user.localBilling.customer;
            const archive = user.billingMigration?.state === 'applied'
                ? import('@/lib/billing-runtime/stripe-customer-history').then(module => module.createArchivedStripeHistory(user, getMongoDb))
                : undefined;
            const archiveCursor = req.nextUrl.searchParams.get('archiveCursor') ?? undefined;
            const archiveTopupCursor = req.nextUrl.searchParams.get('archiveTopupCursor') ?? undefined;
            const pageSize = Math.min(limit, 12);
            const history = await collectBillingHistory(
                async () => listCustomerPaymentHistory(await resolveSettlementAdapter(customer), customer, pageSize, page),
                archive ? async () => (await archive).invoices(pageSize, archiveCursor) : undefined,
                archive ? async () => (await archive).topups(pageSize, archiveTopupCursor) : undefined,
            );
            return NextResponse.json(history, { headers, status: history.unavailable && !history.archived ? 503 : 200 });
        }
        if (!user.stripeCustomerId) return NextResponse.json({ invoices: [] }, { headers });

        const { listLegacyStripeInvoices } = await import('@/lib/billing-runtime/stripe-customer-history');
        return NextResponse.json({ invoices: await listLegacyStripeInvoices(user.stripeCustomerId, limit, legacy) }, { headers });
    } catch (error) {
        if (error instanceof PaymentProviderError) {
            const response = billingErrorResponse(error);
            response.headers.set('Cache-Control', headers['Cache-Control']);
            return response;
        }
        logger.error('Billing history fetch error:', error);
        return NextResponse.json(
            { error: legacy && error instanceof Error ? error.message : 'Could not load billing history.' },
            { status: 500, headers }
        );
    }
}

export const GET = (req: NextRequest) => getInvoices(req, false);
export const legacyGET = (req: NextRequest) => getInvoices(req, true);
