import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import app from '../src/app.ts';
import {
  buildProfileListCacheKey,
  readProfileListCache,
  writeProfileListCache,
} from '../src/db/listCache.ts';
import { ListProfilesResponse, ProfileDetail } from '../packages/social-types/src/schemas.ts';
import { sqliteD1 } from './helpers/d1.mjs';

const migrations = new URL('../migrations/', import.meta.url);
const migrationFiles = readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort();

const encode = (mods = [{
  source: 'gamebanana',
  ref: { submissionId: 123, fileId: 456 },
  enabled: true,
  priority: 0,
  hint: { name: 'Haze', nsfw: false },
}]) => `mp1:${gzipSync(JSON.stringify({
  format: 'mod-profile',
  schemaVersion: '1.0',
  game: { steamAppId: 1422450 },
  exportedAt: '2026-12-13T00:00:00Z',
  exportedBy: { tool: 'Grimoire', version: '1.35.0' },
  profile: { name: 'Loadout' },
  mods,
})).toString('base64url')}`;

function createFixture(t, { cacheTtlSeconds } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of migrationFiles) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  db.exec(`INSERT INTO users (id, display_name, created_at) VALUES
    ('owner', 'Nebula Curator', 1), ('viewer', 'Viewer One', 1)`);

  const preparedSql = [];
  const rawD1 = sqliteD1(db);
  const countingD1 = {
    prepare(sql) {
      preparedSql.push(sql);
      return rawD1.prepare(sql);
    },
    batch(statements) {
      return rawD1.batch(statements);
    },
  };

  const env = {
    DB: countingD1,
    ADMIN_TOKEN: 'admin',
    STEAM_REALM: 'https://example.test',
    STEAM_RETURN_TO: 'https://example.test/v1/auth/steam/callback',
    SESSION_TTL_SECONDS: '2592000',
    STEAM_API_KEY: 'test-key',
    ...(cacheTtlSeconds === undefined ? {} : { LIST_CACHE_TTL_SECONDS: String(cacheTtlSeconds) }),
    SESSIONS: {
      async get(token) {
        if (token === 'admin') return null;
        return { user_id: token, exp: 9999999999 };
      },
      async delete() {},
    },
    LIKE_RL: { async limit() { return { success: true }; } },
    AUTH_RL: { async limit() { return { success: true }; } },
    PUBLISH_WINDOW: {
      idFromName(id) { return id; },
      get() { return { async fetch() { return new Response(null, { status: 200 }); } }; },
    },
  };

  const request = (path, { method = 'GET', body, token } = {}) => app.request(`/v1${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, env);

  const publish = async (body = {}, token = 'owner') => {
    const res = await request('/profiles', {
      method: 'POST',
      token,
      body: { title: 'Aurora pack', share_code: encode(), ...body },
    });
    assert.equal(res.status, 201, await res.clone().text());
    return ProfileDetail.parse(await res.json());
  };

  const resetQueryLog = () => { preparedSql.length = 0; };

  return { db, env, request, publish, preparedSql, resetQueryLog };
}

test('migration 0006 indexes eliminate temp B-tree sorts and avoid full user scans', (t) => {
  const f = createFixture(t);
  const plans = [
    [
      'new all',
      `SELECT p.id, u.display_name FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id
        WHERE p.deleted_at IS NULL AND u.banned_at IS NULL
        ORDER BY p.created_at DESC, p.id ASC LIMIT 20 OFFSET 0`,
      'idx_profiles_new_id',
    ],
    [
      'new hideNsfw',
      `SELECT p.id, u.display_name FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id
        WHERE p.deleted_at IS NULL AND u.banned_at IS NULL AND p.has_nsfw = 0
        ORDER BY p.created_at DESC, p.id ASC LIMIT 20 OFFSET 0`,
      'idx_profiles_new_sfw_id',
    ],
    [
      'top all',
      `SELECT p.id, u.display_name FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id
        WHERE p.deleted_at IS NULL AND u.banned_at IS NULL
        ORDER BY p.like_count DESC, p.created_at DESC, p.id ASC LIMIT 20 OFFSET 0`,
      'idx_profiles_top_id',
    ],
    [
      'top hideNsfw',
      `SELECT p.id, u.display_name FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id
        WHERE p.deleted_at IS NULL AND u.banned_at IS NULL AND p.has_nsfw = 0
        ORDER BY p.like_count DESC, p.created_at DESC, p.id ASC LIMIT 20 OFFSET 0`,
      'idx_profiles_top_sfw_id',
    ],
    [
      'featured',
      `SELECT p.id, u.display_name FROM published_profiles p
         JOIN users u ON u.id = p.owner_user_id
        WHERE p.deleted_at IS NULL AND u.banned_at IS NULL AND p.is_featured = 1
        ORDER BY p.is_featured DESC, p.updated_at DESC, p.id ASC LIMIT 20 OFFSET 0`,
      'idx_profiles_featured_id',
    ],
  ];

  for (const [label, sql, expectedIndex] of plans) {
    const details = f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail));
    const joined = details.join('\n');
    assert.ok(joined.includes(expectedIndex), `${label} should use ${expectedIndex}, got:\n${joined}`);
    assert.ok(!joined.includes('TEMP B-TREE'), `${label} should not use a temp B-tree, got:\n${joined}`);
  }

  const countPlan = f.db.prepare(
    `EXPLAIN QUERY PLAN
     SELECT COUNT(*) AS n FROM published_profiles p
      WHERE p.deleted_at IS NULL
        AND p.owner_user_id NOT IN (SELECT id FROM users WHERE banned_at IS NOT NULL)`
  ).all().map((row) => String(row.detail)).join('\n');
  assert.ok(countPlan.includes('idx_users_banned'), `COUNT(*) should use idx_users_banned, got:\n${countPlan}`);
});

test('GET /v1/profiles skips COUNT(*) on partial pages and runs it only when needed', async (t) => {
  const f = createFixture(t);
  await f.publish({ title: 'First' });
  await f.publish({ title: 'Second' });

  f.resetQueryLog();
  const res = await f.request('/profiles?sort=new');
  assert.equal(res.status, 200);
  const body = ListProfilesResponse.parse(await res.json());
  assert.equal(body.total, 2);
  assert.equal(body.profiles.length, 2);
  assert.equal(
    f.preparedSql.filter((sql) => sql.includes('COUNT(*)')).length,
    0,
    'page 1 with fewer than PAGE_SIZE rows should not run COUNT(*)'
  );

  // Page 2 with 0 rows still needs COUNT(*) to report the true total.
  f.resetQueryLog();
  const emptyPage2 = await f.request('/profiles?sort=new&page=2');
  assert.equal(emptyPage2.status, 200);
  const page2Body = ListProfilesResponse.parse(await emptyPage2.json());
  assert.equal(page2Body.total, 2);
  assert.equal(page2Body.profiles.length, 0);
  assert.equal(f.preparedSql.filter((sql) => sql.includes('COUNT(*)')).length, 1);
});

test('Cache-Control and Vary headers allow public edge caching only on anonymous public reads', async (t) => {
  const f = createFixture(t, { cacheTtlSeconds: 60 });
  await f.publish({ title: 'Cached Pack' });

  const anonRes = await f.request('/profiles?sort=new');
  assert.equal(anonRes.status, 200);
  assert.match(anonRes.headers.get('Cache-Control') ?? '', /public.*max-age=60/);
  assert.equal(anonRes.headers.get('Vary'), 'Authorization');

  const authedRes = await f.request('/profiles?sort=new', { token: 'viewer' });
  assert.equal(authedRes.status, 200);
  assert.equal(authedRes.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(authedRes.headers.get('Vary'), 'Authorization');

  const badQueryRes = await f.request('/profiles?sort=bogus');
  assert.equal(badQueryRes.status, 400);
  assert.equal(badQueryRes.headers.get('Cache-Control'), 'private, no-store');

  const meRes = await f.request('/me', { token: 'owner' });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.headers.get('Cache-Control'), 'private, no-store');

  const providersRes = await f.request('/auth/providers');
  assert.equal(providersRes.status, 200);
  assert.match(providersRes.headers.get('Cache-Control') ?? '', /public.*max-age=300/);
});

test('in-isolate list cache avoids D1 reads on anonymous hits, hydrates only likes for authed hits, and invalidates on writes', async (t) => {
  const f = createFixture(t, { cacheTtlSeconds: 60 });
  const p1 = await f.publish({ title: 'Pack One' });
  const p2 = await f.publish({ title: 'Pack Two' });

  // First anonymous request populates the cache.
  f.resetQueryLog();
  const first = ListProfilesResponse.parse(await (await f.request('/profiles?sort=new')).json());
  assert.equal(first.total, 2);
  assert.equal(f.preparedSql.length, 1);

  // Second anonymous request serves from in-isolate cache with zero D1 queries.
  f.resetQueryLog();
  const second = ListProfilesResponse.parse(await (await f.request('/profiles?sort=new')).json());
  assert.equal(second.total, 2);
  assert.equal(second.profiles[0].viewer_has_liked, null);
  assert.equal(f.preparedSql.length, 0);

  // Like p1 as viewer (this also invalidates the cache).
  const likeRes = await f.request(`/profiles/${p1.id}/like`, { method: 'POST', token: 'viewer' });
  assert.equal(likeRes.status, 200);

  // Repopulate cache via anonymous request so we can test authenticated cache hit.
  const afterLikeAnon = ListProfilesResponse.parse(await (await f.request('/profiles?sort=new')).json());
  assert.equal(afterLikeAnon.profiles.find((p) => p.id === p1.id)?.like_count, 1);

  // Authenticated hit: only optionalAuth user lookup + targeted likes lookup (no published_profiles query).
  f.resetQueryLog();
  const authed = ListProfilesResponse.parse(
    await (await f.request('/profiles?sort=new', { token: 'viewer' })).json()
  );
  assert.equal(authed.profiles.find((p) => p.id === p1.id)?.viewer_has_liked, true);
  assert.equal(authed.profiles.find((p) => p.id === p2.id)?.viewer_has_liked, false);
  assert.equal(
    f.preparedSql.filter((sql) => sql.includes('published_profiles')).length,
    0,
    'authenticated cache hit must not query published_profiles'
  );
  assert.equal(
    f.preparedSql.filter((sql) => sql.includes('FROM likes')).length,
    1,
    'authenticated cache hit should hydrate viewer likes via a single likes query'
  );

  // Cached anonymous payload was not mutated by the authenticated read.
  f.resetQueryLog();
  const thirdAnon = ListProfilesResponse.parse(await (await f.request('/profiles?sort=new')).json());
  assert.equal(thirdAnon.profiles.every((p) => p.viewer_has_liked === null), true);
  assert.equal(f.preparedSql.length, 0);

  // Free-text search bypasses the in-isolate cache so arbitrary terms cannot churn hot pages.
  f.resetQueryLog();
  const search1 = ListProfilesResponse.parse(await (await f.request('/profiles?q=Pack')).json());
  const search2 = ListProfilesResponse.parse(await (await f.request('/profiles?q=Pack')).json());
  assert.equal(search1.total, 2);
  assert.equal(search2.total, 2);
  assert.ok(f.preparedSql.length >= 2);

  // Publish invalidates the cache immediately.
  await f.publish({ title: 'Pack Three' });
  const afterPublish = ListProfilesResponse.parse(await (await f.request('/profiles?sort=new')).json());
  assert.equal(afterPublish.total, 3);
});

test('in-isolate list cache expires entries after TTL and evicts oldest beyond cap', () => {
  const fakeDb = {};
  const key = buildProfileListCacheKey({ sort: 'new', hideNsfw: false, page: 1 });
  writeProfileListCache(fakeDb, key, { total: 1, profiles: [] }, 60_000, 1_000);
  assert.deepEqual(readProfileListCache(fakeDb, key, 60_999), { total: 1, profiles: [] });
  assert.equal(readProfileListCache(fakeDb, key, 61_000), null);

  for (let i = 0; i < 80; i++) {
    writeProfileListCache(
      fakeDb,
      buildProfileListCacheKey({ sort: 'new', hideNsfw: false, page: i + 1 }),
      { total: i, profiles: [] },
      60_000,
      1_000 + i
    );
  }
  // Oldest keys were evicted when exceeding MAX_CACHE_ENTRIES (64); newest remain.
  assert.equal(
    readProfileListCache(fakeDb, buildProfileListCacheKey({ sort: 'new', hideNsfw: false, page: 1 }), 2_000),
    null
  );
  assert.deepEqual(
    readProfileListCache(fakeDb, buildProfileListCacheKey({ sort: 'new', hideNsfw: false, page: 80 }), 2_000),
    { total: 79, profiles: [] }
  );
});

test('GET /v1/admin/stats computes counts in 4 single-pass queries', async (t) => {
  const f = createFixture(t);
  const now = Math.floor(Date.now() / 1000);
  f.db.prepare('INSERT INTO users (id, display_name, created_at, banned_at) VALUES (?, ?, ?, ?)')
    .run('banned_u', 'Banned', now - 100, now - 50);
  const p1 = await f.publish({ title: 'Featured Pack' });
  const p2 = await f.publish({ title: 'Deleted Pack' });
  assert.equal((await f.request(`/admin/profiles/${p1.id}/feature`, { method: 'POST', body: { featured: true }, token: 'admin' })).status, 200);
  assert.equal((await f.request(`/admin/profiles/${p2.id}/delete`, { method: 'POST', body: {}, token: 'admin' })).status, 200);
  assert.equal((await f.request(`/profiles/${p1.id}/like`, { method: 'POST', token: 'viewer' })).status, 200);
  f.db.prepare('INSERT INTO reports (profile_id, reporter_user_id, reason, created_at) VALUES (?, ?, ?, ?)')
    .run(p1.id, 'viewer', 'test', now - 10);

  f.resetQueryLog();
  const res = await f.request('/admin/stats', { token: 'admin' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  const stats = await res.json();
  assert.deepEqual(stats, {
    users: { total: 3, banned: 1, new_24h: 1 },
    profiles: { total: 2, deleted: 1, featured: 1, new_24h: 2 },
    likes: { total: 1, new_24h: 1 },
    reports: { open: 1, total: 1, new_24h: 1 },
  });
  assert.equal(f.preparedSql.length, 4, 'admin/stats should run exactly 4 table-aggregate queries');
});
