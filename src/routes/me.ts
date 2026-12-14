// /v1/me  - logged-in user + their published profiles
// DELETE  - account deletion (ADR-014: hard-delete user, soft-delete profiles)

import { Hono } from 'hono';
import type { Env, Variables } from '../env';
import { isDiscordConfigured } from '../env';
import { requireAuth } from '../middleware/auth';
import { AuthProvider, type MeResponse, type ProfileSummary, type UnlinkProviderResponse } from '../shared/schemas';
import { listUserProviders, unlinkCredentialFromUser } from '../db/queries';
import { invalidateProfileListCache } from '../db/listCache';
import { deleteUserProfileIndexes, parseModSubmissionIds, parseProfileTags } from '../db/searchIndex';

export const meRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

meRoutes.use('*', requireAuth);

meRoutes.get('/', async (c) => {
  const user = c.get('user')!;

  const rows = await c.env.DB
    .prepare(
      `SELECT id, title, description, has_nsfw, mod_count, primary_hero,
              like_count, is_featured, created_at, updated_at,
              thumbnail_urls, heroes, tags, mod_submission_ids
         FROM published_profiles
        WHERE owner_user_id = ? AND deleted_at IS NULL
        ORDER BY created_at DESC`
    )
    .bind(user.id)
    .all<{
      id: string;
      title: string;
      description: string | null;
      has_nsfw: number;
      mod_count: number;
      primary_hero: string | null;
      like_count: number;
      is_featured: number;
      created_at: number;
      updated_at: number;
      thumbnail_urls: string | null;
      heroes: string | null;
      tags: string | null;
      mod_submission_ids: string | null;
    }>();

  function decodeStringArray(raw: string | null, max: number): string[] | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return null;
      const values = parsed.filter((s): s is string => typeof s === 'string').slice(0, max);
      return values.length > 0 ? values : null;
    } catch {
      return null;
    }
  }

  const profiles: ProfileSummary[] = rows.results.map((r) => ({
    id: r.id,
    title: r.title,
    description: r.description,
    has_nsfw: r.has_nsfw === 1,
    mod_count: r.mod_count,
    primary_hero: r.primary_hero,
    like_count: r.like_count,
    is_featured: r.is_featured === 1,
    created_at: r.created_at,
    updated_at: r.updated_at,
    owner: { id: user.id, display_name: user.display_name, avatar_url: user.avatar_url },
    thumbnail_urls: decodeStringArray(r.thumbnail_urls, 4),
    heroes: decodeStringArray(r.heroes, 8),
    tags: parseProfileTags(r.tags),
    mod_submission_ids: parseModSubmissionIds(r.mod_submission_ids),
  }));

  const body: MeResponse = { user, profiles, linked_providers: await listUserProviders(c.env, user.id) };
  return c.json(body);
});

meRoutes.delete('/providers/:provider', async (c) => {
  const provider = AuthProvider.safeParse(c.req.param('provider'));
  if (!provider.success) return c.json({ error: 'invalid provider' }, 400);
  const enabledProviders: AuthProvider[] = isDiscordConfigured(c.env) ? ['steam', 'discord'] : ['steam'];
  const result = await unlinkCredentialFromUser(c.env, c.get('user')!.id, provider.data, enabledProviders);
  if (result.status === 'last_provider') {
    return c.json({ error: 'Cannot unlink your only sign-in method' }, 400);
  }
  if (result.status === 'not_linked') return c.json({ error: 'Provider is not linked' }, 404);
  const body: UnlinkProviderResponse = { linked_providers: result.linked_providers };
  return c.json(body);
});

// Per-chunk like count. Each entry produces two statements (DELETE + UPDATE),
// so the per-batch statement count is 2 * ACCOUNT_DELETION_CHUNK — well under
// D1's batch ceiling at 50 (= 100 statements).
const ACCOUNT_DELETION_CHUNK = 50;

meRoutes.delete('/', async (c) => {
  const user = c.get('user')!;
  const now = Math.floor(Date.now() / 1000);

  // Find every like by this user so we can rebalance like_count one row at a
  // time. A heavy liker would blow past a single D1 batch otherwise.
  const likedRows = await c.env.DB
    .prepare(`SELECT profile_id FROM likes WHERE voter_user_id = ?`)
    .bind(user.id)
    .all<{ profile_id: string }>();
  const likedIds = likedRows.results.map((r) => r.profile_id);

  // Phase 1: rebalance like_count, chunked. Each chunk pairs the DELETE of
  // one like row with the matching like_count decrement inside the same
  // batch, so a chunk is atomic: either both land or both roll back. That
  // makes a retry safe — the next attempt's SELECT above only finds rows
  // whose decrement also hasn't been applied yet, so we can't double-count.
  // Using changes() mirrors the like/unlike endpoint exactly: the UPDATE's
  // delta reads the row count from the preceding DELETE (0 if the like was
  // gone by then, 1 normally), and the WHERE guards against underflow.
  for (let i = 0; i < likedIds.length; i += ACCOUNT_DELETION_CHUNK) {
    const slice = likedIds.slice(i, i + ACCOUNT_DELETION_CHUNK);
    await c.env.DB.batch(
      slice.flatMap((id) => [
        c.env.DB
          .prepare(`DELETE FROM likes WHERE profile_id = ? AND voter_user_id = ?`)
          .bind(id, user.id),
        c.env.DB
          .prepare(
            `UPDATE published_profiles
                SET like_count = like_count - changes()
              WHERE id = ? AND like_count >= changes()`
          )
          .bind(id),
      ])
    );
  }

  // Phase 2: terminal cleanup, one transaction. The DELETE FROM likes here
  // is a defensive sweep for rows that landed between Phase 1's SELECT and
  // now (a concurrent POST /like from another live session). Those rows
  // contribute a bounded +1 like_count drift each — preferable to leaving
  // orphaned like rows behind after the user is gone.
  //
  // We delete identity_credentials explicitly rather than relying on FK
  // ON DELETE CASCADE — D1 doesn't guarantee foreign_keys is on per session,
  // so the FK declarations stay as documentation but the code is correct
  // either way.
  // Reassign soft-deleted profiles to a non-PII tombstone user so deleting the
  // user row succeeds with D1 foreign keys enabled (published_profiles.owner_user_id
  // references users(id)) while preserving soft-deleted rows per ADR-014.
  await c.env.DB.batch([
    ...deleteUserProfileIndexes(c.env.DB, user.id),
    c.env.DB.prepare(
      `INSERT OR IGNORE INTO users (id, display_name, avatar_url, created_at, banned_at)
       VALUES ('usr_deleted', 'Deleted User', NULL, 0, 0)`
    ),
    c.env.DB
      .prepare(
        `UPDATE published_profiles
            SET owner_user_id = 'usr_deleted',
                deleted_at = COALESCE(deleted_at, ?)
          WHERE owner_user_id = ?`
      )
      .bind(now, user.id),
    // Catch-all for any like row Phase 1 didn't see (concurrent insert).
    c.env.DB.prepare(`DELETE FROM likes WHERE voter_user_id = ?`).bind(user.id),
    // Mark their open reports as resolved with a flag indicating reporter went away.
    c.env.DB
      .prepare(
        `UPDATE reports SET resolved_at = ?, resolution = 'reporter_deleted'
          WHERE reporter_user_id = ? AND resolved_at IS NULL`
      )
      .bind(now, user.id),
    // Explicit credential delete: works whether FK cascade fires or not.
    c.env.DB
      .prepare(`DELETE FROM identity_credentials WHERE user_id = ?`)
      .bind(user.id),
    // Finally hard-delete the user row.
    c.env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(user.id),
  ]);
  invalidateProfileListCache(c.env.DB);

  // Best-effort: invalidate the current session. We can't enumerate KV by
  // value, so other live sessions for this user expire naturally via TTL.
  const header = c.req.header('Authorization');
  if (header?.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    if (token) await c.env.SESSIONS.delete(token);
  }

  return c.body(null, 204);
});
