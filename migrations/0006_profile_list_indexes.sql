-- Migration number: 0006
-- Indexes matching the `id ASC` tiebreaker on GET /v1/profiles list queries
-- (eliminating SQLite ephemeral temp B-tree sorts and full-scanning NSFW rows
-- when hideNsfw=true), plus a partial index on banned users so COUNT(*) and
-- admin stats avoid owner joins and full users-table scans.

CREATE INDEX idx_profiles_new_id
  ON published_profiles(created_at DESC, id ASC)
  WHERE deleted_at IS NULL;

CREATE INDEX idx_profiles_new_sfw_id
  ON published_profiles(has_nsfw, created_at DESC, id ASC)
  WHERE deleted_at IS NULL;

CREATE INDEX idx_profiles_top_id
  ON published_profiles(like_count DESC, created_at DESC, id ASC)
  WHERE deleted_at IS NULL;

CREATE INDEX idx_profiles_top_sfw_id
  ON published_profiles(has_nsfw, like_count DESC, created_at DESC, id ASC)
  WHERE deleted_at IS NULL;

CREATE INDEX idx_profiles_featured_id
  ON published_profiles(is_featured DESC, updated_at DESC, id ASC)
  WHERE is_featured = 1 AND deleted_at IS NULL;

CREATE INDEX idx_users_banned
  ON users(id)
  WHERE banned_at IS NOT NULL;
