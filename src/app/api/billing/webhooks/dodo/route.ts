import { billingEnabled } from '@/lib/config';
import { getMongoDb } from '@/lib/mongodb';
import { createDodoSettlementAdapter } from '@/lib/billing-runtime/provider-resolver';
import { dodoConnectionRequested } from '@/lib/billing-runtime/dodo-settings';
import { acceptProviderEvent } from '@/lib/billing/provider-events';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { wakeMaintenance } from '@/lib/integrations/dispatch-wake';

export const runtime = 'nodejs';
const MAX_BODY_BYTES = 256 * 1024;

async function rawBody(request: Request) {
    if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return null;
    const reader = request.body?.getReader();
    if (!reader) return new Uint8Array();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        for (;;) {
            const item = await reader.read();
            if (item.done) break;
            length += item.value.byteLength;
            if (length > MAX_BODY_BYTES) {
                await reader.cancel();
                return null;
            }
            chunks.push(item.value);
        }
    } finally { reader.releaseLock(); }
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return body;
}

export async function POST(request: Request) {
    if (!billingEnabled() || !dodoConnectionRequested()) return new Response(null, { status: 404 });
    try {
        const adapter = createDodoSettlementAdapter();
        const body = await rawBody(request);
        if (!body) return new Response(null, { status: 413 });
        await acceptProviderEvent({ body, headers: request.headers }, { db: await getMongoDb(), adapter });
        wakeMaintenance('payment-events');
        return new Response(null, { status: 204 });
    } catch (error) {
        if (error instanceof PaymentProviderError && error.code === 'invalid_webhook') return new Response(null, { status: 401 });
        return new Response(null, { status: 503 });
    }
}
