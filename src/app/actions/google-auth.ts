'use server';

import { beginContactsAuthorization } from '@/services/google/contacts-authorization';

export async function getGoogleAuthUrl() {
    return beginContactsAuthorization();
}
