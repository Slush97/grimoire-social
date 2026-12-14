// /v1/profiles
//   GET    /                  - paginated list (sort=top|new|hero|featured)
//   GET    /:id               - detail (includes share_code, viewer_has_liked)
//   POST   /                  - publish; gated by PublishWindow DO
//   PATCH  /:id               - owner-only edit of title/description
//   PUT    /:id/contents      - owner-only replacement, preserves ID and likes
//   DELETE /:id               - owner-only soft delete

import { Hono, type Context } from 'hono';
import type { Env, Variables } from '../env';
import { requireAuth } from '../middleware/auth';
import { checkPublishWindow } from '../middleware/rateLimit';
import {
  ListProfilesQuery,
  PublishRequest,
  UpdateProfileRequest,
  UpdateProfileContentsRequest,
  type ListProfilesResponse,
  type ProfileDetail,
  type ProfileSummary,
  type PublishResponse,
  type UpdateProfileResponse,
} from '../shared/schemas';
import { newProfileId } from '../db/queries';
import {
  buildProfileListCacheKey,
  getListCacheTtlMs,
  invalidateProfileListCache,
  readProfileListCache,
  writeProfileListCache,
} from '../db/listCache';
import {
  buildFtsQuery,
  deleteProfileIndexes,
  parseModSubmissionIds,
  parseProfileTags,
  syncProfileIndexes,
} from '../db/searchIndex';
import {
  base64urlDecode,
  base64urlEncode,
  derivePortableMetadata,
  MAX_MODS,
  parsePortableProfile,
  PortableProfileError,
  PORTABLE_PROFILE_SHARE_PREFIX,
} from '../portable/portableProfile';

export const profileRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

const PAGE_SIZE = 20;
const PUBLIC_LIST_CACHE_CONTROL = 'public, max-age=60, s-maxage=60, stale-while-revalidate=30';

async function hydrateViewerLikes(
  db: D1Database,
  viewerId: string,
  profiles: ProfileSummary[]
): Promise<ProfileSummary[]> {
  if (profiles.length === 0) return [];
  const ids = profiles.map((p) => p.id);
  const placeholders = ids.map(() => '?').join(', ');
  const liked = await db
    .prepare(
      `SELECT profile_id FROM likes
        WHERE voter_user_id = ? AND profile_id IN (${placeholders})`
    )
    .bind(viewerId, ...ids)
    .all<{ profile_id: string }>();
  const likedIds = new Set(liked.results.map((r) => r.profile_id));
  return profiles.map((p) => ({ ...p, viewer_has_liked: likedIds.has(p.id) }));
}

/** Decode the JSON-encoded thumbnail_urls column into an array of strings.
 *  Tolerates malformed rows (returns null) so a single bad row can't 500 the
 *  whole list response. */
function parseThumbnailUrls(raw: string | null): string[] | null {
  return parseJsonStringArray(raw, 4);
}

/** Same shape as parseThumbnailUrls but used for the heroes column. Keeping
 *  them factored separately makes future per-column validation easier. */
function parseHeroes(raw: string | null): string[] | null {
  return parseJsonStringArray(raw, 8);
}

function parseJsonStringArray(raw: string | null, max: number): string[] | null {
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

profileRoutes.get('/', async (c) => {
  const params = new URL(c.req.url).searchParams;
  const parsed = ListProfilesQuery.safeParse({
    ...Object.fromEntries(params),
    tags: params.has('tags') ? params.getAll('tags') : undefined,
  });
  if (!parsed.success) {
    return c.json({ error: 'invalid query', issues: parsed.error.flatten() }, 400);
  }
  const { sort, hero, hideNsfw, page, tags, q } = parsed.data;
  const offset = (page - 1) * PAGE_SIZE;
  const hasAuthHeader = Boolean(c.req.header('Authorization'));
  const viewer = c.get('user');

  const applyListCacheHeaders = () => {
    c.header('Vary', 'Authorization');
    c.header(
      'Cache-Control',
      hasAuthHeader ? 'private, no-store' : PUBLIC_LIST_CACHE_CONTROL
    );
  };

  const ftsQuery = q ? buildFtsQuery(q) : null;
  if (params.has('q') && !ftsQuery) {
    applyListCacheHeaders();
    return c.json({ page, page_size: PAGE_SIZE, total: 0, profiles: [] } satisfies ListProfilesResponse);
  }

  // Skip the in-isolate cache for free-text search so arbitrary queries cannot
  // churn out the hot browse pages.
  const cacheTtlMs = ftsQuery ? 0 : getListCacheTtlMs(c.env);
  const cacheKey = cacheTtlMs > 0
    ? buildProfileListCacheKey({ sort, hero, hideNsfw, page, tags })
    : null;

  if (cacheKey) {
    const cached = readProfileListCache(c.env.DB, cacheKey);
    if (cached) {
      const profiles = viewer
        ? await hydrateViewerLikes(c.env.DB, viewer.id, cached.profiles)
        : cached.profiles;
      applyListCacheHeaders();
      return c.json({
        page,
        page_size: PAGE_SIZE,
        total: cached.total,
        profiles,
      } satisfies ListProfilesResponse);
    }
  }

  const searchJoin = ftsQuery
    ? 'JOIN published_profiles_fts fts ON fts.profile_id = p.id'
    : '';

  // Build ORDER BY clause. Partial indexes in migration 0006 cover top, new,
  // and featured (including the `id ASC` tiebreaker and `has_nsfw` filter) so
  // SQLite streams rows without an ephemeral temp B-tree.
  let orderBy = 'p.like_count DESC, p.created_at DESC, p.id ASC';
  const orderBinds: unknown[] = [];
  if (sort === 'new') orderBy = 'p.created_at DESC, p.id ASC';
  if (sort === 'featured') orderBy = 'p.is_featured DESC, p.updated_at DESC, p.id ASC';
  if (sort === 'trending') {
    const nowSec = Math.floor(Date.now() / 1000);
    orderBy =
      '(CAST(p.like_count + 1 AS REAL) / ((CASE WHEN ? > p.created_at THEN (? - p.created_at) / 86400.0 ELSE 0.0 END) + 3.0)) DESC, p.created_at DESC, p.id ASC';
    orderBinds.push(nowSec, nowSec);
  }

  const filterConditions: string[] = [];
  const binds: unknown[] = [];
  if (hero) {
    filterConditions.push('EXISTS (SELECT 1 FROM profile_heroes ph WHERE ph.profile_id = p.id AND ph.hero = ?)');
    binds.push(hero);
  } else if (sort === 'hero') {
    filterConditions.push('p.primary_hero IS NOT NULL');
  }
  for (const tag of tags ?? []) {
    filterConditions.push('EXISTS (SELECT 1 FROM profile_tags pt WHERE pt.profile_id = p.id AND pt.tag = ?)');
    binds.push(tag);
  }
  if (ftsQuery) {
    filterConditions.push('published_profiles_fts MATCH ?');
    binds.push(ftsQuery);
  }
  if (hideNsfw) {
    filterConditions.push('p.has_nsfw = 0');
  }
  if (sort === 'featured') {
    filterConditions.push('p.is_featured = 1');
  }

  const listWhere = ['p.deleted_at IS NULL', 'u.banned_at IS NULL', ...filterConditions].join(' AND ');
  // Exclude banned owners via the partial `idx_users_banned` index instead of
  // joining `users` on every row in COUNT(*), cutting COUNT(*) row reads in half.
  const countWhere = [
    'p.deleted_at IS NULL',
    'p.owner_user_id NOT IN (SELECT id FROM users WHERE banned_at IS NOT NULL)',
    ...filterConditions,
  ].join(' AND ');

  // When the request is authenticated we LEFT JOIN the viewer's like rows so
  // a cache miss still stays a single list round-trip. The signed-out path
  // skips the join entirely.
  const viewerJoin = viewer
    ? `LEFT JOIN likes vl
         ON vl.profile_id = p.id AND vl.voter_user_id = ?`
    : '';
  const viewerCol = viewer
    ? ', (vl.profile_id IS NOT NULL) AS viewer_has_liked'
    : ', NULL AS viewer_has_liked';
  const viewerBinds = viewer ? [viewer.id] : [];

  const rows = await c.env.DB
    .prepare(
      `SELECT p.id, p.title, p.description, p.has_nsfw, p.mod_count,
              p.primary_hero, p.like_count, p.is_featured,
              p.created_at, p.updated_at, p.thumbnail_urls, p.heroes, p.tags, p.mod_submission_ids,
              u.id AS owner_id, u.display_name AS owner_name, u.avatar_url AS owner_avatar
              ${viewerCol}
         FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id
         ${viewerJoin}
         ${searchJoin}
        WHERE ${listWhere}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?`
    )
    .bind(...viewerBinds, ...binds, ...orderBinds, PAGE_SIZE, offset)
    .all<{
      id: string; title: string; description: string | null;
      has_nsfw: number; mod_count: number; primary_hero: string | null;
      like_count: number; is_featured: number;
      created_at: number; updated_at: number;
      thumbnail_urls: string | null; heroes: string | null;
      tags: string | null; mod_submission_ids: string | null;
      owner_id: string; owner_name: string; owner_avatar: string | null;
      viewer_has_liked: number | null;
    }>();

  // Short-circuit COUNT(*) whenever the returned page already proves the total
  // (page 1 with fewer than PAGE_SIZE rows, or a non-empty final page).
  let totalCount: number;
  if (rows.results.length < PAGE_SIZE && (page === 1 || rows.results.length > 0)) {
    totalCount = offset + rows.results.length;
  } else {
    const total = await c.env.DB
      .prepare(`SELECT COUNT(*) AS n FROM published_profiles p ${searchJoin} WHERE ${countWhere}`)
      .bind(...binds)
      .first<{ n: number }>();
    totalCount = total?.n ?? 0;
  }

  const baseProfiles: ProfileSummary[] = rows.results.map((r) => ({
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
    owner: { id: r.owner_id, display_name: r.owner_name, avatar_url: r.owner_avatar },
    thumbnail_urls: parseThumbnailUrls(r.thumbnail_urls),
    heroes: parseHeroes(r.heroes),
    tags: parseProfileTags(r.tags),
    mod_submission_ids: parseModSubmissionIds(r.mod_submission_ids),
    viewer_has_liked: null,
  }));

  if (cacheKey) {
    writeProfileListCache(c.env.DB, cacheKey, { total: totalCount, profiles: baseProfiles }, cacheTtlMs);
  }

  const profiles: ProfileSummary[] = viewer
    ? baseProfiles.map((p, idx) => ({
        ...p,
        viewer_has_liked: rows.results[idx]?.viewer_has_liked === 1,
      }))
    : baseProfiles;

  const body: ListProfilesResponse = {
    page,
    page_size: PAGE_SIZE,
    total: totalCount,
    profiles,
  };
  applyListCacheHeaders();
  return c.json(body);
});

profileRoutes.get('/:id', async (c) => {
  const id = c.req.param('id');
  const row = await c.env.DB
    .prepare(
      `SELECT p.id, p.title, p.description, p.has_nsfw, p.mod_count,
              p.primary_hero, p.like_count, p.is_featured,
              p.created_at, p.updated_at, p.profile_blob,
              p.thumbnail_urls, p.heroes, p.tags, p.mod_submission_ids,
              u.id AS owner_id, u.display_name AS owner_name, u.avatar_url AS owner_avatar
         FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id
        WHERE p.id = ? AND p.deleted_at IS NULL AND u.banned_at IS NULL`
    )
    .bind(id)
    .first<{
      id: string; title: string; description: string | null;
      has_nsfw: number; mod_count: number; primary_hero: string | null;
      like_count: number; is_featured: number;
      created_at: number; updated_at: number; profile_blob: ArrayBuffer;
      thumbnail_urls: string | null; heroes: string | null;
      tags: string | null; mod_submission_ids: string | null;
      owner_id: string; owner_name: string; owner_avatar: string | null;
    }>();
  if (!row) return c.json({ error: 'not found' }, 404);

  const viewer = c.get('user');
  let viewerHasLiked: boolean | null = null;
  if (viewer) {
    const like = await c.env.DB
      .prepare(`SELECT 1 FROM likes WHERE profile_id = ? AND voter_user_id = ?`)
      .bind(row.id, viewer.id)
      .first();
    viewerHasLiked = like !== null;
  }

  // Re-encode blob to share code: the DB stores the already-gzipped bytes,
  // so we just base64url them and re-add the mp1: prefix.
  const blobBytes = new Uint8Array(row.profile_blob);
  const shareCode = `${PORTABLE_PROFILE_SHARE_PREFIX}${base64urlEncode(blobBytes)}`;

  const detail: ProfileDetail = {
    id: row.id,
    title: row.title,
    description: row.description,
    has_nsfw: row.has_nsfw === 1,
    mod_count: row.mod_count,
    primary_hero: row.primary_hero,
    like_count: row.like_count,
    is_featured: row.is_featured === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
    owner: { id: row.owner_id, display_name: row.owner_name, avatar_url: row.owner_avatar },
    share_code: shareCode,
    viewer_has_liked: viewerHasLiked,
    thumbnail_urls: parseThumbnailUrls(row.thumbnail_urls),
    heroes: parseHeroes(row.heroes),
    tags: parseProfileTags(row.tags),
    mod_submission_ids: parseModSubmissionIds(row.mod_submission_ids),
  };
  return c.json(detail);
});

profileRoutes.post('/', requireAuth, async (c) => {
  const user = c.get('user')!;

  // Validate first, then consume the publish window. A malformed body or an
  // oversized blob should NOT burn the user's 10-minute cooldown — that turned
  // a typo into a 10-minute lockout in earlier iterations.
  const body = await c.req.json().catch(() => null);
  const parsed = PublishRequest.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'invalid body', issues: parsed.error.flatten() }, 400);
  }
  const { title, description, share_code, tags } = parsed.data;

  // Decompress + validate the share code. The parser enforces the inflated
  // 256 KB cap; we also keep the compressed-byte cap below as a cheap upstream
  // gate on storage size (well above any legitimate profile, well below any
  // memory concern).
  if (!share_code.startsWith(PORTABLE_PROFILE_SHARE_PREFIX)) {
    return c.json({ error: 'unsupported share code format' }, 400);
  }
  const blobBytes = base64urlDecode(share_code.slice(PORTABLE_PROFILE_SHARE_PREFIX.length));
  if (blobBytes.byteLength > 64 * 1024) {
    return c.json({ error: 'share code too large' }, 413);
  }

  let portable;
  try {
    portable = await parsePortableProfile(share_code);
  } catch (err) {
    if (err instanceof PortableProfileError) {
      return c.json({ error: err.message }, 400);
    }
    throw err;
  }
  if (portable.mods.length > MAX_MODS) {
    return c.json({ error: `mod count ${portable.mods.length} exceeds ${MAX_MODS} cap` }, 400);
  }

  // Per-user 10-minute publish gate (ADR-004). Consumed only after the body
  // and blob are known to be acceptable, so failures don't lock the user out.
  const limited = await checkPublishWindow(c, user.id, 'publish');
  if (limited) return limited;

  const derived = derivePortableMetadata(portable, title);

  const id = newProfileId();
  const now = Math.floor(Date.now() / 1000);
  const thumbnailUrlsJson = derived.thumbnail_urls.length > 0
    ? JSON.stringify(derived.thumbnail_urls)
    : null;
  const heroesJson = derived.heroes.length > 0
    ? JSON.stringify(derived.heroes)
    : null;
  // Coerce empty-string description to null so the wire shape stays uniform:
  // older clients sent "" instead of omitting the field, and the UI guard
  // (`p.description && ...`) treated "" as no description anyway. The PATCH
  // path already does this; mirror it here.
  const normalizedDescription = description && description.length > 0 ? description : null;
  await c.env.DB.batch([c.env.DB
    .prepare(
      `INSERT INTO published_profiles
         (id, owner_user_id, title, description, has_nsfw, mod_count,
          primary_hero, profile_blob, like_count, is_featured,
          created_at, updated_at, thumbnail_urls, heroes, tags, mod_submission_ids)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id, user.id, title, normalizedDescription,
      derived.has_nsfw ? 1 : 0, derived.mod_count, derived.primary_hero,
      blobBytes, now, now, thumbnailUrlsJson, heroesJson,
      tags?.length ? JSON.stringify(tags) : null,
      derived.mod_submission_ids.length ? JSON.stringify(derived.mod_submission_ids) : null
    ), ...syncProfileIndexes(c.env.DB, id)]);
  invalidateProfileListCache(c.env.DB);

  const response: PublishResponse = {
    id,
    title,
    description: normalizedDescription,
    has_nsfw: derived.has_nsfw,
    mod_count: derived.mod_count,
    primary_hero: derived.primary_hero,
    like_count: 0,
    is_featured: false,
    created_at: now,
    updated_at: now,
    owner: { id: user.id, display_name: user.display_name, avatar_url: user.avatar_url },
    share_code,
    viewer_has_liked: false,
    thumbnail_urls: derived.thumbnail_urls,
    heroes: derived.heroes,
    tags: tags?.length ? tags : null,
    mod_submission_ids: derived.mod_submission_ids.length ? derived.mod_submission_ids : null,
  };
  return c.json(response, 201);
});

async function updatePublishedProfile(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  replaceContents: boolean
) {
  const user = c.get('user')!;
  const id = c.req.param('id');

  const body = await c.req.json().catch(() => null);
  const parsed = replaceContents
    ? UpdateProfileContentsRequest.safeParse(body)
    : UpdateProfileRequest.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'invalid body', issues: parsed.error.flatten() }, 400);
  }
  const { title, description, tags } = parsed.data;
  const shareCode = 'share_code' in parsed.data && typeof parsed.data.share_code === 'string'
    ? parsed.data.share_code
    : undefined;
  if (title === undefined && description === undefined && shareCode === undefined && tags === undefined) {
    return c.json({ error: 'no fields to update' }, 400);
  }

  // Load the full row up front so we can authorize, decide what to touch,
  // and rebuild the full ProfileDetail response in one round-trip path.
  const row = await c.env.DB
    .prepare(
      `SELECT p.id, p.owner_user_id, p.title, p.description, p.has_nsfw, p.mod_count,
              p.primary_hero, p.like_count, p.is_featured,
              p.created_at, p.updated_at, p.profile_blob,
              p.thumbnail_urls, p.heroes, p.tags, p.mod_submission_ids,
              u.id AS owner_id, u.display_name AS owner_name, u.avatar_url AS owner_avatar
         FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id
        WHERE p.id = ? AND p.deleted_at IS NULL AND u.banned_at IS NULL`
    )
    .bind(id)
    .first<{
      id: string; owner_user_id: string; title: string; description: string | null;
      has_nsfw: number; mod_count: number; primary_hero: string | null;
      like_count: number; is_featured: number;
      created_at: number; updated_at: number; profile_blob: ArrayBuffer;
      thumbnail_urls: string | null; heroes: string | null;
      tags: string | null; mod_submission_ids: string | null;
      owner_id: string; owner_name: string; owner_avatar: string | null;
    }>();
  if (!row) return c.json({ error: 'not found' }, 404);
  if (row.owner_user_id !== user.id) return c.json({ error: 'not allowed' }, 403);

  let replacement = null;
  if (shareCode !== undefined) {
    if (!shareCode.startsWith(PORTABLE_PROFILE_SHARE_PREFIX)) {
      return c.json({ error: 'unsupported share code format' }, 400);
    }
    let blobBytes;
    try {
      blobBytes = base64urlDecode(shareCode.slice(PORTABLE_PROFILE_SHARE_PREFIX.length));
    } catch {
      return c.json({ error: 'invalid share code encoding' }, 400);
    }
    if (blobBytes.byteLength > 64 * 1024) {
      return c.json({ error: 'share code too large' }, 413);
    }
    let portable;
    try {
      portable = await parsePortableProfile(shareCode);
    } catch (err) {
      if (err instanceof PortableProfileError) return c.json({ error: err.message }, 400);
      throw err;
    }
    if (portable.mods.length === 0 || portable.mods.length > MAX_MODS) {
      return c.json({ error: `mod count must be between 1 and ${MAX_MODS}` }, 400);
    }
    const limited = await checkPublishWindow(c, user.id, 'publish');
    if (limited) return limited;
    replacement = { blobBytes, derived: derivePortableMetadata(portable, title ?? row.title) };
  }

  const now = Math.floor(Date.now() / 1000);
  const nextTitle = title ?? row.title;
  // description can be set, cleared (empty string after trim -> stored as null),
  // or left alone (undefined -> keep current).
  let nextDescription: string | null;
  if (description === undefined) {
    nextDescription = row.description;
  } else if (description === null || description.length === 0) {
    nextDescription = null;
  } else {
    nextDescription = description;
  }

  const tagsSetSql = tags !== undefined ? ', tags = ?' : '';
  const tagsBind = tags !== undefined ? [tags.length ? JSON.stringify(tags) : null] : [];
  let update;
  if (replacement) {
    const { blobBytes, derived } = replacement;
    update = c.env.DB.prepare(
      `UPDATE published_profiles
          SET title = ?, description = ?, updated_at = ?, profile_blob = ?,
              has_nsfw = ?, mod_count = ?, primary_hero = ?, thumbnail_urls = ?, heroes = ?,
              mod_submission_ids = ?${tagsSetSql}
        WHERE id = ? AND owner_user_id = ? AND deleted_at IS NULL
        RETURNING like_count, tags`
    ).bind(
      nextTitle, nextDescription, now, blobBytes,
      derived.has_nsfw ? 1 : 0, derived.mod_count, derived.primary_hero,
      JSON.stringify(derived.thumbnail_urls), JSON.stringify(derived.heroes),
      derived.mod_submission_ids.length ? JSON.stringify(derived.mod_submission_ids) : null,
      ...tagsBind,
      id, user.id
    );
  } else {
    update = c.env.DB
      .prepare(
        `UPDATE published_profiles
            SET title = ?, description = ?, updated_at = ?${tagsSetSql}
          WHERE id = ? AND owner_user_id = ? AND deleted_at IS NULL
          RETURNING like_count, tags`
      )
      .bind(nextTitle, nextDescription, now, ...tagsBind, id, user.id);
  }
  const [written] = await c.env.DB.batch<{ like_count: number; tags: string | null }>([
    update, ...syncProfileIndexes(c.env.DB, row.id),
  ]);
  const updated = written.results[0];
  if (!updated) return c.json({ error: 'not found' }, 404);
  invalidateProfileListCache(c.env.DB);

  // Mirror GET /:id so the client can swap its cached row in place.
  const blobBytes = replacement?.blobBytes ?? new Uint8Array(row.profile_blob);
  const nextShareCode = `${PORTABLE_PROFILE_SHARE_PREFIX}${base64urlEncode(blobBytes)}`;
  const response: UpdateProfileResponse = {
    id: row.id,
    title: nextTitle,
    description: nextDescription,
    has_nsfw: replacement?.derived.has_nsfw ?? row.has_nsfw === 1,
    mod_count: replacement?.derived.mod_count ?? row.mod_count,
    primary_hero: replacement ? replacement.derived.primary_hero : row.primary_hero,
    like_count: updated.like_count,
    is_featured: row.is_featured === 1,
    created_at: row.created_at,
    updated_at: now,
    owner: { id: row.owner_id, display_name: row.owner_name, avatar_url: row.owner_avatar },
    share_code: nextShareCode,
    // Editing doesn't change like state; the client already knows it.
    viewer_has_liked: null,
    thumbnail_urls: replacement?.derived.thumbnail_urls ?? parseThumbnailUrls(row.thumbnail_urls),
    heroes: replacement?.derived.heroes ?? parseHeroes(row.heroes),
    tags: parseProfileTags(updated.tags),
    mod_submission_ids: replacement
      ? replacement.derived.mod_submission_ids.length ? replacement.derived.mod_submission_ids : null
      : parseModSubmissionIds(row.mod_submission_ids),
  };
  return c.json(response);
}

profileRoutes.patch('/:id', requireAuth, (c) => updatePublishedProfile(c, false));
profileRoutes.put('/:id/contents', requireAuth, (c) => updatePublishedProfile(c, true));

profileRoutes.delete('/:id', requireAuth, async (c) => {
  const user = c.get('user')!;
  const id = c.req.param('id');
  const now = Math.floor(Date.now() / 1000);

  const row = await c.env.DB
    .prepare(`SELECT owner_user_id FROM published_profiles WHERE id = ? AND deleted_at IS NULL`)
    .bind(id)
    .first<{ owner_user_id: string }>();
  if (!row) return c.json({ error: 'not found' }, 404);
  if (row.owner_user_id !== user.id) return c.json({ error: 'not allowed' }, 403);

  await c.env.DB.batch([c.env.DB
    .prepare(`UPDATE published_profiles SET deleted_at = ? WHERE id = ?`)
    .bind(now, id), ...deleteProfileIndexes(c.env.DB, id)]);
  invalidateProfileListCache(c.env.DB);
  return c.body(null, 204);
});

