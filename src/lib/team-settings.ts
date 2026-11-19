import type { Db } from 'mongodb';
import { Collections } from './mongodb';
import { getSystemSettings } from './db/users/lookup';
import { DEFAULT_TEAM_SETTINGS, type TeamSettings } from './team-config';

export async function getTeamSettings(db?: Db): Promise<TeamSettings> {
    const settings = db ? await db.collection(Collections.SYSTEM_SETTINGS).findOne({}) : await getSystemSettings();
    return { ...DEFAULT_TEAM_SETTINGS, ...settings?.team };
}
