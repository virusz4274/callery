import { people, type people_v1 } from '@googleapis/people';
import type { OAuth2Client } from 'google-auth-library';
import { upsertContacts } from '@/lib/db/contacts/write/upsert-contacts';
import { getMongoDb } from '@/lib/mongodb';
import { claimContactPublication } from './sync-attempt';
import { normalizeContactPhoneNumbers } from '@/lib/db/contacts/normalize';
import type { GoogleSyncDuplicatePhoneIssue } from '@/lib/db/types';
import { logger } from '@/lib/logger';

type ContactRecord = {
    googleContactId: string;
    name: string;
    phoneNumbers: string[];
    email: string | null;
    jobTitle?: string;
    company?: string;
};

export async function syncContactsBackground(
    userId: string,
    authClient: OAuth2Client,
    attemptId: string
): Promise<{ importedCount: number; duplicatePhoneIssues: GoogleSyncDuplicatePhoneIssue[] }> {
    const peopleService: people_v1.People = people({ version: 'v1', auth: authClient });

    let nextPageToken: string | undefined = undefined;
    const contactsToSave: ContactRecord[] = [];

    do {
        const response: { data: people_v1.Schema$ListConnectionsResponse } =
            await peopleService.people.connections.list({
                resourceName: 'people/me',
                personFields: 'names,emailAddresses,phoneNumbers,organizations',
                pageSize: 100,
                pageToken: nextPageToken,
            });

        const connections: people_v1.Schema$Person[] = response.data.connections || [];
        nextPageToken = response.data.nextPageToken || undefined;

        if (connections.length > 0) {
            const pageContacts = connections
                .map((person): ContactRecord | null => {
                    const name = person.names?.[0]?.displayName;
                    const phoneNumbers = (person.phoneNumbers
                        ?.map((p) => p.value)
                        .filter((value): value is string => Boolean(value))) || [];
                    const googleContactId = person.resourceName;

                    if (name && phoneNumbers.length > 0 && googleContactId) {
                        const organization = person.organizations?.[0];
                        return {
                            googleContactId,
                            name,
                            phoneNumbers,
                            email: person.emailAddresses?.[0]?.value || null,
                            jobTitle: organization?.title || undefined,
                            company: organization?.name || undefined,
                        };
                    }
                    return null;
                })
                .filter((c): c is ContactRecord => c !== null);

            contactsToSave.push(...pageContacts);
        }

    } while (nextPageToken);

    const ensureCurrent = await claimContactPublication(await getMongoDb(), userId, attemptId);
    const duplicatePhoneIssues = logDuplicateNormalizedPhones(contactsToSave);
    await upsertContacts(userId, contactsToSave, ensureCurrent);

    return {
        importedCount: contactsToSave.length,
        duplicatePhoneIssues,
    };

}

export function logDuplicateNormalizedPhones(
    contacts: Array<Pick<ContactRecord, 'name' | 'phoneNumbers' | 'googleContactId'>>
): GoogleSyncDuplicatePhoneIssue[] {
    const duplicates = new Map<string, Map<string, string>>();

    for (const contact of contacts) {
        const normalizedPhoneNumbers = normalizeContactPhoneNumbers(contact.phoneNumbers);

        for (const phoneNumber of normalizedPhoneNumbers) {
            const names = duplicates.get(phoneNumber) ?? new Map<string, string>();
            names.set(contact.googleContactId, contact.name);
            duplicates.set(phoneNumber, names);
        }
    }

    const issues: GoogleSyncDuplicatePhoneIssue[] = [];

    for (const [phoneNumber, names] of duplicates.entries()) {
        if (names.size <= 1) {
            continue;
        }

        const issue = {
            phoneNumber,
            names: [...names.values()].sort((left, right) => left.localeCompare(right)),
        };

        issues.push(issue);
    }

    if (issues.length) logger.warn('Duplicate phone numbers across Google contacts', { count: issues.length });
    return issues.sort((left, right) => left.phoneNumber.localeCompare(right.phoneNumber));
}
