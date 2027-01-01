// Better Auth for every deployment. Credentials and connections are lazy.
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { betterAuth } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { bearer } from 'better-auth/plugins/bearer';
import { nextCookies } from 'better-auth/next-js';
import { jwt } from 'better-auth/plugins/jwt';
import { oauthProvider } from '@better-auth/oauth-provider';
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { ObjectId, type Db } from 'mongodb';
import { getMongoDb, isMongoRequestScoped } from '@/lib/mongodb';
import { workerAuthDatabase } from './worker-database';
import { getAuthCapabilities, getAuthSecret, getGoogleCredentials } from './config';
import { ensureUserProfile, findUserByAuthSubject } from '@/lib/db/users';
import { assertSignupAllowed, InvitationRequiredError } from '@/lib/team-invitations';
import { getTeamSettings } from '@/lib/team-policy';
import { sendAuthEmail, type SendEmailInput } from '@/lib/email';
import { logger } from '@/lib/logger';
import { checkAuthEmailConfiguration, checkSignupAvailability, signupUnavailable } from './email-policy';
import type { SessionUser } from './types';
import { availableOAuthScopes, createOAuthTokenClaims } from '@/lib/integrations/oauth-state';
import { ApiError } from '@/lib/integrations/contracts';

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function verifyEmailTemplate(name: string, url: string): string {
    const safeName = escapeHtml(name);
    return `<p>Hi ${safeName},</p><p>Thanks for signing up for Callery. Please verify your email address:</p><p><a href="${url}">Verify email</a></p><p>If you didn't create this account, you can ignore this email.</p>`;
}

function resetPasswordTemplate(name: string, url: string): string {
    const safeName = escapeHtml(name);
    return `<p>Hi ${safeName},</p><p>We received a request to reset your Callery password:</p><p><a href="${url}">Reset password</a></p><p>If you didn't request this, you can ignore this email.</p>`;
}

/**
 * Build the better-auth instance. Env is read here — never at import
 * time — so builds never require runtime credentials or a database connection.
 */
export function createAuth(db: Db, sendEmail: typeof sendAuthEmail = sendAuthEmail) {
    const secret = getAuthSecret();
    const google = getGoogleCredentials();
    const worker = isMongoRequestScoped();
    const scopes = availableOAuthScopes();
    const defaultScopes = ['openid', 'profile', 'email', 'offline_access', 'recordings:read'];
    // EMAIL_PROVIDER=none means no sender exists, so accounts verify
    // implicitly (dev mode). Any real provider requires verification.
    const emailsEnabled = getAuthCapabilities().emailVerificationRequired;
    const deliver = async (message: SendEmailInput) => {
        try {
            await sendEmail(message);
        } catch {
            // Anonymous signup, resend and recovery must give the same response
            // for unknown, existing and invite-only addresses. Do not log the
            // provider response, which can include the recipient or a link.
            logger.error('[auth] Email delivery failed. Check the configured email provider.');
        }
    };
    const syncProfile = async (user: { id: string; email: string; name?: string | null; image?: string | null; emailVerified?: boolean }) => {
        await ensureUserProfile(user.id, user.email, user.name ?? undefined, user.image ?? undefined, user.emailVerified === true);
    };

    return betterAuth({
        baseURL: process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:9000',
        secret,
        advanced: { disableOriginCheck: false, disableCSRFCheck: false },
        database: mongodbAdapter(worker ? workerAuthDatabase(db) : db, { transaction: false }),
        disabledPaths: ['/token', ...(emailsEnabled ? [] : ['/request-password-reset', '/reset-password', '/send-verification-email'])],
        hooks: {
            before: createAuthMiddleware(async ({ path }) => {
                if (path === '/sign-up/email') await checkSignupAvailability(emailsEnabled);
                if (sendEmail === sendAuthEmail && (path === '/sign-up/email' || path === '/send-verification-email' || path === '/request-password-reset')) {
                    checkAuthEmailConfiguration();
                }
            }),
        },
        emailAndPassword: {
            enabled: true,
            requireEmailVerification: emailsEnabled,
            revokeSessionsOnPasswordReset: true,
            sendResetPassword: async ({ user, url }) => {
                await deliver({
                    to: user.email,
                    subject: 'Reset your Callery password',
                    html: resetPasswordTemplate(user.name, url),
                });
            },
        },
        emailVerification: {
            sendOnSignUp: emailsEnabled,
            afterEmailVerification: syncProfile,
            sendVerificationEmail: async ({ user, url }) => {
                await deliver({
                    to: user.email,
                    subject: 'Verify your Callery email',
                    html: verifyEmailTemplate(user.name, url),
                });
            },
        },
        ...(google
            ? { socialProviders: { google } }
            : {}),
        plugins: [bearer(), jwt({ disableSettingJwtHeader: true }), oauthProvider({
            // Worker events have distinct adapters for the same database.
            resourceSeedScope: worker ? 'process' : 'adapter',
            // An existing resource otherwise silently strips new permissions at token issuance.
            // Merge only the app's scope policy, retaining stored TTLs and disabled flags.
            resourceSeedMode: 'merge',
            loginPage: '/oauth/login', consentPage: '/oauth/consent', scopes,
            grantTypes: ['authorization_code', 'refresh_token'], accessTokenExpiresIn: 15 * 60,
            refreshTokenExpiresIn: 30 * 86400, refreshTokenReuseInterval: 0,
            allowDynamicClientRegistration: true, allowUnauthenticatedClientRegistration: true,
            clientRegistrationDefaultScopes: defaultScopes,
            clientRegistrationAllowedScopes: scopes.filter(scope => !defaultScopes.includes(scope)),
            clientRegistrationDefaultResources: [`${process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, '') || 'http://localhost:9000'}/mcp/v1`, `${process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, '') || 'http://localhost:9000'}/api/v1`],
            resources: ['/mcp/v1', '/api/v1'].map(path => ({
                identifier: `${process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, '') || 'http://localhost:9000'}${path}`,
                allowedScopes: path === '/api/v1' ? scopes : [...defaultScopes, 'recordings:transcribe'],
            })),
            extensions: [{ claims: { accessToken: async input => {
                try { return await createOAuthTokenClaims(db, input); }
                catch (error) {
                    if (error instanceof ApiError && error.status === 401) {
                        throw new APIError('UNAUTHORIZED', { error: 'invalid_grant', error_description: 'Authorize this connection again.' });
                    }
                    logger.error('[auth] OAuth authorization state is temporarily unavailable.');
                    throw new APIError('SERVICE_UNAVAILABLE', { error: 'temporarily_unavailable', error_description: 'Try again later.' });
                }
            } } }],
        }), cimd({ fetchClientMetadataResource }), nextCookies()],
        databaseHooks: {
            user: {
                create: {
                    before: async (user) => {
                        try { await assertSignupAllowed(user.email); }
                        catch (error) {
                            if (error instanceof InvitationRequiredError) throw new APIError('FORBIDDEN', { message: error.message });
                            throw signupUnavailable('signup policy');
                        }
                        if (!emailsEnabled && (await getTeamSettings()).enabled) throw new APIError('FORBIDDEN', { message: 'Company signup requires email verification. Contact the administrator.' });
                        return { data: { ...user, emailVerified: user.emailVerified || !emailsEnabled } };
                    },
                    after: syncProfile,
                },
            },
            session: {
                create: {
                    before: async (session) => {
                        const profile = await findUserByAuthSubject(session.userId);
                        if (profile?.disabled || profile?.softDelete?.isDeleted) {
                            throw new APIError('FORBIDDEN', { message: 'Account disabled.' });
                        }
                        const user = await db.collection<{ _id: ObjectId; email: string; name?: string; image?: string; emailVerified?: boolean }>('user').findOne({ _id: new ObjectId(session.userId) });
                        if (user) await syncProfile({ ...user, id: session.userId });
                        if (!user?.emailVerified && (await getTeamSettings()).enabled) throw new APIError('FORBIDDEN', { message: 'Verify your company email before signing in.' });
                        return { data: session };
                    },
                },
            },
        },
    });
}

type Auth = ReturnType<typeof createAuth>;

let auth: Promise<Auth> | undefined;
const scopedAuth = new WeakMap<Db, Auth>();

async function getAuthDatabase(): Promise<Db> {
    getAuthSecret();
    getAuthCapabilities();
    return getMongoDb();
}

/**
 * Reuse Better Auth only for as long as its MongoDB connection can be used.
 */
export function getAuth(): Promise<Auth> {
    if (isMongoRequestScoped()) {
        return getAuthDatabase().then(db => {
            const saved = scopedAuth.get(db);
            if (saved) return saved;
            const instance = createAuth(db);
            scopedAuth.set(db, instance);
            return instance;
        });
    }
    if (!auth) {
        auth = getAuthDatabase().then(db => createAuth(db)).catch(error => {
            auth = undefined;
            throw error;
        });
    }
    return auth;
}

/**
 * Resolve the session from request headers. Accepts Better Auth
 * session cookies (web app) and `Authorization: Bearer <session-token>`
 * (API clients) via the bearer plugin.
 */
export async function getSessionUser(headers: Headers): Promise<SessionUser | null> {
    const session = await (await getAuth()).api.getSession({ headers });
    if (!session?.user) return null;
    return {
        subject: session.user.id,
        sessionCreatedAt: session.session.createdAt,
        email: session.user.email,
        name: session.user.name ?? null,
        image: session.user.image ?? null,
        emailVerified: session.user.emailVerified,
    };
}
