// Bounded in-isolate TTL cache for public profile list pages.
//
// Scoped per D1Database binding via WeakMap so isolated test fixtures never
// share state. Disabled when LIST_CACHE_TTL_SECONDS is unset or <= 0 so unit
// tests that mutate SQLite directly keep seeing immediate writes.

import type { Env } from '../env';
import type { ProfileSummary } from '../shared/schemas';

export interface CachedProfileListPage {
  total: number;
  profiles: ProfileSummary[];
}

interface CacheEntry {
  value: CachedProfileListPage;
  expiresAt: number;
}

const MAX_CACHE_ENTRIES = 64;

const cachesByDb = new WeakMap<D1Database, Map<string, CacheEntry>>();

function getStore(db: D1Database): Map<string, CacheEntry> {
  let store = cachesByDb.get(db);
  if (!store) {
    store = new Map();
    cachesByDb.set(db, store);
  }
  return store;
}

export function getListCacheTtlMs(env: Env): number {
  const raw = env.LIST_CACHE_TTL_SECONDS;
  if (!raw) return 0;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.floor(seconds * 1000);
}

export function buildProfileListCacheKey(args: {
  sort: string;
  hero?: string;
  hideNsfw: boolean;
  page: number;
  tags?: string[];
}): string {
  const sortedTags = args.tags && args.tags.length > 0 ? [...args.tags].sort().join(',') : '';
  return JSON.stringify([
    args.sort,
    args.hero ?? '',
    args.hideNsfw ? 1 : 0,
    args.page,
    sortedTags,
  ]);
}

export function readProfileListCache(
  db: D1Database,
  key: string,
  nowMs = Date.now()
): CachedProfileListPage | null {
  const store = cachesByDb.get(db);
  if (!store) return null;
  const entry = store.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= nowMs) {
    store.delete(key);
    return null;
  }
  return entry.value;
}

export function writeProfileListCache(
  db: D1Database,
  key: string,
  value: CachedProfileListPage,
  ttlMs: number,
  nowMs = Date.now()
): void {
  if (ttlMs <= 0) return;
  const store = getStore(db);
  if (store.has(key)) {
    store.delete(key);
  } else if (store.size >= MAX_CACHE_ENTRIES) {
    for (const [entryKey, entry] of store) {
      if (entry.expiresAt <= nowMs) store.delete(entryKey);
    }
    while (store.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
  }
  store.set(key, { value, expiresAt: nowMs + ttlMs });
}

export function invalidateProfileListCache(db: D1Database): void {
  cachesByDb.get(db)?.clear();
}
