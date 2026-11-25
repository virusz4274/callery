import { ObjectId, type Db } from 'mongodb';
import type { SystemSettings } from './types/system';

export const INITIAL_SYSTEM_SETTINGS_ID = new ObjectId('000000000000000000000001');

export async function readSystemSettingsSingleton(db: Db, collection: string): Promise<SystemSettings | null> {
    return db.collection<SystemSettings>(collection).findOne({ _id: INITIAL_SYSTEM_SETTINGS_ID });
}
