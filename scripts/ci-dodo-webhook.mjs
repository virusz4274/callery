import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { dodoFixture } from './dodo-acceptance-transport.mjs';

/** Sign the exact fixture request bytes used by the isolated HTTP driver. */
export function dodoFixtureWebhook(request, eventId, type, data) {
  const key = process.env.DODO_PAYMENTS_WEBHOOK_KEY;
  assert.ok(process.env.DODO_PAYMENTS_API_KEY === dodoFixture.apiKey && key, 'Use the synthetic Dodo webhook configuration.');
  const secret = Buffer.from(key.replace(/^whsec_/, ''), 'base64');
  assert.ok(secret.length > 0);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const event = { business_id: dodoFixture.businessId, timestamp: new Date(+timestamp * 1000).toISOString(),
    type, data: { ...data, brand_id: dodoFixture.brandId } };
  const raw = JSON.stringify(event, null, 2) + '\n';
  const send = (body = raw, signedBytes = body) => request('/api/billing/webhooks/dodo', undefined, undefined, {
    method: 'POST', body, headers: { 'content-type': 'application/json', 'webhook-id': eventId, 'webhook-timestamp': timestamp,
      'webhook-signature': 'v1,' + createHmac('sha256', secret).update(`${eventId}.${timestamp}.`).update(signedBytes).digest('base64') },
  });
  return { event, raw, send };
}
