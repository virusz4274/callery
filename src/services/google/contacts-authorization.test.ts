import assert from 'node:assert/strict';
import test from 'node:test';
import { createContactsState, verifyContactsState } from './contacts-authorization';

test('Google consent remains bound to browser, account, destination and the ten-minute window', () => {
    const account = { subject: 'subject-a', id: 'account-a' }, now = Date.parse('2026-01-01T00:00:00Z');
    for (const mobile of [true, false]) {
        const { state, binding } = createContactsState(account, mobile, now);
        assert.equal(state.startsWith('mobile.'), mobile);
        assert.ok(!state.includes(account.subject) && !state.includes(account.id));
        assert.ok(verifyContactsState(account, state, binding, now + 1));
        assert.equal(verifyContactsState(null, state, binding, now), false);
        assert.equal(verifyContactsState({ ...account, subject: 'subject-b' }, state, binding, now), false);
        assert.equal(verifyContactsState({ ...account, id: 'account-b' }, state, binding, now), false);
        assert.equal(verifyContactsState(account, state, createContactsState(account, mobile, now).binding, now), false);
        assert.equal(verifyContactsState(account, state.replace(/^[^.]+/, mobile ? 'web' : 'mobile'), binding, now), false);
        assert.equal(verifyContactsState(account, state, binding, now + 600000), false);
        assert.equal(verifyContactsState(account, state, undefined, now), false);
    }
});
