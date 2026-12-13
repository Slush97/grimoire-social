// Wire format for the v1 HTTP API. Single source of truth shared between
// Worker (validates inbound, types responses) and the Electron client (types
// IPC payloads, validates inbound responses).
//
// ADR-005: v1 is locked. Add fields as optional; never remove or repurpose.
// ADR-015: shared Zod schemas prevent silent client/server drift.

import { z } from 'zod';
import {
  PROFILE_TAGS,
  MAX_PROFILE_TAGS,
  suggestTagsFromMods,
  type ProfileTag,
  type ModTagHint,
} from './tags.js';

export { PROFILE_TAGS, MAX_PROFILE_TAGS, suggestTagsFromMods };
export type { ProfileTag, ModTagHint };

export const ProfileTagSchema = z.enum(PROFILE_TAGS);

// ---------- Primitive shapes ----------

// Avatar URLs come from Steam (https://avatars.steamstatic.com/...). We pin
// the scheme to https so a future provider-misconfig or man-in-the-middle on
// the Worker can't sneak in a `javascript:` or `http:` URL — the client only
// uses these in <img src>, but the renderer's CSP already rejects non-https
// images and we want the contract to be unambiguous.
const HttpsUrl = z.string().url().refine((u) => u.startsWith('https://'), {
  message: 'must be https://',
});

export const UserPublic = z.object({
  id: z.string(),
  display_name: z.string(),
  avatar_url: HttpsUrl.nullable(),
});
export type UserPublic = z.infer<typeof UserPublic>;

export const ProfileSummary = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  has_nsfw: z.boolean(),
  mod_count: z.number().int().nonnegative(),
  primary_hero: z.string().nullable(),
  like_count: z.number().int().nonnegative(),
  is_featured: z.boolean(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
  owner: UserPublic,
  // Up to 4 GameBanana mod thumbnail URLs in publish order; client uses the
  // first for the card hero strip. Optional + nullable so old client builds
  // and pre-migration rows both stay valid (ADR-005 additive-only).
  thumbnail_urls: z.array(z.string()).max(4).nullable().optional(),
  // Every distinct hero inferred from the published profile's mod hints,
  // sorted most-modded-first. primary_hero is always heroes[0] when this
  // has entries. Optional + nullable so pre-migration rows degrade to just
  // primary_hero on the client.
  heroes: z.array(z.string()).max(8).nullable().optional(),
  // Whether the current authenticated viewer has liked this profile. Null
  // when called unauthenticated. Optional+nullable so old server builds
  // (which didn't surface this on list rows) still validate; the client
  // treats absent + null identically.
  viewer_has_liked: z.boolean().nullable().optional(),
  // Curated predefined tags chosen by the publisher (max 4). Optional and
  // nullable so older servers and pre-migration rows stay valid (ADR-005).
  tags: z.array(ProfileTagSchema).max(MAX_PROFILE_TAGS).nullable().optional(),
  // Unique GameBanana submission IDs referenced by this profile's mods.
  // Derived server-side at publish time so clients can compute "X of Y
  // installed" against their local library without fetching detail blobs.
  mod_submission_ids: z.array(z.number().int().positive()).max(100).nullable().optional(),
});
export type ProfileSummary = z.infer<typeof ProfileSummary>;

export const ProfileDetail = ProfileSummary.extend({
  // Base64-encoded gzipped portable profile. Client decompresses and feeds
  // to the existing import pipeline.
  share_code: z.string(),
  // Whether the current authenticated viewer has liked this profile.
  // Null when called unauthenticated.
  viewer_has_liked: z.boolean().nullable(),
});
export type ProfileDetail = z.infer<typeof ProfileDetail>;

// ---------- Auth ----------

export const AuthProvider = z.enum(['steam', 'discord']);
export type AuthProvider = z.infer<typeof AuthProvider>;

export const AuthProvidersResponse = z.object({
  providers: z.array(AuthProvider),
});
export type AuthProvidersResponse = z.infer<typeof AuthProvidersResponse>;

export const AuthBeginResponse = z.object({
  redirect_url: z.string().url(),
});
export type AuthBeginResponse = z.infer<typeof AuthBeginResponse>;

export const AuthLinkBeginRequest = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
});
export type AuthLinkBeginRequest = z.infer<typeof AuthLinkBeginRequest>;

export const AuthLinkBeginResponse = z.object({
  redirect_url: z.string().url(),
});
export type AuthLinkBeginResponse = z.infer<typeof AuthLinkBeginResponse>;

export const AuthLinkCompleteRequest = z.object({
  code: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
});
export type AuthLinkCompleteRequest = z.infer<typeof AuthLinkCompleteRequest>;

export const AuthLinkCompleteResponse = z.object({
  status: z.enum(['ok', 'conflict', 'already_linked']),
  provider: AuthProvider,
  linked_providers: z.array(AuthProvider),
});
export type AuthLinkCompleteResponse = z.infer<typeof AuthLinkCompleteResponse>;

export const AuthCallbackResponse = z.object({
  token: z.string(),
  expires_at: z.number().int(),
  user: UserPublic,
});
export type AuthCallbackResponse = z.infer<typeof AuthCallbackResponse>;

export const UnlinkProviderResponse = z.object({
  linked_providers: z.array(AuthProvider),
});
export type UnlinkProviderResponse = z.infer<typeof UnlinkProviderResponse>;

// ---------- /me ----------

export const MeResponse = z.object({
  user: UserPublic,
  profiles: z.array(ProfileSummary),
  // Linked identity providers for this account (e.g. ['steam', 'discord']).
  // Optional so older Workers stay valid under ADR-005.
  linked_providers: z.array(AuthProvider).optional(),
});
export type MeResponse = z.infer<typeof MeResponse>;

// ---------- Profiles ----------

export const ProfileSort = z.enum(['top', 'new', 'trending', 'hero', 'featured']);
export type ProfileSort = z.infer<typeof ProfileSort>;

export const ListProfilesQuery = z.object({
  sort: ProfileSort.default('top'),
  hero: z
    .string()
    .trim()
    .max(40)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  tags: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((v) => {
      if (v === undefined) return undefined;
      const raw = Array.isArray(v) ? v.flatMap((s) => s.split(',')) : v.split(',');
      const cleaned = Array.from(
        new Set(raw.map((s) => s.trim().toLowerCase()).filter(Boolean))
      );
      return cleaned.length > 0 ? cleaned : undefined;
    })
    .pipe(z.array(ProfileTagSchema).max(MAX_PROFILE_TAGS).optional()),
  q: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  hideNsfw: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .optional()
    .transform((v) => v === true || v === 'true'),
  page: z.coerce.number().int().min(1).default(1),
});
export type ListProfilesQuery = z.infer<typeof ListProfilesQuery>;

export const ListProfilesResponse = z.object({
  page: z.number().int(),
  page_size: z.number().int(),
  total: z.number().int(),
  profiles: z.array(ProfileSummary),
});
export type ListProfilesResponse = z.infer<typeof ListProfilesResponse>;

// Publish: client supplies the share code (already validated locally) plus
// title and description. Server re-validates the share code, recomputes
// derived fields (has_nsfw, mod_count, primary_hero), and stores.
export const PublishRequest = z.object({
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().max(1000).optional(),
  // mp1:<base64url(gzip(json))> share code; max ~16 KB after decode (validated).
  share_code: z.string().min(1).max(64 * 1024),
  tags: z
    .array(ProfileTagSchema)
    .max(MAX_PROFILE_TAGS)
    .transform((arr) => Array.from(new Set(arr)))
    .optional(),
});
export type PublishRequest = z.infer<typeof PublishRequest>;

// PublishResponse returns the FULL row so client can optimistically prepend
// to its in-memory list without refetching (D1 read-after-write).
export const PublishResponse = ProfileDetail;
export type PublishResponse = z.infer<typeof PublishResponse>;

// Update: owner-only patch of human-curated fields on an already-published
// profile. Both fields are optional individually so a client can change one
// without sending the other, but at least one must be present (enforced in
// the route, not the schema, to keep this purely structural).
export const UpdateProfileRequest = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  tags: z
    .array(ProfileTagSchema)
    .max(MAX_PROFILE_TAGS)
    .transform((arr) => Array.from(new Set(arr)))
    .optional(),
});
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequest>;

// Content replacement uses a separate endpoint so older Workers reject it
// rather than silently discarding the share code as an unknown PATCH field.
export const UpdateProfileContentsRequest = UpdateProfileRequest.extend({
  share_code: PublishRequest.shape.share_code,
});
export type UpdateProfileContentsRequest = z.infer<typeof UpdateProfileContentsRequest>;

// UpdateProfileResponse mirrors PublishResponse: the full row so the client
// can swap its cached entry without a refetch.
export const UpdateProfileResponse = ProfileDetail;
export type UpdateProfileResponse = z.infer<typeof UpdateProfileResponse>;

// ---------- Likes ----------

export const LikeResponse = z.object({
  profile_id: z.string(),
  like_count: z.number().int().nonnegative(),
  viewer_has_liked: z.boolean(),
});
export type LikeResponse = z.infer<typeof LikeResponse>;

// ---------- Reports ----------

export const ReportRequest = z.object({
  reason: z.string().trim().max(500).optional(),
});
export type ReportRequest = z.infer<typeof ReportRequest>;

// ---------- Errors ----------

export const ErrorResponse = z.object({
  error: z.string(),
  // Optional Zod-style flattened issues for validation failures.
  issues: z.unknown().optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;
