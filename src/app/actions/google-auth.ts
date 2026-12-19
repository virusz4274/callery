'use server';

import crypto from 'crypto';
import { cookies } from 'next/headers';
import { buildGoogleContactsAuthUrl } from '@/services/google/oauth';
import { serverEnv } from '@/lib/config';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';

export async function getGoogleAuthUrl() {
  if (!await getAuthSubjectFromSession()) throw new Error('Unauthorized');
  const state = crypto.randomUUID();
  const url = buildGoogleContactsAuthUrl(state);

  (await cookies()).set('google_oauth_state', state, {
    httpOnly: true,
    secure: serverEnv.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 10,
  });

  return { url };
}
