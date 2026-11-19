import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { getAuthSubjectFromSession, getUserFromRequest } from '@/lib/auth-utils';
import type { User } from '@/lib/db/types';
import { findUserByAuthSubject } from '@/lib/db/users';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { getMongoDb } from '@/lib/mongodb';
import { getPublicAppOrigin } from '@/lib/public-url';
import { isOriginAllowed } from '@/lib/rate-limit';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import type { ProviderPurchaseStatus } from '@/lib/billing/purchases';
import { BillingBusyError } from './account-lock';

const checkoutReturnUrls = {
    returnUrl: z.string().max(2048).optional(),
    successUrl: z.string().max(2048).optional(),
    cancelUrl: z.string().max(2048).optional(),
};
export const CheckoutBodySchema = z.strictObject({
    planKey: z.string().trim().min(1).max(100),
    catalogVersion: z.string().trim().min(1).max(200),
    replacementSubscription: z.literal(true).optional(),
    ...checkoutReturnUrls,
});

export interface CheckoutHttpDependencies {
    subject: (request: NextRequest) => Promise<string | null>;
    profile: typeof findUserByAuthSubject;
    database: typeof getMongoDb;
}
export const checkoutHttpDependencies: CheckoutHttpDependencies = {
    subject: async request => await getAuthSubjectFromSession() || await getUserFromRequest(request),
    profile: findUserByAuthSubject,
    database: getMongoDb,
};

type CheckoutURLs = { success: string; cancel: string };
type CheckoutReturnURLs = { returnUrl?: string; successUrl?: string; cancelUrl?: string };
export interface CheckoutHttpInput<Body> {
    subject: string;
    user: User;
    body: Body;
    urls: CheckoutURLs;
    database: CheckoutHttpDependencies['database'];
}
export type CheckoutDispatch<Body> = (input: CheckoutHttpInput<Body>) => Promise<ProviderPurchaseStatus | { url: string }>;

function resolveSafeReturnUrl(candidate: string | undefined, origin: string, fallbackPath: string): string {
    if (candidate) {
        try {
            const parsed = new URL(candidate, origin);
            if (parsed.origin === origin) return parsed.toString();
        } catch { /* Use the app-owned fallback for an invalid URL. */ }
    }
    return new URL(fallbackPath, origin).toString();
}

/** Both entry points use the same authentication and redirect checks before dispatching a purchase. */
export async function respondToCheckout<Body extends CheckoutReturnURLs>(req: NextRequest, schema: z.ZodType<Body>, dispatch: CheckoutDispatch<Body>,
    dependencies = checkoutHttpDependencies, exposeLegacyError = false) {
    if (!env.NEXT_PUBLIC_ENABLE_BILLING) return NextResponse.json({ error: 'Billing is disabled on this instance.' }, { status: 403 });

    try {
        const origin = req.headers.get('origin');
        if (!origin || !isOriginAllowed(origin, new URL(env.NEXT_PUBLIC_APP_URL).origin)) {
            return NextResponse.json({ error: 'Invalid request origin.' }, { status: 403 });
        }
        const subject = await dependencies.subject(req);
        if (!subject) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        const parsed = schema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
        const user = await dependencies.profile(subject);
        if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });
        const { returnUrl, successUrl, cancelUrl } = parsed.data;
        const appOrigin = getPublicAppOrigin(req);
        const urls = {
            success: resolveSafeReturnUrl(successUrl || returnUrl, appOrigin, '/settings?tab=billing&success=true'),
            cancel: resolveSafeReturnUrl(cancelUrl || returnUrl, appOrigin, '/settings?tab=billing&canceled=true'),
        };
        const result = await dispatch({ subject, user, body: parsed.data, urls, database: () => dependencies.database() });
        return NextResponse.json(result, { status: result.url ? 200 : 202 });
    } catch (error) {
        if (error instanceof BillingBusyError) return NextResponse.json({ error: error.message }, { status: 409 });
        if (error instanceof PaymentProviderError) {
            return NextResponse.json({ error: error.message }, { status: error.code === 'unsupported' ? 409 : error.code === 'invalid_request' ? 400 : 503 });
        }
        logger.error('Checkout failed', error);
        return NextResponse.json({ error: exposeLegacyError && error instanceof Error ? error.message : 'Could not start checkout. Please try again.' }, { status: 500 });
    }
}
