import { DEFAULT_PERSONALITY_SETTINGS, personalitySettingsSchema, type PersonalitySettings, type Preference } from '@assistant/shared';
import { journaledDeletion } from '../journal/deletion-journal';
import { readerFor } from '../crypto/encrypted-read';
import { sealerFor } from '../crypto/dual-write';
import type { Database } from '../db/types';

export async function getPersonalitySettings(
  db: Database,
  userId: string,
): Promise<{ settings: PersonalitySettings; revision: number }> {
  const row = await (await readerFor(db, userId)).openOne('personality_settings', await db.first<{ settings: string; revision: number }>(
    'SELECT settings, revision FROM personality_settings WHERE user_id = ?',
    [userId],
  ), { id: () => userId });
  if (!row) return { settings: { ...DEFAULT_PERSONALITY_SETTINGS }, revision: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.settings);
  } catch {
    parsed = undefined;
  }
  const result = personalitySettingsSchema.safeParse(parsed);
  // Corrupt stored settings fall back to defaults rather than breaking every response.
  return { settings: result.success ? result.data : { ...DEFAULT_PERSONALITY_SETTINGS }, revision: row.revision };
}

export async function savePersonalitySettings(
  db: Database,
  userId: string,
  settings: PersonalitySettings,
  now: Date,
): Promise<number> {
  const json = JSON.stringify(settings);
  // F10.6 dual-write: the row is keyed by the owner, so the copy is bound to user_id as its row id.
  const sealer = await sealerFor(db, userId);
  const settingsCt = await sealer.seal('personality_settings', 'settings', { rowId: userId }, json);
  await db.run(
    `INSERT INTO personality_settings (user_id, settings, revision, updated_at, settings_ct) VALUES (?, ?, 1, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET settings = excluded.settings, settings_ct = excluded.settings_ct, revision = revision + 1, updated_at = excluded.updated_at`,
    [userId, sealer.stored(json), now.toISOString(), settingsCt],
  );
  return (await getPersonalitySettings(db, userId)).revision;
}

export async function listPreferences(db: Database, userId: string): Promise<Preference[]> {
  return (await readerFor(db, userId)).open('user_preferences', await db.all<Preference>(
    'SELECT id, text, created_at AS createdAt FROM user_preferences WHERE user_id = ? ORDER BY created_at, id',
    [userId],
  ));
}

export async function countPreferences(db: Database, userId: string): Promise<number> {
  const row = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM user_preferences WHERE user_id = ?', [userId]);
  return row?.n ?? 0;
}

export async function addPreference(db: Database, userId: string, text: string, now: Date): Promise<Preference> {
  const preference: Preference = { id: crypto.randomUUID(), text, createdAt: now.toISOString() };
  const sealer = await sealerFor(db, userId);
  const textCt = await sealer.seal('user_preferences', 'text', { rowId: preference.id }, preference.text);
  await db.run('INSERT INTO user_preferences (id, user_id, text, created_at, text_ct) VALUES (?, ?, ?, ?, ?)', [
    preference.id,
    userId,
    sealer.stored(preference.text),
    preference.createdAt,
    textCt,
  ]);
  return preference;
}

export async function removePreference(db: Database, userId: string, id: string, now: Date = new Date()): Promise<boolean> {
  // Section 12: only an existing preference of this owner is journaled (intent, the deletion, committed).
  if (!(await db.first('SELECT id FROM user_preferences WHERE id = ? AND user_id = ?', [id, userId]))) return false;
  return journaledDeletion(db, { kind: 'preference', recordId: id, ownerId: userId }, now, async () => {
    const { changes } = await db.run('DELETE FROM user_preferences WHERE id = ? AND user_id = ?', [id, userId]);
    return changes > 0;
  }, (done) => done);
}
