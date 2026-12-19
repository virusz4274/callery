import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';

const state = { registered: false, removed: false, unsubscribed: false };
(globalThis as Record<symbol, unknown>)[Symbol.for('callery.test.push-toggle')] = state;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/push/helpers.ts') && specifier === '@/lib/push-client') {
        const source = `const state=globalThis[Symbol.for('callery.test.push-toggle')];
            export const isPushSupported=()=>true,getNotificationPermission=()=> 'granted',requestNotificationPermission=getNotificationPermission;
            const device={endpoint:'synthetic',unsubscribe:async()=>state.unsubscribed};
            export const getCurrentPushSubscription=async()=>device,subscribeToPush=getCurrentPushSubscription;
            export const subscriptionIsRegistered=async()=>state.registered,saveSubscriptionToServer=subscriptionIsRegistered;
            export const removeSubscriptionFromServer=async()=>state.removed;`;
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
} });
const { disablePushNotifications, enablePushNotifications, getPushStatus } = await import('./helpers');
hook.deregister();

test('a browser subscription alone never proves successful enable or disable', async () => {
    await assert.rejects(enablePushNotifications('fixture'), /Failed to save/);
    assert.equal((await getPushStatus()).isEnabled, false);
    state.registered = true;
    assert.equal((await getPushStatus()).isEnabled, true);
    await assert.rejects(disablePushNotifications(), /Failed to remove/);
    state.removed = true;
    await assert.rejects(disablePushNotifications(), /Failed to unsubscribe/);
    state.unsubscribed = true;
    await disablePushNotifications();
});
