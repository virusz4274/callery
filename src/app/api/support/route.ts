import { NextRequest, NextResponse, after } from 'next/server';
import { z } from 'zod';
import { getAuthSubjectFromSession, getUserFromRequest } from '@/lib/auth-utils';
import {
    consumeRateLimit,
    getClientIpFromRequest,
    isOriginAllowed,
} from '@/lib/rate-limit';
import { getPublicAppOrigin } from '@/lib/public-url';
import { processSupportMessages, saveSupportMessage } from '@/lib/support-message-queue';
import { logger } from '@/lib/logger';
import { publicSitePolicy } from '@/lib/public-site-policy';

const supportMessageSchema = z.object({
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().email().max(200),
    subject: z.string().trim().min(3).max(200),
    message: z.string().trim().min(10).max(5000),
    // Honeypot: must be present and empty. Bots either omit the field or fill it.
    companyWebsite: z.string().max(0),
});

export async function POST(request: NextRequest) {
    const policy = publicSitePolicy();
    if (!policy.managedEnabled) {
        return NextResponse.json(
            { error: 'Support requests for self-hosted instances belong on GitHub Issues.', supportUrl: policy.supportHref },
            { status: 403 },
        );
    }
    try {
        const allowedOrigin = getPublicAppOrigin(request);
        const requestOrigin = request.headers.get('origin');
        if (!isOriginAllowed(requestOrigin, allowedOrigin)) {
            return NextResponse.json(
                { error: 'Origin not allowed' },
                { status: 403 }
            );
        }

        const body = await request.json();
        const parsed = supportMessageSchema.safeParse(body);

        if (!parsed.success) {
            return NextResponse.json(
                {
                    error: 'Invalid request payload',
                    fieldErrors: parsed.error.flatten().fieldErrors,
                },
                { status: 400 }
            );
        }

        let authSubject = await getUserFromRequest(request);
        if (!authSubject) {
            authSubject = await getAuthSubjectFromSession();
        }

        const ipAddress = getClientIpFromRequest(request);
        const rateLimit = await consumeRateLimit({
            key: `support:${ipAddress}`,
            limit: 5,
            windowMs: 15 * 60 * 1000,
        });

        if (!rateLimit.allowed) {
            const retryAfterSeconds = Math.max(
                1,
                Math.ceil((rateLimit.resetAt.getTime() - Date.now()) / 1000)
            );

            return NextResponse.json(
                { error: 'Too many support requests. Please wait a few minutes and try again.' },
                {
                    status: 429,
                    headers: {
                        'Retry-After': retryAfterSeconds.toString(),
                    },
                }
            );
        }

        const { companyWebsite, ...messageData } = parsed.data;
        void companyWebsite;

        const doc = await saveSupportMessage({
            authSubject: authSubject || null,
            ...messageData,
            userAgent: request.headers.get('user-agent') || undefined,
            ipAddress,
        });

        if (doc.delivery) {
            after(async () => {
                try {
                    await processSupportMessages(1, {}, doc._id.toString());
                } catch {
                    logger.error('[Support API] Support delivery wake failed; request remains saved.');
                }
            });
        }

        return NextResponse.json(
            {
                success: true,
                id: doc._id.toString(),
            },
            {
                headers: {
                    'X-RateLimit-Remaining': rateLimit.remaining.toString(),
                },
            }
        );
    } catch (error) {
        logger.error('[Support API] Failed to create support request:', error);
        return NextResponse.json({ error: 'Failed to submit support request' }, { status: 500 });
    }
}
