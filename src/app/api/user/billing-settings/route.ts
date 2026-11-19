// Compatibility for existing callers. Browser clients use /api/billing/settings.
export { legacyPATCH as PATCH } from '@/app/api/billing/_handlers/settings';
