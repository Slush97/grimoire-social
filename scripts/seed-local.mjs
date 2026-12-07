// Seed the local Wrangler D1 database with realistic profiles so Discover can
// be exercised locally via `wrangler dev` without touching prod Cloudflare.
//
// Usage: pnpm db:seed:local
// Pulls public read-only metadata from the live feed when reachable (pure GET)
// and falls back to built-in fixtures when offline. Never writes to remote D1.

import { execFileSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { suggestTagsFromMods } from '../packages/social-types/src/tags.ts';

const PROD_LIST_URL = 'https://grimoire-social.slusheliott.workers.dev/v1/profiles';

const FALLBACK_PROFILES = [
  {
    id: 'seed0001',
    title: 'Vanilla+ Clean HUD & QoL',
    description: 'Lore-friendly HUD polish, crisp hitmarkers, and cleaner health bars without breaking Deadlock aesthetics.',
    has_nsfw: false,
    mod_count: 14,
    primary_hero: 'Haze',
    heroes: ['Haze', 'Abrams', 'Vindicta'],
    like_count: 19,
    is_featured: true,
    created_at: Math.floor(Date.now() / 1000) - 86400 * 5,
    owner: { id: 'usr_seed_1', display_name: 'Ash', avatar_url: null },
    thumbnail_urls: [
      'https://images.gamebanana.com/img/ss/mods/530-90_68d65b3427225.jpg',
      'https://images.gamebanana.com/img/ss/mods/530-90_6995649268824.jpg',
      'https://images.gamebanana.com/img/ss/mods/530-90_6a8f89fcc6043.jpg',
      'https://images.gamebanana.com/img/ss/mods/530-90_6aa7253970d44.jpg',
    ],
    tags: ['vanilla-plus', 'hud', 'qol'],
  },
  {
    id: 'seed0002',
    title: 'Competitive FPS Config',
    description: 'Low-poly models, stripped fog, and clean callouts for maximum frame stability.',
    has_nsfw: false,
    mod_count: 4,
    primary_hero: null,
    heroes: [],
    like_count: 12,
    is_featured: true,
    created_at: Math.floor(Date.now() / 1000) - 86400 * 12,
    owner: { id: 'usr_seed_2', display_name: 'SendYuri', avatar_url: null },
    thumbnail_urls: [
      'https://images.gamebanana.com/img/ss/mods/530-90_69c7b8f627271.jpg',
      'https://images.gamebanana.com/img/ss/mods/530-90_6995649268824.jpg',
    ],
    tags: ['fps', 'qol'],
  },
  {
    id: 'seed0003',
    title: 'Haze Midnight Audio & VFX',
    description: null,
    has_nsfw: false,
    mod_count: 7,
    primary_hero: 'Haze',
    heroes: ['Haze', 'Wraith', 'Seven'],
    like_count: 8,
    is_featured: false,
    created_at: Math.floor(Date.now() / 1000) - 86400 * 2,
    owner: { id: 'usr_seed_3', display_name: 'Nocturne', avatar_url: null },
    thumbnail_urls: [
      'https://images.gamebanana.com/img/ss/mods/530-90_6a70d7562eba9.jpg',
      'https://images.gamebanana.com/img/ss/mods/530-90_68ccd54342cd9.jpg',
      'https://images.gamebanana.com/img/ss/mods/530-90_69fb655e227b1.jpg',
    ],
    tags: ['audio', 'vfx', 'competitive'],
  },
];

function sqlStr(v) {
  if (v === null || v === undefined) return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function sqlInt(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function makePortableBlobHex(p, submissionIds) {
  const mods = submissionIds.map((subId, idx) => ({
    source: 'gamebanana',
    ref: { submissionId: subId, fileId: subId * 10 + 1, section: 'Mod' },
    enabled: true,
    priority: idx + 1,
    hint: {
      name: `${p.title} Mod ${idx + 1}`,
      thumbnailUrl: p.thumbnail_urls?.[idx % (p.thumbnail_urls?.length || 1)],
      nsfw: Boolean(p.has_nsfw && idx === 0),
    },
  }));
  const doc = {
    format: 'mod-profile',
    schemaVersion: '1.0',
    game: { steamAppId: 1422450, gameBananaGameId: 20948, name: 'Deadlock' },
    exportedAt: new Date((p.created_at || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    exportedBy: { tool: 'Grimoire', version: '1.30.1' },
    profile: { name: p.title, description: p.description ?? undefined },
    mods,
  };
  return gzipSync(JSON.stringify(doc)).toString('hex');
}

function inferLocalTags(p, idx) {
  if (Array.isArray(p.tags) && p.tags.length > 0) return p.tags.slice(0, 4);
  const text = `${p.title} ${p.description ?? ''}`;
  const mockMods = Array.from(
    { length: Math.min(Math.max(Number(p.mod_count) || 1, 1), 35) },
    (_, i) => (i === 0 ? { hint: { name: text } } : {})
  );
  const suggested = suggestTagsFromMods(mockMods, p.title, 3);
  if (suggested.length > 0) return suggested;
  if (p.has_nsfw) return ['meme'];
  if ((Number(p.mod_count) || 0) >= 25) return ['overhaul', 'qol'];
  return idx % 2 === 0 ? ['qol', 'hud'] : ['vanilla-plus'];
}

async function fetchPublicSnapshot() {
  const collected = [];
  for (let page = 1; page <= 2; page++) {
    const res = await fetch(`${PROD_LIST_URL}?page=${page}&hideNsfw=false`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) break;
    const data = await res.json();
    if (!Array.isArray(data.profiles) || data.profiles.length === 0) break;
    collected.push(...data.profiles);
    if (collected.length >= data.total) break;
  }
  return collected;
}

async function main() {
  let profiles = [];
  try {
    profiles = await fetchPublicSnapshot();
    console.log(`Fetched ${profiles.length} public profiles (read-only) for local seed.`);
  } catch (err) {
    console.warn(`Could not fetch public snapshot (${err.message}); using built-in fixtures.`);
    profiles = FALLBACK_PROFILES;
  }
  if (profiles.length === 0) profiles = FALLBACK_PROFILES;

  const statements = [
    'DELETE FROM published_profiles_fts;',
    'DELETE FROM profile_tags;',
    'DELETE FROM profile_heroes;',
    'DELETE FROM likes;',
    'DELETE FROM reports;',
    'DELETE FROM published_profiles;',
    'DELETE FROM identity_credentials;',
    'DELETE FROM users;',
  ];

  const seenUsers = new Set();
  profiles.forEach((p, idx) => {
    const owner = p.owner;
    if (!seenUsers.has(owner.id)) {
      seenUsers.add(owner.id);
      statements.push(
        `INSERT INTO users (id, display_name, avatar_url, created_at) VALUES (${sqlStr(owner.id)}, ${sqlStr(owner.display_name)}, ${sqlStr(owner.avatar_url)}, ${sqlInt(p.created_at, 1780000000)});`
      );
    }

    const tags = inferLocalTags(p, idx);
    const heroes = Array.isArray(p.heroes) && p.heroes.length > 0
      ? p.heroes
      : p.primary_hero
        ? [p.primary_hero]
        : [];
    // Vary thumbnail counts on a couple of seeded cards if needed so 3-tile layout is visible too.
    const thumbs = Array.isArray(p.thumbnail_urls) && p.thumbnail_urls.length > 0
      ? (idx === 5 && p.thumbnail_urls.length >= 4 ? p.thumbnail_urls.slice(0, 3) : p.thumbnail_urls)
      : null;

    // Give deterministic synthetic GameBanana submission IDs (and share a few common IDs across packs).
    const subCount = Math.min(Math.max(p.mod_count || 1, 1), 12);
    const submissionIds = Array.from({ length: subCount }, (_, j) => 550000 + idx * 20 + j);
    if (idx === 0) submissionIds[0] = 556936;
    if (idx === 1) submissionIds[0] = 556936;

    const featured = p.is_featured || idx === 0 || idx === 1 || idx === 2 ? 1 : 0;
    const blobHex = makePortableBlobHex(p, submissionIds);

    const nowSec = Math.floor(Date.now() / 1000);
    const createdAt = sqlInt(p.created_at, nowSec);
    const updatedAt = sqlInt(p.updated_at, createdAt);
    const modCount = Math.max(1, sqlInt(p.mod_count, submissionIds.length));
    const likeCount = Math.max(0, sqlInt(p.like_count, 0));

    statements.push(
      `INSERT INTO published_profiles (id, owner_user_id, title, description, has_nsfw, mod_count, primary_hero, profile_blob, like_count, is_featured, created_at, updated_at, thumbnail_urls, heroes, tags, mod_submission_ids) VALUES (` +
        [
          sqlStr(p.id),
          sqlStr(owner.id),
          sqlStr(p.title),
          sqlStr(p.description ?? null),
          p.has_nsfw ? 1 : 0,
          modCount,
          sqlStr(p.primary_hero ?? heroes[0] ?? null),
          `X'${blobHex}'`,
          likeCount,
          featured,
          createdAt,
          updatedAt,
          sqlStr(thumbs ? JSON.stringify(thumbs) : null),
          sqlStr(heroes.length > 0 ? JSON.stringify(heroes) : null),
          sqlStr(tags.length > 0 ? JSON.stringify(tags) : null),
          sqlStr(JSON.stringify(submissionIds)),
        ].join(', ') +
        ');'
    );

    for (const tag of tags) {
      statements.push(
        `INSERT OR IGNORE INTO profile_tags (profile_id, tag) VALUES (${sqlStr(p.id)}, ${sqlStr(tag)});`
      );
    }
    for (const hero of heroes) {
      statements.push(
        `INSERT OR IGNORE INTO profile_heroes (profile_id, hero) VALUES (${sqlStr(p.id)}, ${sqlStr(hero)});`
      );
    }
    statements.push(
      `INSERT INTO published_profiles_fts (profile_id, title, description, owner_name, tags, heroes) VALUES (` +
        [
          sqlStr(p.id),
          sqlStr(p.title),
          sqlStr(p.description ?? null),
          sqlStr(owner.display_name),
          sqlStr(tags.join(' ')),
          sqlStr(heroes.join(' ')),
        ].join(', ') +
        ');'
    );
  });

  const sqlPath = join(tmpdir(), `grimoire-social-seed-${Date.now()}.sql`);
  writeFileSync(sqlPath, statements.join('\n'), 'utf8');
  try {
    const wranglerCmd = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler';
    execFileSync(
      wranglerCmd,
      ['d1', 'execute', 'grimoire-social', '--local', '--file', sqlPath],
      { stdio: 'inherit', shell: process.platform === 'win32' }
    );
    console.log(`Seeded ${profiles.length} profiles into local D1.`);
  } finally {
    try { unlinkSync(sqlPath); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
