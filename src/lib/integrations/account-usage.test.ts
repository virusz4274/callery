import assert from 'node:assert/strict';
import test from 'node:test';
import type { User } from '@/lib/db/types';
import { contractFixture, userFixture } from '@/test/billing-fixtures';
import { accountUsage } from './account-usage';
import { TokenSchema } from './contracts';
import { availableOAuthScopes, personalOAuthScopes } from './oauth-state';
import { openApiDocument } from './openapi';
import { createApiToken, type ApiActor, type IntegrationPrincipal } from './tokens';

const now = new Date('2026-11-01T00:00:00Z');
function actor(user: User, scopes: IntegrationPrincipal['scopes'], kind: IntegrationPrincipal['kind'] = 'oauth'): ApiActor {
    return { user, principal: { owner: user.authSubject, kind, scopes, issuedAt: now, expiresAt: null,
        connectionId: 'test-connection', credentialId: 'test-credential' } };
}

test('usage is opt-in on managed instances for API keys and personal OAuth credentials', async () => {
    const user = userFixture();
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    assert.ok(!availableOAuthScopes().includes('account:usage'));
    assert.ok(!('plan' in openApiDocument().components.schemas.AccountCapabilities.properties));
    await assert.rejects(createApiToken(user.authSubject, { name: 'Test', scopes: ['account:usage'] }), /unavailable/);
    for (const kind of ['api-key', 'oauth'] as const) {
        assert.equal(accountUsage(actor(user, ['account:usage'], kind), now), undefined);
    }
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    assert.ok(availableOAuthScopes().includes('account:usage'));
    assert.deepEqual(personalOAuthScopes(['openid', 'offline_access', 'webhooks:manage', 'account:usage']), ['account:usage']);
    assert.ok(!TokenSchema.parse({ name: 'Test' }).scopes.includes('account:usage'));
    const contract = openApiDocument().components;
    assert.ok(contract.securitySchemes.oauth2.flows.authorizationCode.scopes['account:usage']);
    const plan = contract.schemas.AccountCapabilities.properties.plan!;
    for (const kind of ['api-key', 'oauth'] as const) {
        assert.equal(accountUsage(actor(user, ['recordings:read', 'recordings:upload'], kind), now), undefined);
        const result = accountUsage(actor(user, ['account:usage'], kind), now)!;
        assert.deepEqual(result, {
            name: 'Free Trial', status: 'trial', accessUntil: user.trialEndsAt!.toISOString(),
            transcriptionUsed: 60, transcriptionReserved: 0, transcriptionAllocation: 1000, storageAllowance: 1000,
        });
        assert.deepEqual(Object.keys(plan.properties).sort(), Object.keys(result).sort());
    }
});

test('plan summary uses effective allowance and access without disclosing payment details', () => {
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    const get = (user: User) => accountUsage(actor(user, ['account:usage']), now)!;
    const contract = contractFixture();
    contract.paidThrough!.storageAddon = { key: 'fixture', version: '1', name: 'Pack', storageBytes: 200, amountMinor: 99 };
    const user = userFixture({ localBilling: contract, planKey: 'pro', billingEntitlement: { source: 'subscription', grantedAt: now } });
    assert.deepEqual(get(user), {
        name: 'Pro', status: 'active', accessUntil: contract.paidThrough!.end.toISOString(),
        transcriptionUsed: 0, transcriptionReserved: 0, transcriptionAllocation: 100, storageAllowance: 300,
    });
    contract.cancelAtPeriodEnd = true;
    assert.equal(get(user).status, 'ending');
    contract.state = 'review';
    assert.equal(get(user).status, 'attention');
    contract.state = 'ended';
    assert.equal(get(user).status, 'expired');
    const expired = get(userFixture({ trialEndsAt: new Date('invalid') }));
    assert.equal(expired.status, 'expired');
    assert.equal(expired.accessUntil, undefined);
});
