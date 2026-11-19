// Compatibility for existing callers. Browser clients use /api/billing now.
export { legacyPOST as POST } from '@/app/api/billing/_handlers/plan-change-preview';
