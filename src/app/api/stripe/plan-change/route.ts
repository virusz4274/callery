// Compatibility for existing callers. Browser clients use /api/billing now.
export { legacyPOST as POST, legacyDELETE as DELETE } from '@/app/api/billing/_handlers/plan-change';
