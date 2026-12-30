export const PERSONAL_API_SCOPES = [
    'recordings:edit', 'recordings:delete', 'recordings:share', 'contacts:read', 'contacts:sync',
    'account:settings', 'notifications:manage', 'archive:export',
] as const;
export const INTEGRATION_SCOPES = [
    'recordings:upload', 'recordings:read', 'recordings:download', 'recordings:transcribe',
    ...PERSONAL_API_SCOPES, 'webhooks:manage', 'company:recordings:read', 'company:recordings:download', 'account:usage',
] as const;
export const SCOPE_LABELS: Record<typeof INTEGRATION_SCOPES[number], string> = {
    'recordings:upload': 'Upload recordings', 'recordings:read': 'Read recordings and transcripts', 'recordings:download': 'Play and download audio', 'recordings:transcribe': 'Request transcription', 'company:recordings:read': 'Read the company archive', 'company:recordings:download': 'Play and download company audio',
    'recordings:delete': 'Permanently delete owned recordings',
    'recordings:edit': 'Organize recordings, read original transcripts and edit text and speakers',
    'recordings:share': 'Create, view and revoke public recording links',
    'contacts:read': 'Read your address book and contact details',
    'contacts:sync': 'Sync and disconnect Google Contacts',
    'account:settings': 'Read and update profile, processing, retention and notification preferences',
    'notifications:manage': 'Read, mark and clear notifications',
    'archive:export': 'Request and access exports of your archive',
    'webhooks:manage': 'Manage recording webhooks',
    'account:usage': 'Read your plan and usage',
};
