// Compatibility for existing callers. Browser clients use /api/billing now.
export { legacyGET as GET } from '@/app/api/billing/_handlers/plan-change-status';
