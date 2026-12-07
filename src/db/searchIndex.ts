import {
  MAX_PROFILE_TAGS,
  ProfileTagSchema,
  type ProfileTag,
} from '../shared/schemas';
import { MAX_MODS } from '../portable/portableProfile';

export function buildFtsQuery(raw: string): string | null {
  const tokens = raw.match(/[\p{L}\p{N}]+/gu);
  return tokens?.map((token) => `"${token}"*`).join(' ') || null;
}

function parseArray(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export function parseProfileTags(raw: string | null): ProfileTag[] | null {
  const tags = new Set<ProfileTag>();
  for (const value of parseArray(raw)) {
    const parsed = ProfileTagSchema.safeParse(value);
    if (parsed.success) tags.add(parsed.data);
    if (tags.size === MAX_PROFILE_TAGS) break;
  }
  return tags.size ? [...tags] : null;
}

export function parseModSubmissionIds(raw: string | null): number[] | null {
  const ids = [...new Set(parseArray(raw).filter((value): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value > 0
  ))].slice(0, MAX_MODS);
  return ids.length ? ids : null;
}

// Read the stored row inside the write batch to avoid restoring stale entries
// after a concurrent soft delete. No helper depends on foreign key enforcement.
export function replaceProfileTags(db: D1Database, id: string): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM profile_tags WHERE profile_id = ?').bind(id),
    db.prepare(
      `INSERT OR IGNORE INTO profile_tags (profile_id, tag)
       SELECT p.id, j.value FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id AND u.banned_at IS NULL,
         json_each(CASE WHEN json_valid(p.tags) THEN
           CASE WHEN json_type(p.tags) = 'array' THEN p.tags ELSE '[]' END
           ELSE '[]' END) j
       WHERE p.id = ? AND p.deleted_at IS NULL AND j.type = 'text'`
    ).bind(id),
  ];
}

export function replaceProfileHeroes(db: D1Database, id: string): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM profile_heroes WHERE profile_id = ?').bind(id),
    db.prepare(
      `INSERT OR IGNORE INTO profile_heroes (profile_id, hero)
       SELECT p.id, j.value FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id AND u.banned_at IS NULL,
         json_each(CASE WHEN json_valid(p.heroes) THEN
           CASE WHEN json_type(p.heroes) = 'array' THEN p.heroes ELSE '[]' END
           ELSE '[]' END) j
       WHERE p.id = ? AND p.deleted_at IS NULL AND j.type = 'text'
       UNION
       SELECT p.id, p.primary_hero FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id AND u.banned_at IS NULL
       WHERE p.id = ? AND p.deleted_at IS NULL AND p.primary_hero IS NOT NULL`
    ).bind(id, id),
  ];
}

export function replaceProfileFts(db: D1Database, id: string): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM published_profiles_fts WHERE profile_id = ?').bind(id),
    db.prepare(
      `INSERT INTO published_profiles_fts (profile_id, title, description, owner_name, tags, heroes)
       SELECT p.id, p.title, p.description, u.display_name,
         (SELECT group_concat(tag, ' ') FROM profile_tags WHERE profile_id = p.id),
         (SELECT group_concat(hero, ' ') FROM profile_heroes WHERE profile_id = p.id)
       FROM published_profiles p JOIN users u ON u.id = p.owner_user_id
       WHERE p.id = ? AND p.deleted_at IS NULL AND u.banned_at IS NULL`
    ).bind(id),
  ];
}

export function syncProfileIndexes(db: D1Database, id: string): D1PreparedStatement[] {
  return [
    ...replaceProfileTags(db, id),
    ...replaceProfileHeroes(db, id),
    ...replaceProfileFts(db, id),
  ];
}

export function deleteProfileIndexes(db: D1Database, id: string): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM published_profiles_fts WHERE profile_id = ?').bind(id),
    db.prepare('DELETE FROM profile_tags WHERE profile_id = ?').bind(id),
    db.prepare('DELETE FROM profile_heroes WHERE profile_id = ?').bind(id),
  ];
}

export function deleteUserProfileIndexes(db: D1Database, userId: string): D1PreparedStatement[] {
  return ['published_profiles_fts', 'profile_tags', 'profile_heroes'].map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE profile_id IN
      (SELECT id FROM published_profiles WHERE owner_user_id = ?)`).bind(userId)
  );
}

export function refreshOwnerName(db: D1Database, userId: string): D1PreparedStatement[] {
  return [db.prepare(
    `UPDATE published_profiles_fts
     SET owner_name = (SELECT display_name FROM users WHERE id = ?)
     WHERE profile_id IN (SELECT id FROM published_profiles
       WHERE owner_user_id = ? AND deleted_at IS NULL)`
  ).bind(userId, userId)];
}
