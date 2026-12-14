// Typed D1 query helpers. Keep all SQL in this file so the route code stays
// readable and we can audit indexes against actual queries in one place.

import type { Env } from '../env';
import { AuthProvider } from '../shared/schemas';
import { invalidateProfileListCache } from './listCache';
import { refreshOwnerName } from './searchIndex';

// ---------- ID generation ----------

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function randomId(len: number): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

export function newUserId(): string {
  return `usr_${randomId(12)}`;
}

export function newProfileId(): string {
  return randomId(8);
}

// ---------- Users ----------

export interface UserRow {
  id: string;
  display_name: string;
  avatar_url: string | null;
  created_at: number;
  banned_at: number | null;
}

export async function findUserByCredential(
  env: Env, provider: AuthProvider, providerUserId: string
): Promise<UserRow | null> {
  return env.DB
    .prepare(
      `SELECT u.id, u.display_name, u.avatar_url, u.created_at, u.banned_at
         FROM users u
         JOIN identity_credentials c ON c.user_id = u.id
        WHERE c.provider = ? AND c.provider_user_id = ?`
    )
    .bind(provider, providerUserId)
    .first<UserRow>();
}

export async function createUserWithCredential(
  env: Env,
  args: { provider: AuthProvider; providerUserId: string; display_name: string; avatar_url: string | null }
): Promise<UserRow> {
  const id = newUserId();
  const now = Math.floor(Date.now() / 1000);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, display_name, avatar_url, created_at) VALUES (?, ?, ?, ?)`
    ).bind(id, args.display_name, args.avatar_url, now),
    env.DB.prepare(
      `INSERT INTO identity_credentials (provider, provider_user_id, user_id, linked_at)
       VALUES (?, ?, ?, ?)`
    ).bind(args.provider, args.providerUserId, id, now),
  ]);
  return {
    id,
    display_name: args.display_name,
    avatar_url: args.avatar_url,
    created_at: now,
    banned_at: null,
  };
}

export function findUserBySteamId(env: Env, steamid64: string): Promise<UserRow | null> {
  return findUserByCredential(env, 'steam', steamid64);
}

export function createUserWithSteamCredential(
  env: Env,
  args: { steamid64: string; display_name: string; avatar_url: string | null }
): Promise<UserRow> {
  return createUserWithCredential(env, { ...args, provider: 'steam', providerUserId: args.steamid64 });
}

export async function listUserProviders(env: Env, userId: string): Promise<AuthProvider[]> {
  const rows = await env.DB.prepare(
    `SELECT provider FROM identity_credentials WHERE user_id = ?
       GROUP BY provider ORDER BY MIN(linked_at) ASC, provider DESC`
  ).bind(userId).all<{ provider: string }>();
  return rows.results.map((row) => AuthProvider.parse(row.provider));
}

export type LinkCredentialResult = 'linked' | 'already_linked_self' | 'conflict_other_user';

export async function linkCredentialToUser(
  env: Env,
  { userId, provider, providerUserId }: { userId: string; provider: AuthProvider; providerUserId: string }
): Promise<LinkCredentialResult> {
  const existingResult = async (): Promise<Exclude<LinkCredentialResult, 'linked'> | null> => {
    const credential = await env.DB.prepare(
      `SELECT user_id FROM identity_credentials WHERE provider = ? AND provider_user_id = ?`
    ).bind(provider, providerUserId).first<{ user_id: string }>();
    if (credential) return credential.user_id === userId ? 'already_linked_self' : 'conflict_other_user';
    const own = await env.DB.prepare(
      `SELECT user_id FROM identity_credentials WHERE user_id = ? AND provider = ?`
    ).bind(userId, provider).first<{ user_id: string }>();
    return own ? 'already_linked_self' : null;
  };
  const existing = await existingResult();
  if (existing) return existing;
  try {
    // The conditional insert also protects against simultaneous links of two accounts
    // from the same provider, without adding a user/provider database constraint.
    const result = await env.DB.prepare(
      `INSERT INTO identity_credentials (provider, provider_user_id, user_id, linked_at)
       SELECT ?, ?, ?, ? WHERE NOT EXISTS (
         SELECT 1 FROM identity_credentials WHERE user_id = ? AND provider = ?
       )`
    ).bind(provider, providerUserId, userId, Math.floor(Date.now() / 1000), userId, provider).run();
    return result.meta.changes > 0 ? 'linked' : 'already_linked_self';
  } catch (error) {
    const raced = await existingResult();
    if (raced) return raced;
    throw error;
  }
}

export async function unlinkCredentialFromUser(
  env: Env,
  userId: string,
  provider: AuthProvider,
  enabledProviders: readonly AuthProvider[] = ['steam', 'discord']
): Promise<{ status: 'unlinked' | 'last_provider' | 'not_linked'; linked_providers: AuthProvider[] }> {
  const providers = await listUserProviders(env, userId);
  if (!providers.includes(provider)) return { status: 'not_linked', linked_providers: providers };
  const otherEnabled = enabledProviders.filter((p) => p !== provider);
  if (!providers.some((p) => otherEnabled.includes(p))) {
    return { status: 'last_provider', linked_providers: providers };
  }

  // Recheck inside the DELETE so concurrent unlinks cannot remove the last
  // currently enabled sign-in method.
  const placeholders = otherEnabled.map(() => '?').join(', ');
  const deleted = await env.DB.prepare(
    `DELETE FROM identity_credentials WHERE user_id = ? AND provider = ?
       AND EXISTS (
         SELECT 1 FROM identity_credentials
          WHERE user_id = ? AND provider IN (${placeholders})
       )
       RETURNING provider`
  ).bind(userId, provider, userId, ...otherEnabled).all<{ provider: string }>();
  const remaining = await listUserProviders(env, userId);
  return {
    status: deleted.results.length > 0 ? 'unlinked' : remaining.includes(provider) ? 'last_provider' : 'not_linked',
    linked_providers: remaining,
  };
}

export async function refreshUserProfile(
  env: Env,
  userId: string,
  args: { display_name: string; avatar_url: string | null }
): Promise<void> {
  await env.DB.batch([env.DB
    .prepare(`UPDATE users SET display_name = ?, avatar_url = ? WHERE id = ?`)
    .bind(args.display_name, args.avatar_url, userId),
    ...refreshOwnerName(env.DB, userId),
  ]);
  invalidateProfileListCache(env.DB);
}

// ---------- Profiles ----------
// Route handlers will own SQL for these once we land Task #6 in detail; the
// scaffolding stubs there reference these helpers as TODO. Putting the
// signatures here documents the surface.

export interface ProfileRow {
  id: string;
  owner_user_id: string;
  title: string;
  description: string | null;
  has_nsfw: number;
  mod_count: number;
  primary_hero: string | null;
  like_count: number;
  is_featured: number;
  created_at: number;
  updated_at: number;
}
