import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { optionalAuth } from '../src/middleware/auth.ts';
import { profileRoutes } from '../src/routes/profiles.ts';
import { meRoutes } from '../src/routes/me.ts';
import { adminRoutes } from '../src/routes/admin.ts';
import { refreshUserProfile } from '../src/db/queries.ts';
import { buildFtsQuery, syncProfileIndexes } from '../src/db/searchIndex.ts';
import { derivePortableMetadata, MAX_MODS } from '../src/portable/portableProfile.ts';
import { ListProfilesResponse, MeResponse, ProfileDetail } from '../packages/social-types/src/schemas.ts';
import { sqliteD1 } from './helpers/d1.mjs';

const app = new Hono();
app.onError((_error, c) => c.json({ error: 'internal error' }, 500));
app.use('*', optionalAuth);
app.route('/v1/profiles', profileRoutes);
app.route('/v1/me', meRoutes);
app.route('/v1/admin', adminRoutes);

const migrations = new URL('../migrations/', import.meta.url);
const migrationFiles = readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort();
const mod = (name = 'Haze', submissionId = 123, nsfw = false) => ({
  source: 'gamebanana', ref: { submissionId, fileId: 456 }, enabled: true, priority: 0,
  hint: { name, nsfw },
});
const portable = (mods = [mod()]) => ({
  format: 'mod-profile', schemaVersion: '1.0', game: { steamAppId: 1422450 },
  exportedAt: '2026-12-07T00:00:00Z', exportedBy: { tool: 'Grimoire', version: '1.34.0' },
  profile: { name: 'Loadout' }, mods,
});
const encode = (value) => `mp1:${gzipSync(JSON.stringify(value)).toString('base64url')}`;

function fixture(t, { migrate = true } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  // Exercise cleanup with SQLite FK enforcement enabled (matching D1's default).
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of migrationFiles.filter((name) => migrate || !name.startsWith('0005'))) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  db.exec(`INSERT INTO users (id, display_name, created_at) VALUES
    ('owner', 'Nebula Curator', 1), ('other', 'Other Owner', 1)`);
  const deletedTokens = [];
  const env = {
    DB: sqliteD1(db), ADMIN_TOKEN: 'admin',
    SESSIONS: {
      async get(token) { return { user_id: token, exp: 9999999999 }; },
      async delete(token) { deletedTokens.push(token); },
    },
    PUBLISH_WINDOW: {
      idFromName(id) { return id; },
      get() { return { async fetch() { return new Response(null, { status: 200 }); } }; },
    },
  };
  const request = (path, { method = 'GET', body, token } = {}) => app.request(`/v1${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, env);
  const publish = async (body = {}, token = 'owner') => {
    const res = await request('/profiles', { method: 'POST', token,
      body: { title: 'Aurora pack', share_code: encode(portable()), ...body } });
    assert.equal(res.status, 201, await res.clone().text());
    return ProfileDetail.parse(await res.json());
  };
  const list = async (query = {}, token) => {
    const params = query instanceof URLSearchParams ? query : new URLSearchParams(query);
    const res = await request(`/profiles?${params}`, { token });
    assert.equal(res.status, 200, await res.clone().text());
    return ListProfilesResponse.parse(await res.json());
  };
  const edit = async (id, body, method = 'PATCH') => {
    const res = await request(`/profiles/${id}${method === 'PUT' ? '/contents' : ''}`, { method, body, token: 'owner' });
    assert.equal(res.status, 200, await res.clone().text());
    return ProfileDetail.parse(await res.json());
  };
  const admin = (path, body = {}) => request(`/admin${path}`, { method: 'POST', body, token: 'admin' });
  const indexCounts = (id) => ['profile_tags', 'profile_heroes', 'published_profiles_fts'].map((table) =>
    db.prepare(`SELECT count(*) AS n FROM ${table} WHERE profile_id = ?`).get(id).n);
  return { db, env, request, publish, list, edit, admin, indexCounts, deletedTokens };
}

test('migration backfills active heroes and FTS, including legacy primary heroes and malformed JSON', async (t) => {
  const f = fixture(t, { migrate: false });
  const insert = f.db.prepare(`INSERT INTO published_profiles
    (id, owner_user_id, title, description, has_nsfw, mod_count, profile_blob, created_at, updated_at,
     heroes, primary_hero, deleted_at) VALUES (?, 'owner', ?, 'Starlight description', 0, 1, X'00', 1, 1, ?, ?, ?)`);
  insert.run('pack', 'Aurora pack', '["Haze","Abrams","Haze",7,null]', 'Ivy', null);
  insert.run('legacy', 'Legacy', null, 'Haze', null);
  insert.run('invalid', 'Invalid', '{bad json', 'Abrams', null);
  insert.run('object', 'Object', '{"hero":"Infernus"}', 'Ivy', null);
  insert.run('scalar', 'Scalar', '"Wraith"', null, null);
  insert.run('deleted', 'Ghost', '["Warden"]', 'Warden', 10);
  f.db.exec(readFileSync(new URL('0005_tags_heroes_fts.sql', migrations), 'utf8'));
  assert.deepEqual(f.db.prepare('SELECT hero FROM profile_heroes WHERE profile_id = ? ORDER BY hero').all('pack').map((r) => r.hero), ['Abrams', 'Haze', 'Ivy']);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM profile_heroes').get().n, 6);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM published_profiles_fts').get().n, 5);
  for (const q of ['aurora', 'starlight', 'nebula', 'ivy']) {
    const result = await f.list({ q });
    assert.ok(result.profiles.some((p) => p.id === 'pack'));
  }
  assert.equal((await f.list({ hero: 'Abrams' })).total, 2);
  assert.equal((await f.list({ q: 'ghost' })).total, 0);
  assert.equal((await f.list({ q: 'infernus' })).total, 0);
  assert.equal((await f.list({ q: 'wraith' })).total, 0);
  assert.deepEqual(f.indexCounts('deleted'), [0, 0, 0]);
});

test('publish, detail, list and me expose deduplicated tags and derived submission IDs', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ tags: ['qol', 'hud', 'qol'], mod_submission_ids: [999],
    share_code: encode(portable([mod('Haze', 7), mod('Abrams', 9), mod('Ivy', 7)])) });
  assert.deepEqual(created.tags, ['qol', 'hud']);
  assert.deepEqual(created.mod_submission_ids, [7, 9]);
  assert.deepEqual(JSON.parse(f.db.prepare('SELECT tags FROM published_profiles').get().tags), ['qol', 'hud']);
  assert.deepEqual(f.indexCounts(created.id), [2, 3, 1]);
  const detail = ProfileDetail.parse(await (await f.request(`/profiles/${created.id}`)).json());
  const list = (await f.list()).profiles[0];
  const me = MeResponse.parse(await (await f.request('/me', { token: 'owner' })).json()).profiles[0];
  for (const row of [detail, list, me]) {
    assert.deepEqual(row.tags, ['qol', 'hud']);
    assert.deepEqual(row.mod_submission_ids, [7, 9]);
  }
  const empty = await f.publish({ tags: [], share_code: encode(portable([{
    source: 'local', ref: {}, enabled: true, priority: 0,
  }])) });
  assert.equal(empty.tags, null);
  assert.equal(empty.mod_submission_ids, null);
});

test('tags-only PATCH edits, preserves omitted tags, clears empty tags, and replaces search tokens', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ tags: ['qol'] });
  const updated = await f.edit(created.id, { tags: ['audio', 'audio', 'fps'] });
  assert.deepEqual(updated.tags, ['audio', 'fps']);
  assert.deepEqual(updated.mod_submission_ids, [123]);
  assert.equal((await f.list({ tags: 'qol' })).total, 0);
  assert.equal((await f.list({ q: 'qol' })).total, 0);
  assert.equal((await f.list({ q: 'audio' })).total, 1);
  assert.deepEqual((await f.edit(created.id, { description: 'Changed' })).tags, ['audio', 'fps']);
  assert.equal((await f.edit(created.id, { tags: [] })).tags, null);
  assert.equal(f.db.prepare('SELECT tags FROM published_profiles').get().tags, null);
  assert.equal(f.indexCounts(created.id)[0], 0);
  assert.equal((await f.list({ q: 'audio' })).total, 0);
});

test('contents replacement updates tags, every hero, IDs and FTS while omitted tags stay intact', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ tags: ['qol'] });
  const updated = await f.edit(created.id, { title: 'Solar', tags: ['overhaul'],
    share_code: encode(portable([mod('Abrams', 10), mod('Ivy', 20), mod('Abrams', 10)])) }, 'PUT');
  assert.deepEqual(updated.tags, ['overhaul']);
  assert.deepEqual(updated.mod_submission_ids, [10, 20]);
  assert.equal((await f.list({ hero: 'Haze' })).total, 0);
  assert.equal((await f.list({ hero: 'Ivy', q: 'solar overhaul' })).total, 1);
  assert.equal((await f.list({ q: 'aurora' })).total, 0);
  const kept = await f.edit(created.id, { share_code: encode(portable([mod('Ivy', 30)])) }, 'PUT');
  assert.deepEqual(kept.tags, ['overhaul']);
  const cleared = await f.edit(created.id, { tags: [], share_code: encode(portable()) }, 'PUT');
  assert.equal(cleared.tags, null);
  assert.equal((await f.list({ q: 'overhaul' })).total, 0);
});

test('invalid tags and excessive tags fail validation on publish, PATCH, PUT and list', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ tags: ['qol'] });
  for (const tags of [['not-a-tag'], ['qol', 'hud', 'fps', 'audio', 'overhaul']]) {
    for (const [path, method, body] of [
      ['/profiles', 'POST', { title: 'Invalid', share_code: encode(portable()), tags }],
      [`/profiles/${created.id}`, 'PATCH', { tags }],
      [`/profiles/${created.id}/contents`, 'PUT', { share_code: encode(portable()), tags }],
    ]) assert.equal((await f.request(path, { method, body, token: 'owner' })).status, 400);
    assert.equal((await f.request(`/profiles?tags=${tags.join(',')}`)).status, 400);
  }
  assert.deepEqual(f.indexCounts(created.id), [1, 1, 1]);
  assert.equal((await f.request(`/profiles/${created.id}`, { method: 'PATCH', body: {}, token: 'owner' })).status, 400);
});

test('single and multiple tags use AND semantics, including repeated query parameters', async (t) => {
  const f = fixture(t);
  const both = await f.publish({ tags: ['qol', 'hud'] });
  await f.publish({ tags: ['qol'] });
  await f.publish({ tags: ['hud'] });
  await f.publish();
  assert.equal((await f.list({ tags: 'qol' })).total, 2);
  assert.equal((await f.list({ tags: 'HUD, qol,qol' })).total, 1);
  const result = await f.list(new URLSearchParams([['tags', 'qol'], ['tags', 'hud']]));
  assert.deepEqual(result.profiles.map((p) => p.id), [both.id]);
  assert.equal((await f.list({ tags: 'qol,audio' })).total, 0);
});

for (const sort of ['top', 'new', 'featured', 'hero']) {
  test(`hero filter includes non-primary heroes in ${sort} sort`, async (t) => {
    const f = fixture(t);
    const multi = await f.publish({ share_code: encode(portable([mod('Haze'), mod('Haze'), mod('Abrams')])) });
    const primary = await f.publish({ share_code: encode(portable([mod('Abrams')])) });
    await f.publish({ share_code: encode(portable([mod('Ivy')])) });
    f.db.exec('UPDATE published_profiles SET is_featured = 1');
    assert.equal(multi.primary_hero, 'Haze');
    const result = await f.list({ sort, hero: 'Abrams' });
    assert.equal(result.total, 2);
    assert.deepEqual(new Set(result.profiles.map((p) => p.id)), new Set([multi.id, primary.id]));
  });
}

test('hero sort without a hero retains primary-hero requirement and indexes fallback heroes', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ title: 'Abrams utility', share_code: encode(portable([mod('Utility')])) });
  await f.publish({ title: 'Utility', share_code: encode(portable([mod('Utility')])) });
  assert.deepEqual(created.heroes, []);
  assert.equal(created.primary_hero, 'Abrams');
  assert.equal((await f.list({ sort: 'hero' })).total, 1);
  assert.equal((await f.list({ hero: 'Abrams' })).total, 1);
});

for (const q of ['aurora', 'starlight', 'nebula', 'qol', 'haze', 'aur', 'neb cur', 'café', 'звезда']) {
  test(`FTS searches title, description, owner, tags and heroes using prefixes: ${q}`, async (t) => {
    const f = fixture(t);
    const created = await f.publish({ title: 'Aurora café звезда', description: 'Starlight', tags: ['qol'] });
    const result = await f.list({ q });
    assert.equal(result.total, 1);
    assert.equal(result.profiles[0].id, created.id);
  });
}

test('FTS query builder quotes Unicode word runs and punctuation-only queries return no rows', async (t) => {
  const f = fixture(t);
  await f.publish();
  assert.equal(buildFtsQuery('Aurora "café" +звезда'), '"Aurora"* "café"* "звезда"*');
  assert.equal(buildFtsQuery('()"*:+-'), null);
  for (const q of ['"', '*', '+-():^', '... !!!', ' ', '']) {
    const result = await f.list({ q });
    assert.equal(result.total, 0);
    assert.deepEqual(result.profiles, []);
  }
  for (const q of ['"Aurora"*', '(Aurora)', '+Aurora', 'Aurora:', 'Aurora -']) {
    assert.equal((await f.list({ q })).total, 1);
  }
});

test('FTS operators are literal search words and cannot bypass AND matching', async (t) => {
  const f = fixture(t);
  await f.publish({ title: 'Aurora' });
  const literal = await f.publish({ title: 'Aurora OR unicorn' });
  for (const q of ['Aurora OR unicorn', 'Aurora "OR" (unicorn)']) {
    const result = await f.list({ q });
    assert.deepEqual(result.profiles.map((p) => p.id), [literal.id]);
  }
  for (const q of ['Aurora NOT unicorn', 'Aurora AND unicorn', 'NEAR(Aurora unicorn)',
    'title:Aurora', '" OR 1=1 --', 'Aurora; DROP TABLE users;']) {
    assert.equal((await f.list({ q })).total, 0);
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 2);
});

test('text edits re-index title and description without adding duplicate FTS rows', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ description: 'Starlight' });
  await f.edit(created.id, { title: 'Solar', description: 'Moonbeam' });
  assert.equal((await f.list({ q: 'aurora' })).total, 0);
  assert.equal((await f.list({ q: 'starlight' })).total, 0);
  assert.equal((await f.list({ q: 'solar moonb' })).total, 1);
  await f.edit(created.id, { title: 'Solar', description: null });
  assert.equal((await f.list({ q: 'moonbeam' })).total, 0);
  assert.equal((await f.list({ q: 'solar' })).total, 1);
  assert.equal(f.indexCounts(created.id)[2], 1);
});

test('combined search, tags, non-primary hero, NSFW, sorting and pagination share an accurate count', async (t) => {
  const f = fixture(t);
  const matches = [];
  for (let i = 0; i < 23; i++) {
    const profile = await f.publish({ title: `Aurora ${i}`, tags: ['qol', 'overhaul'],
      share_code: encode(portable([mod('Haze'), mod('Abrams')])) });
    f.db.prepare('UPDATE published_profiles SET like_count = ?, created_at = ?, updated_at = ?, is_featured = 1 WHERE id = ?')
      .run(i, i + 1, i + 1, profile.id);
    matches.push(profile.id);
  }
  await f.publish({ title: 'Aurora nsfw', tags: ['qol', 'overhaul'], share_code: encode(portable([mod('Abrams', 1, true)])) });
  await f.publish({ title: 'Aurora missing tag', tags: ['qol'] });
  await f.publish({ title: 'Aurora wrong hero', tags: ['qol', 'overhaul'], share_code: encode(portable([mod('Ivy')])) });
  await f.publish({ title: 'Other title', tags: ['qol', 'overhaul'], share_code: encode(portable([mod('Abrams')])) });
  for (const sort of ['top', 'new', 'featured', 'hero']) {
    const query = { q: 'aur', tags: 'qol,overhaul', hero: 'Abrams', hideNsfw: 'true', sort };
    const first = await f.list(query, 'owner');
    const second = await f.list({ ...query, page: '2' });
    const third = await f.list({ ...query, page: '3' });
    assert.equal(first.total, 23);
    assert.equal(second.total, 23);
    assert.equal(third.total, 23);
    assert.equal(first.profiles.length, 20);
    assert.equal(second.profiles.length, 3);
    assert.equal(third.profiles.length, 0);
    assert.deepEqual([...first.profiles, ...second.profiles].map((p) => p.id), [...matches].reverse());
    assert.equal(first.profiles[0].viewer_has_liked, false);
  }
});

test('owner deletion removes every index with FK enforcement off', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ tags: ['qol'] });
  assert.equal((await f.request(`/profiles/${created.id}`, { method: 'DELETE', token: 'owner' })).status, 204);
  assert.deepEqual(f.indexCounts(created.id), [0, 0, 0]);
  assert.equal((await f.list({ q: 'aurora' })).total, 0);
  assert.equal((await f.list({ hero: 'Haze', tags: 'qol' })).total, 0);
});

test('admin deletion and undelete remove and restore all indexes idempotently', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ tags: ['qol'], share_code: encode(portable([mod('Haze'), mod('Abrams')])) });
  assert.equal((await f.admin(`/profiles/${created.id}/delete`)).status, 200);
  assert.deepEqual(f.indexCounts(created.id), [0, 0, 0]);
  assert.equal((await f.list({ q: 'aurora' })).total, 0);
  assert.equal((await f.admin(`/profiles/${created.id}/undelete`)).status, 200);
  assert.deepEqual(f.indexCounts(created.id), [1, 2, 1]);
  assert.equal((await f.list({ q: 'aurora', tags: 'qol', hero: 'Abrams' })).total, 1);
  assert.equal((await f.admin(`/profiles/${created.id}/undelete`)).status, 404);
  assert.deepEqual(f.indexCounts(created.id), [1, 2, 1]);
});

for (const action of ['ban', 'delete-account']) {
  test(`${action} removes only the affected user's indexes with foreign keys off`, async (t) => {
    const f = fixture(t);
    const first = await f.publish({ tags: ['qol'] });
    const second = await f.publish({ tags: ['hud'] });
    const other = await f.publish({ tags: ['qol'] }, 'other');
    if (action === 'ban') assert.equal((await f.admin('/users/owner/ban', { banned: true })).status, 200);
    else {
      assert.equal((await f.request('/me', { method: 'DELETE', token: 'owner' })).status, 204);
      assert.deepEqual(f.deletedTokens, ['owner']);
    }
    assert.deepEqual(f.indexCounts(first.id), [0, 0, 0]);
    assert.deepEqual(f.indexCounts(second.id), [0, 0, 0]);
    assert.deepEqual(f.indexCounts(other.id), [1, 1, 1]);
    assert.equal((await f.list({ q: 'aurora' })).total, 1);
  });
}

test('profile refresh used by auth updates owner-name search only for active profiles', async (t) => {
  const f = fixture(t);
  const active = await f.publish();
  const deleted = await f.publish();
  await f.request(`/profiles/${deleted.id}`, { method: 'DELETE', token: 'owner' });
  await refreshUserProfile(f.env, 'owner', { display_name: 'Comet Librarian', avatar_url: null });
  assert.equal((await f.list({ q: 'nebula' })).total, 0);
  const result = await f.list({ q: 'comet libr' });
  assert.equal(result.total, 1);
  assert.equal(result.profiles[0].id, active.id);
  assert.equal(result.profiles[0].owner.display_name, 'Comet Librarian');
  assert.deepEqual(f.indexCounts(deleted.id), [0, 0, 0]);
});

test('backfill-derived populates IDs, every hero and FTS for existing active profiles', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ tags: ['qol'], share_code: encode(portable([mod('Haze', 7), mod('Abrams', 9), mod('Haze', 7)])) });
  const deleted = await f.publish();
  await f.request(`/profiles/${deleted.id}`, { method: 'DELETE', token: 'owner' });
  f.db.exec(`UPDATE published_profiles SET heroes = NULL, primary_hero = NULL, mod_submission_ids = NULL;
    DELETE FROM profile_heroes; DELETE FROM published_profiles_fts;`);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await f.admin('/backfill-derived');
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.updated, 1);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(f.indexCounts(created.id), [1, 2, 1]);
    assert.equal((await f.list({ q: 'aurora', hero: 'Abrams' })).total, 1);
    assert.deepEqual(f.indexCounts(deleted.id), [0, 0, 0]);
    assert.deepEqual((await f.list()).profiles[0].mod_submission_ids, [7, 9]);
  }
});

test('submission ID derivation ignores invalid values and other sources, deduplicates in publish order, and caps at MAX_MODS', () => {
  const mods = [mod('Haze', 9), mod('Haze', 2), mod('Haze', 9),
    ...[0, -1, 1.5, Infinity, NaN, '17'].map((id) => mod('Haze', id)),
    { ...mod('Haze', 88), source: 'local' }];
  assert.deepEqual(derivePortableMetadata(portable(mods), 'Pack').mod_submission_ids, [9, 2]);
  const many = Array.from({ length: MAX_MODS + 10 }, (_, i) => mod('Haze', i + 1));
  assert.deepEqual(derivePortableMetadata(portable(many), 'Pack').mod_submission_ids,
    Array.from({ length: MAX_MODS }, (_, i) => i + 1));
});

test('backfill-derived retains heroes inferred from the published title', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ title: 'Abrams utility', share_code: encode(portable([mod('Utility')])) });
  const res = await f.admin('/backfill-derived');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).updated, 1);
  assert.equal((await f.list({ hero: 'Abrams' })).profiles[0].id, created.id);
});

test('malformed metadata columns safely validate tags and IDs in responses', async (t) => {
  const f = fixture(t);
  const created = await f.publish();
  for (const raw of ['{broken', '{}', 'null']) {
    f.db.prepare('UPDATE published_profiles SET tags = ?, mod_submission_ids = ?').run(raw, raw);
    const result = (await f.list()).profiles[0];
    assert.equal(result.tags, null);
    assert.equal(result.mod_submission_ids, null);
  }
  f.db.prepare('UPDATE published_profiles SET tags = ?, mod_submission_ids = ?')
    .run('["qol","invalid","hud","fps","audio","overhaul"]', '[1,1,-2,2.5,"3",4]');
  const result = (await f.list()).profiles[0];
  assert.deepEqual(result.tags, ['qol', 'hud', 'fps', 'audio']);
  assert.deepEqual(result.mod_submission_ids, [1, 4]);
  await f.env.DB.batch(syncProfileIndexes(f.env.DB, created.id));
});

test('trending sort weights recent likes ahead of stale high-like profiles', async (t) => {
  const f = fixture(t);
  const now = Math.floor(Date.now() / 1000);
  const oldTop = await f.publish({ title: 'Old Classic' });
  const freshRising = await f.publish({ title: 'Fresh Rising' });
  const brandNewZero = await f.publish({ title: 'Brand New Zero' });
  f.db.prepare('UPDATE published_profiles SET like_count = ?, created_at = ? WHERE id = ?')
    .run(8, now - 86400 * 60, oldTop.id);
  f.db.prepare('UPDATE published_profiles SET like_count = ?, created_at = ? WHERE id = ?')
    .run(3, now - 86400 * 1, freshRising.id);
  f.db.prepare('UPDATE published_profiles SET like_count = ?, created_at = ? WHERE id = ?')
    .run(0, now - 86400 * 1, brandNewZero.id);

  const list = await f.list({ sort: 'trending' });
  assert.deepEqual(
    list.profiles.map((p) => p.id),
    [freshRising.id, brandNewZero.id, oldTop.id]
  );
});

test('a failed index write rolls back the profile insert in the same batch', async (t) => {
  const f = fixture(t);
  f.db.exec(`CREATE TRIGGER reject_tags BEFORE INSERT ON profile_tags BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
  const res = await f.request('/profiles', { method: 'POST', token: 'owner', body: {
    title: 'Aurora', tags: ['qol'], share_code: encode(portable()),
  } });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'internal error' });
  for (const table of ['published_profiles', 'profile_tags', 'profile_heroes', 'published_profiles_fts']) {
    assert.equal(f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  }
});

test('undelete refuses to restore a banned user profile and public reads exclude banned owners', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ title: 'Banned User Pack' });
  assert.equal((await f.admin('/users/owner/ban', { banned: true })).status, 200);
  const undeleteRes = await f.admin(`/profiles/${created.id}/undelete`);
  assert.equal(undeleteRes.status, 409);
  assert.equal((await f.list()).total, 0);
  assert.equal((await f.request(`/profiles/${created.id}`)).status, 404);
  // Even if deleted_at were cleared out-of-band, public list/detail exclude banned owners.
  f.db.prepare('UPDATE published_profiles SET deleted_at = NULL WHERE id = ?').run(created.id);
  assert.equal((await f.list()).total, 0);
  assert.equal((await f.request(`/profiles/${created.id}`)).status, 404);
});

test('backfill-derived retries instead of overwriting a concurrent contents replacement', async (t) => {
  const f = fixture(t);
  const created = await f.publish({ title: 'Race Pack', share_code: encode(portable([mod('Haze', 1)])) });
  const base = f.env.DB;
  let injected = false;
  f.env.DB = {
    ...base,
    batch(stmts) {
      if (!injected) {
        injected = true;
        // Simulate a concurrent PUT /contents advancing updated_at and replacing the blob.
        const newerBlob = gzipSync(JSON.stringify(portable([mod('Abrams', 99)])));
        f.db.prepare('UPDATE published_profiles SET profile_blob = ?, updated_at = updated_at + 10 WHERE id = ?')
          .run(newerBlob, created.id);
      }
      return base.batch(stmts);
    },
  };
  const res = await f.admin('/backfill-derived');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.updated, 1);
  assert.deepEqual(body.failures, []);
  const detail = await f.list({ hero: 'Abrams' });
  assert.equal(detail.total, 1);
  assert.deepEqual(detail.profiles[0].mod_submission_ids, [99]);
});
