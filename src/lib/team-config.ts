import { z } from 'zod';

export const TeamRetentionPolicySchema = z.enum(['never', '3m', '6m', '1y']);
export type TeamRetentionPolicy = z.infer<typeof TeamRetentionPolicySchema>;

const retentionDays = { never: Infinity, '3m': 90, '6m': 180, '1y': 365 } as const;

export function shortensTeamRetention(current: TeamRetentionPolicy, proposed: TeamRetentionPolicy) {
    return retentionDays[proposed] < retentionDays[current];
}

export function retentionCutoff(policy: unknown, now: Date): Date | null {
    const parsed = TeamRetentionPolicySchema.safeParse(policy);
    if (!parsed.success || parsed.data === 'never') return null;
    return new Date(now.getTime() - retentionDays[parsed.data] * 86_400_000);
}

export const TeamSettingsSchema = z.object({
    enabled: z.boolean(),
    companyName: z.string().trim().min(1).max(100),
    retentionPolicy: TeamRetentionPolicySchema,
    transcriptionMode: z.enum(['off', 'manual', 'automatic']),
    transcriptionProvider: z.enum(['soniox', 'elevenlabs', 'gemini', 'openai_compat']),
    transcriptionModel: z.string().trim().max(120).optional(),
}).strict();

export type TeamSettings = z.infer<typeof TeamSettingsSchema>;
export const DEFAULT_TEAM_SETTINGS: TeamSettings = {
    enabled: false, companyName: '', retentionPolicy: 'never',
    transcriptionMode: 'off', transcriptionProvider: 'soniox',
};

export function requireCurrentTeamSettings(current: TeamSettings, expected: TeamSettings) {
    if (!expected || TeamSettingsSchema.keyof().options.some(key => current[key] !== expected[key])) {
        throw new Error('Company settings changed. Reload the page before saving.');
    }
}

export function canAccessTeamRecording(team: TeamSettings, role: 'user' | 'admin', actor: string, uploader: string): boolean {
    return actor === uploader || (team.enabled && role === 'admin');
}

export function canDeleteTeamRecording(team: TeamSettings, role: 'user' | 'admin'): boolean {
    return !team.enabled || role === 'admin';
}

export function isInvitationPending(invite: { status: string; expiresAt: Date } | null, now = new Date()): boolean {
    return invite?.status === 'pending' && invite.expiresAt > now;
}
