import { APIError } from 'better-auth/api';
import { emailFrom, emailProvider, resendApiKey, smtpConfig } from '@/lib/config';
import { assertValidDefaultPlan } from '@/lib/db/default-plan';
import { getPlanById, getRequiredSystemSettings } from '@/lib/db/users/lookup';
import { logger } from '@/lib/logger';

export function signupUnavailable(reason: 'system settings' | 'onboarding plan' | 'signup policy') {
    logger.error(`[auth] Registration blocked. Check the ${reason}.`);
    return new APIError('SERVICE_UNAVAILABLE', { message: 'Registration is temporarily unavailable. Please try signing up again later.' });
}

// Better Auth intentionally masks 403s from user creation as duplicate signups.
// Check deployment-wide conditions before it looks up the submitted address.
export async function checkSignupAvailability(emailsEnabled: boolean) {
    const settings = await getRequiredSystemSettings().catch(() => { throw signupUnavailable('system settings'); });
    if (settings.team?.enabled) {
        if (!emailsEnabled) throw new APIError('FORBIDDEN', { message: 'Company signup requires email verification. Contact the administrator.' });
    } else if (!settings.allowSignups) {
        throw new APIError('FORBIDDEN', { message: 'New signups are currently disabled.' });
    }
    try {
        assertValidDefaultPlan(await getPlanById(settings.defaultPlanId));
    } catch {
        throw signupUnavailable('onboarding plan');
    }
}

export function checkAuthEmailConfiguration() {
    try {
        const provider = emailProvider();
        if (provider === 'none') return;
        const sender = emailFrom().trim();
        if (provider === 'resend' && sender && resendApiKey().trim()) return;
        if (provider === 'smtp') {
            const { host, user, pass } = smtpConfig();
            if (sender && host.trim() && !!user === !!pass) return;
        }
    } catch {
        // Config accessors throw for missing required values.
    }
    logger.error('[auth] Check the email sender and provider configuration.');
    throw new APIError('SERVICE_UNAVAILABLE', { message: 'Email delivery is temporarily unavailable. Please try again later.' });
}
