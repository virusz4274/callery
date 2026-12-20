import test from 'node:test';
import assert from 'node:assert/strict';
import { requireCurrentTeamSettings, DEFAULT_TEAM_SETTINGS, TeamSettingsSchema, canAccessTeamRecording, canDeleteTeamRecording, isInvitationPending, retentionCutoff, shortensTeamRetention } from './team-config';

test('team access grants administrators company visibility while personal admins stay account-scoped', () => {
    const team = { ...DEFAULT_TEAM_SETTINGS, enabled: true, companyName: 'Small team' };
    for (const role of ['user', 'admin'] as const) {
        assert.equal(canAccessTeamRecording(team, role, 'member', 'member'), true);
        assert.equal(canAccessTeamRecording(team, role, 'member', 'other'), role === 'admin');
        assert.equal(canAccessTeamRecording(DEFAULT_TEAM_SETTINGS, role, 'member', 'other'), false);
        assert.equal(canDeleteTeamRecording(team, role), role === 'admin');
        assert.equal(canDeleteTeamRecording(DEFAULT_TEAM_SETTINGS, role), true);
    }
    assert.equal(DEFAULT_TEAM_SETTINGS.retentionPolicy, 'never');
    assert.equal(DEFAULT_TEAM_SETTINGS.transcriptionMode, 'off');
});

test('only pending, unexpired invitations admit signup; expiry is exclusive', () => {
    const now = new Date('2026-10-08');
    for (const status of ['pending', 'accepted', 'revoked']) {
        for (const offset of [-1, 0, 1]) {
            assert.equal(isInvitationPending({ status, expiresAt: new Date(now.getTime() + offset) }, now), status === 'pending' && offset > 0);
        }
    }
    assert.equal(isInvitationPending(null, now), false);
});

test('company settings reject invented roles, policies and hidden fields', () => {
    const valid = { ...DEFAULT_TEAM_SETTINGS, companyName: ' Team ' };
    assert.equal(TeamSettingsSchema.parse(valid).companyName, 'Team');
    for (const patch of [{ companyName: '' }, { retentionPolicy: '1d' }, { transcriptionMode: 'optional' }, { allowSignups: true }, { enabled: 'true' }]) {
        assert.equal(TeamSettingsSchema.safeParse({ ...valid, ...patch }).success, false);
    }
});

test('shorter company retention needs a preview and all runners use an elapsed-day cutoff', () => {
    assert.equal(shortensTeamRetention('never', '1y'), true);
    assert.equal(shortensTeamRetention('6m', '3m'), true);
    assert.equal(shortensTeamRetention('3m', '3m'), false);
    assert.equal(shortensTeamRetention('3m', '6m'), false);
    assert.equal(shortensTeamRetention('1y', 'never'), false);
    const now = new Date('2026-05-01T12:30:00-04:00');
    assert.equal(retentionCutoff('3m', now)?.toISOString(), '2026-01-31T16:30:00.000Z');
    assert.equal(retentionCutoff('never', now), null);
});

test('company edits must start from the latest saved policy', () => {
    const saved = { ...DEFAULT_TEAM_SETTINGS, enabled: true, companyName: 'Example' };
    requireCurrentTeamSettings(saved, { ...saved });
    assert.throws(() => requireCurrentTeamSettings(saved, { ...saved, transcriptionMode: 'automatic' }), /Reload/);
    assert.throws(() => requireCurrentTeamSettings(saved, { ...saved, transcriptionModel: 'old' }), /Reload/);
    assert.throws(() => requireCurrentTeamSettings(saved, DEFAULT_TEAM_SETTINGS), /Reload/);
});
