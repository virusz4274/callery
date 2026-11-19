// Compatibility for existing callers. Browser clients use /api/billing now.
export { legacyGET as GET, legacyPOST as POST, legacyPATCH as PATCH } from '@/app/api/billing/_handlers/usage-topup';
