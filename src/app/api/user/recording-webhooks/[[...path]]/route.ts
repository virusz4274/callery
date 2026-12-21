import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getUserFromRequest } from '@/lib/auth-utils';
import { ApiError } from '@/lib/integrations/contracts';
import { apiHandler, apiResponse, jsonBody } from '@/lib/integrations/http';
import {
    createSessionRecordingWebhook, deleteOwnerRecordingWebhook, listSessionRecordingWebhooks,
    testSessionRecordingWebhook, webhookEndpointSchema,
} from '@/lib/integrations/recording-webhooks';
import { getConfiguredPublicAppOrigin } from '@/lib/public-url';
import { consumeRateLimit, isOriginAllowed } from '@/lib/rate-limit';

const registrationSchema = webhookEndpointSchema.extend({ tokenId: z.uuid() });
type Context = { params: Promise<{ path?: string[] }> };

async function dispatch(request: NextRequest, context: Context) {
    return apiHandler(async requestId => {
        if (!isOriginAllowed(request.headers.get('origin'), getConfiguredPublicAppOrigin())) {
            throw new ApiError(403, 'forbidden', 'Invalid request origin.');
        }
        const hasCredentials = request.headers.has('cookie') || request.headers.has('authorization');
        const owner = hasCredentials ? await getUserFromRequest(request) : null;
        if (!owner) throw new ApiError(401, 'unauthorized', 'Sign in to manage recording webhooks.');
        const rate = await consumeRateLimit({ key: `api:recording-webhooks:${owner}`, limit: 30, windowMs: 60_000 });
        if (!rate.allowed) throw new ApiError(429, 'rate_limited', 'Too many webhook operations.', 60);

        const path = (await context.params).path ?? [];
        if (!path.length && request.method === 'GET') return apiResponse(await listSessionRecordingWebhooks(owner), 200, requestId);
        if (!path.length && request.method === 'POST') {
            const input = await jsonBody(request, registrationSchema);
            return apiResponse(await createSessionRecordingWebhook(owner, input), 201, requestId);
        }
        if (path.length === 1 && request.method === 'DELETE') {
            return apiResponse(await deleteOwnerRecordingWebhook(owner, path[0]), 200, requestId);
        }
        if (path.length === 2 && path[1] === 'test' && request.method === 'POST') {
            if (request.body) await jsonBody(request, z.object({}).strict());
            const tests = await consumeRateLimit({ key: `api:recording-webhook-tests:${owner}`, limit: 5, windowMs: 60_000 });
            if (!tests.allowed) throw new ApiError(429, 'rate_limited', 'Too many test deliveries. Try again in a minute.', 60);
            return apiResponse(await testSessionRecordingWebhook(owner, path[0]), 200, requestId);
        }
        throw new ApiError(404, 'not_found', 'Webhook endpoint not found.');
    });
}

export const GET = dispatch;
export const POST = dispatch;
export const DELETE = dispatch;
