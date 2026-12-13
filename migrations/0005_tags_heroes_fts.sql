-- Migration number: 0005 	 2026-12-07T16:11:32.196Z

ALTER TABLE published_profiles ADD COLUMN tags TEXT;
ALTER TABLE published_profiles ADD COLUMN mod_submission_ids TEXT;

CREATE TABLE profile_tags (
  profile_id TEXT NOT NULL REFERENCES published_profiles(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (tag, profile_id)
);
CREATE INDEX idx_profile_tags_profile ON profile_tags(profile_id);

CREATE TABLE profile_heroes (
  profile_id TEXT NOT NULL REFERENCES published_profiles(id) ON DELETE CASCADE,
  hero TEXT NOT NULL,
  PRIMARY KEY (hero, profile_id)
);
CREATE INDEX idx_profile_heroes_profile ON profile_heroes(profile_id);

INSERT OR IGNORE INTO profile_heroes (profile_id, hero)
SELECT p.id, j.value FROM published_profiles p
JOIN users u ON u.id = p.owner_user_id AND u.banned_at IS NULL,
  json_each(CASE WHEN json_valid(p.heroes) THEN
    CASE WHEN json_type(p.heroes) = 'array' THEN p.heroes ELSE '[]' END
    ELSE '[]' END) j
WHERE p.deleted_at IS NULL AND j.type = 'text';

INSERT OR IGNORE INTO profile_heroes (profile_id, hero)
SELECT p.id, p.primary_hero FROM published_profiles p
JOIN users u ON u.id = p.owner_user_id AND u.banned_at IS NULL
WHERE p.deleted_at IS NULL AND p.primary_hero IS NOT NULL;

CREATE VIRTUAL TABLE published_profiles_fts USING fts5(
  profile_id UNINDEXED, title, description, owner_name, tags, heroes,
  tokenize='unicode61'
);

INSERT INTO published_profiles_fts (profile_id, title, description, owner_name, tags, heroes)
SELECT p.id, p.title, p.description, u.display_name, NULL,
  (SELECT group_concat(hero, ' ') FROM profile_heroes WHERE profile_id = p.id)
FROM published_profiles p JOIN users u ON u.id = p.owner_user_id
WHERE p.deleted_at IS NULL AND u.banned_at IS NULL;

CREATE TABLE oauth_states (
  token TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  user_id TEXT,
  provider_user_id TEXT,
  client_state TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_oauth_states_expires ON oauth_states(expires_at);
