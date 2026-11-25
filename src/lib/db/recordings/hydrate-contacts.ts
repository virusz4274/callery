import { Collections, getMongoDb } from '@/lib/mongodb';
import type { Db } from 'mongodb';
import type { Contact, Recording } from '../types';
import { buildRecordingDisplayName } from '@/lib/recording-label';

type ContactLabelFields = Pick<Recording, 'authSubject' | 'contactId' | 'contactName' | 'phoneNumber' | 'recordedAt'>;

export function applyCurrentContactNames<T extends ContactLabelFields>(recordings: T[], contacts: Pick<Contact, '_id' | 'authSubject' | 'name'>[], authSubject: string): T[] {
    const byId = new Map(contacts.filter(contact => contact.authSubject === authSubject)
        .map(contact => [contact._id.toString(), contact]));
    return recordings.map(recording => {
        const contact = recording.authSubject === authSubject && recording.contactId
            ? byId.get(recording.contactId.toString()) : undefined;
        if (!contact) return recording;
        const current = { ...recording, contactName: contact.name };
        return { ...current, standardizedDisplayName: buildRecordingDisplayName(current, recording.recordedAt) };
    });
}

/** One account-scoped lookup per batch; never reparses or writes historical recordings. */
export async function hydrateRecordingContacts<T extends ContactLabelFields>(authSubject: string, recordings: T[], database?: Db): Promise<T[]> {
    const ids = recordings.filter(recording => recording.authSubject === authSubject && recording.contactId)
        .map(recording => recording.contactId!);
    if (!ids.length) return recordings;
    const db = database ?? await getMongoDb();
    const contacts = await db.collection<Contact>(Collections.CONTACTS)
        .find({ authSubject, _id: { $in: ids } }, { projection: { authSubject: 1, name: 1 } }).toArray();
    return applyCurrentContactNames(recordings, contacts, authSubject);
}
