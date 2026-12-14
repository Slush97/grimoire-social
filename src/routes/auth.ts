// Steam OpenID and Discord OAuth login, credential linking, and logout.
//
// The callback redirects back to a `grimoire://` URL the Electron main
// process intercepts. Token never reaches the renderer.

import { Hono } from 'hono';
import type { Env, Variables } from '../env';
import { isDiscordConfigured } from '../env';
import { requireAuth } from '../middleware/auth';
import {
  AuthProvider, AuthLinkBeginRequest, AuthLinkCompleteRequest,
  type AuthProvidersResponse, type AuthLinkBeginResponse, type AuthLinkCompleteResponse,
} from '../shared/schemas';
import { buildDiscordAuthorizeUrl, exchangeDiscordCode, fetchDiscordUser } from '../auth/discordOAuth';
import { rateLimitOrFail } from '../middleware/rateLimit';
import { buildRedirectUrl, verifyCallback, fetchPlayerSummary } from '../auth/steamOpenID';
import {
  findUserBySteamId,
  createUserWithSteamCredential,
  refreshUserProfile,
  findUserByCredential,
  createUserWithCredential,
  listUserProviders,
  linkCredentialToUser,
  type LinkCredentialResult,
  type UserRow,
} from '../db/queries';

export const authRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();

// State parameter must be at least 16 chars and only contain the safe URL
// alphabet. The client mints 32 bytes of entropy hex-encoded (64 chars), but
// we don't pin the exact format so future clients can extend it.
const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;

type OAuthState =
  | { kind: 'login'; provider: 'discord'; clientState?: string }
  | { kind: 'link'; provider: AuthProvider; userId: string; clientState: string }
  | { kind: 'link_confirm'; provider: AuthProvider; userId: string; providerUserId: string; clientState: string };

const OAUTH_STATE_TTL_SEC = 600;
const LINK_CONFIRM_TTL_SEC = 180;

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function storeOAuthState(env: Env, token: string, entry: OAuthState, ttlSec: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_states WHERE expires_at <= ?').bind(now),
    env.DB.prepare(
      `INSERT INTO oauth_states (token, kind, provider, user_id, provider_user_id, client_state, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      token,
      entry.kind,
      entry.provider,
      entry.kind === 'login' ? null : entry.userId,
      entry.kind === 'link_confirm' ? entry.providerUserId : null,
      entry.clientState ?? null,
      now + ttlSec
    ),
  ]);
}

async function consumeOAuthState(env: Env, token: string | null): Promise<OAuthState | null> {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const now = Math.floor(Date.now() / 1000);
  const deleted = await env.DB.prepare(
    `DELETE FROM oauth_states
      WHERE token = ? AND expires_at > ?
     RETURNING kind, provider, user_id, provider_user_id, client_state`
  ).bind(token, now).all<{
    kind: string;
    provider: string;
    user_id: string | null;
    provider_user_id: string | null;
    client_state: string | null;
  }>();
  const row = deleted.results[0];
  if (!row) return null;
  const clientState = row.client_state ?? undefined;
  if (clientState !== undefined && !STATE_RE.test(clientState)) return null;
  if (row.kind === 'login' && row.provider === 'discord') {
    return { kind: 'login', provider: 'discord', clientState };
  }
  const provider = AuthProvider.safeParse(row.provider);
  if (row.kind === 'link' && provider.success && row.user_id && typeof clientState === 'string') {
    return { kind: 'link', provider: provider.data, userId: row.user_id, clientState };
  }
  if (
    row.kind === 'link_confirm' &&
    provider.success &&
    row.user_id &&
    row.provider_user_id &&
    typeof clientState === 'string'
  ) {
    return {
      kind: 'link_confirm',
      provider: provider.data,
      userId: row.user_id,
      providerUserId: row.provider_user_id,
      clientState,
    };
  }
  return null;
}

function linkDoneUrl(
  provider: AuthProvider,
  clientState: string,
  outcome: { code: string } | { status: 'cancelled' }
): string {
  const target = new URL('grimoire://auth/link-done');
  if ('code' in outcome) {
    target.searchParams.set('code', outcome.code);
  } else {
    target.searchParams.set('status', outcome.status);
  }
  target.searchParams.set('provider', provider);
  target.searchParams.set('state', clientState);
  return target.toString();
}

function mapLinkStatus(status: LinkCredentialResult): AuthLinkCompleteResponse['status'] {
  return status === 'linked' ? 'ok'
    : status === 'conflict_other_user' ? 'conflict'
    : 'already_linked';
}

async function findLinkUser(env: Env, userId: string): Promise<UserRow | null> {
  return env.DB.prepare(
    'SELECT id, display_name, avatar_url, created_at, banned_at FROM users WHERE id = ?'
  ).bind(userId).first<UserRow>();
}

authRoutes.get('/providers', (c) => {
  const body: AuthProvidersResponse = { providers: isDiscordConfigured(c.env) ? ['steam', 'discord'] : ['steam'] };
  c.header('Cache-Control', 'public, max-age=300, s-maxage=300');
  return c.json(body);
});

authRoutes.get('/discord/begin', async (c) => {
  if (!isDiscordConfigured(c.env)) return c.json({ error: 'Discord login is not configured' }, 503);
  const limited = await rateLimitOrFail(c, c.env.AUTH_RL, `auth:${c.req.header('CF-Connecting-IP') ?? 'unknown'}`, 60);
  if (limited) return limited;
  const clientState = c.req.query('state');
  if (clientState !== undefined && !STATE_RE.test(clientState)) return c.json({ error: 'invalid state' }, 400);
  const state = randomToken();
  const entry: OAuthState = { kind: 'login', provider: 'discord', clientState };
  await storeOAuthState(c.env, state, entry, OAUTH_STATE_TTL_SEC);
  const url = buildDiscordAuthorizeUrl({
    clientId: c.env.DISCORD_CLIENT_ID!, redirectUri: c.env.DISCORD_REDIRECT_URI!, state,
  });
  return c.req.query('json') === '1' ? c.json({ redirect_url: url }) : c.redirect(url, 302);
});

authRoutes.get('/discord/callback', async (c) => {
  if (!isDiscordConfigured(c.env)) return c.json({ error: 'Discord login is not configured' }, 503);
  const limited = await rateLimitOrFail(c, c.env.AUTH_RL, `authcb:${c.req.header('CF-Connecting-IP') ?? 'unknown'}`, 60);
  if (limited) return limited;
  const params = new URL(c.req.url).searchParams;
  const entry = await consumeOAuthState(c.env, params.get('state'));
  if (!entry || entry.provider !== 'discord') return c.json({ error: 'invalid OAuth state' }, 400);
  if (params.has('error')) {
    return entry.kind === 'link'
      ? c.redirect(linkDoneUrl('discord', entry.clientState, { status: 'cancelled' }), 302)
      : c.json({ error: 'Discord sign-in cancelled' }, 400);
  }
  const code = params.get('code');
  if (!code) return c.json({ error: 'missing Discord authorization code' }, 400);
  const accessToken = await exchangeDiscordCode({
    clientId: c.env.DISCORD_CLIENT_ID!, clientSecret: c.env.DISCORD_CLIENT_SECRET!,
    redirectUri: c.env.DISCORD_REDIRECT_URI!, code,
  });
  const discordUser = accessToken ? await fetchDiscordUser(accessToken) : null;
  if (!discordUser) return c.json({ error: 'Discord sign-in failed' }, 401);

  if (entry.kind === 'link') {
    const user = await findLinkUser(c.env, entry.userId);
    if (!user) return c.json({ error: 'account not found' }, 404);
    if (user.banned_at !== null) return c.json({ error: 'account banned' }, 403);
    const confirmCode = randomToken();
    await storeOAuthState(
      c.env,
      confirmCode,
      {
        kind: 'link_confirm',
        provider: 'discord',
        userId: user.id,
        providerUserId: discordUser.id,
        clientState: entry.clientState,
      },
      LINK_CONFIRM_TTL_SEC
    );
    return c.redirect(linkDoneUrl('discord', entry.clientState, { code: confirmCode }), 302);
  }

  let user = await findUserByCredential(c.env, 'discord', discordUser.id);
  if (!user) {
    try {
      user = await createUserWithCredential(c.env, {
        provider: 'discord', providerUserId: discordUser.id,
        display_name: discordUser.displayName, avatar_url: discordUser.avatarUrl,
      });
    } catch (error) {
      // A simultaneous first login may have created the credential already.
      user = await findUserByCredential(c.env, 'discord', discordUser.id);
      if (!user) throw error;
    }
  }
  if (user.banned_at !== null) return c.json({ error: 'account banned' }, 403);
  await refreshUserProfile(c.env, user.id, {
    display_name: discordUser.displayName, avatar_url: discordUser.avatarUrl,
  });
  const token = randomToken();
  const ttl = Number(c.env.SESSION_TTL_SECONDS);
  const exp = Math.floor(Date.now() / 1000) + ttl;
  await c.env.SESSIONS.put(token, JSON.stringify({ user_id: user.id, exp }), { expirationTtl: ttl });
  const target = new URL('grimoire://auth/done');
  target.searchParams.set('token', token);
  target.searchParams.set('expires_at', String(exp));
  if (entry.clientState) target.searchParams.set('state', entry.clientState);
  return c.redirect(target.toString(), 302);
});

authRoutes.post('/:provider/link/begin', requireAuth, async (c) => {
  const provider = AuthProvider.safeParse(c.req.param('provider'));
  if (!provider.success) return c.json({ error: 'invalid provider' }, 400);
  if (provider.data === 'discord' && !isDiscordConfigured(c.env)) {
    return c.json({ error: 'Discord login is not configured' }, 503);
  }
  const user = c.get('user')!;
  const limited = await rateLimitOrFail(c, c.env.AUTH_RL, `link:${user.id}`, 60);
  if (limited) return limited;
  const parsed = AuthLinkBeginRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid request', issues: parsed.error.flatten() }, 400);
  if ((await listUserProviders(c.env, user.id)).includes(provider.data)) {
    return c.json({ error: 'Provider already linked to your account' }, 409);
  }
  const state = randomToken();
  const entry: OAuthState = { kind: 'link', provider: provider.data, userId: user.id, clientState: parsed.data.state };
  await storeOAuthState(c.env, state, entry, OAUTH_STATE_TTL_SEC);
  const redirect_url = provider.data === 'discord'
    ? buildDiscordAuthorizeUrl({ clientId: c.env.DISCORD_CLIENT_ID!, redirectUri: c.env.DISCORD_REDIRECT_URI!, state })
    : buildRedirectUrl({ realm: c.env.STEAM_REALM, returnTo: `${c.env.STEAM_RETURN_TO}?link=${encodeURIComponent(state)}` });
  const body: AuthLinkBeginResponse = { redirect_url };
  return c.json(body);
});

authRoutes.post('/link/complete', requireAuth, async (c) => {
  const user = c.get('user')!;
  const limited = await rateLimitOrFail(c, c.env.AUTH_RL, `link:${user.id}`, 60);
  if (limited) return limited;
  const parsed = AuthLinkCompleteRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'invalid request', issues: parsed.error.flatten() }, 400);
  const now = Math.floor(Date.now() / 1000);
  const deleted = await c.env.DB.prepare(
    `DELETE FROM oauth_states
      WHERE token = ? AND kind = 'link_confirm' AND user_id = ? AND client_state = ? AND expires_at > ?
     RETURNING provider, provider_user_id`
  ).bind(parsed.data.code, user.id, parsed.data.state, now).all<{
    provider: string;
    provider_user_id: string;
  }>();
  const row = deleted.results[0];
  const provider = row ? AuthProvider.safeParse(row.provider) : null;
  if (!row || !provider?.success || !row.provider_user_id) {
    return c.json({ error: 'invalid or expired link confirmation' }, 400);
  }
  const result = await linkCredentialToUser(c.env, {
    userId: user.id,
    provider: provider.data,
    providerUserId: row.provider_user_id,
  });
  const linked_providers = await listUserProviders(c.env, user.id);
  const body: AuthLinkCompleteResponse = {
    status: mapLinkStatus(result),
    provider: provider.data,
    linked_providers,
  };
  return c.json(body);
});

authRoutes.get('/steam/begin', async (c) => {
  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const limited = await rateLimitOrFail(c, c.env.AUTH_RL, `auth:${ip}`, 60);
  if (limited) return limited;

  // Optional CSRF nonce minted by the Electron client. We pass it through
  // openid.return_to so Steam echoes it back on the callback, then forward
  // it to grimoire://auth/done. The Worker does not store or interpret state
  // — verification happens client-side against the in-memory pending login.
  const state = c.req.query('state');
  if (state !== undefined && !STATE_RE.test(state)) {
    return c.json({ error: 'invalid state' }, 400);
  }

  const returnTo = state
    ? `${c.env.STEAM_RETURN_TO}?state=${encodeURIComponent(state)}`
    : c.env.STEAM_RETURN_TO;
  const url = buildRedirectUrl({
    realm: c.env.STEAM_REALM,
    returnTo,
  });
  // Default to a 302 — works with `<a href>` and BrowserWindow loadURL.
  // Pass ?json=1 if a caller wants the URL back as JSON instead.
  if (c.req.query('json')) {
    return c.json({ redirect_url: url });
  }
  return c.redirect(url, 302);
});

authRoutes.get('/steam/callback', async (c) => {
  // Throttle by IP. Steam's check_authentication is cheap on our side but
  // every hit makes us POST to Steam's verifier — abuse here can trip
  // Steam's own rate limits and lock out real users.
  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  const limited = await rateLimitOrFail(c, c.env.AUTH_RL, `authcb:${ip}`, 60);
  if (limited) return limited;

  const params = new URL(c.req.url).searchParams;
  if (params.has('link')) {
    const linkToken = params.get('link');
    const entry = await consumeOAuthState(c.env, linkToken);
    if (!entry || entry.kind !== 'link' || entry.provider !== 'steam') {
      return c.json({ error: 'invalid OAuth state' }, 400);
    }
    // Bind the signed Steam return URL to this linking attempt.
    const expectedReturnTo = `${c.env.STEAM_RETURN_TO}?link=${encodeURIComponent(linkToken!)}`;
    if (params.get('openid.return_to') !== expectedReturnTo) {
      return c.json({ error: 'invalid Steam openid response' }, 401);
    }
    const verified = await verifyCallback(params);
    if (!verified) return c.json({ error: 'invalid Steam openid response' }, 401);
    const user = await findLinkUser(c.env, entry.userId);
    if (!user) return c.json({ error: 'account not found' }, 404);
    if (user.banned_at !== null) return c.json({ error: 'account banned' }, 403);
    const confirmCode = randomToken();
    await storeOAuthState(
      c.env,
      confirmCode,
      {
        kind: 'link_confirm',
        provider: 'steam',
        userId: user.id,
        providerUserId: verified.steamid64,
        clientState: entry.clientState,
      },
      LINK_CONFIRM_TTL_SEC
    );
    return c.redirect(linkDoneUrl('steam', entry.clientState, { code: confirmCode }), 302);
  }
  const verified = await verifyCallback(params);
  if (!verified) {
    return c.json({ error: 'invalid Steam openid response' }, 401);
  }

  // Upsert user. If we already have them, optionally refresh display_name
  // and avatar from Steam (best-effort; failure is non-fatal).
  let user = await findUserBySteamId(c.env, verified.steamid64);
  const summary = await fetchPlayerSummary(verified.steamid64, c.env.STEAM_API_KEY);

  if (!user) {
    user = await createUserWithSteamCredential(c.env, {
      steamid64: verified.steamid64,
      display_name: summary?.personaname ?? `Player ${verified.steamid64.slice(-4)}`,
      avatar_url: summary?.avatarfull ?? null,
    });
  } else if (summary) {
    await refreshUserProfile(c.env, user.id, {
      display_name: summary.personaname,
      avatar_url: summary.avatarfull,
    });
    user = { ...user, display_name: summary.personaname, avatar_url: summary.avatarfull };
  }

  if (user.banned_at !== null) {
    return c.json({ error: 'account banned' }, 403);
  }

  // Mint a session token. 256 bits of entropy, base32-ish encoding.
  const tokenBytes = new Uint8Array(32);
  crypto.getRandomValues(tokenBytes);
  const token = Array.from(tokenBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const ttl = Number(c.env.SESSION_TTL_SECONDS);
  const exp = Math.floor(Date.now() / 1000) + ttl;
  await c.env.SESSIONS.put(
    token,
    JSON.stringify({ user_id: user.id, exp }),
    { expirationTtl: ttl }
  );

  // Bounce back to the Electron app via a custom-scheme URL the main process
  // intercepts. The desktop app registers `grimoire://` at install time.
  // If the caller passed a state nonce on /begin, Steam echoes it back via
  // openid.return_to; we forward it so the client can verify the callback
  // matches a login it actually initiated (login-CSRF defense — without this
  // an attacker could trick a victim's Grimoire into adopting the attacker's
  // freshly-minted session by hand-crafting a grimoire://auth/done URL).
  const target = new URL('grimoire://auth/done');
  target.searchParams.set('token', token);
  target.searchParams.set('expires_at', String(exp));
  const echoedState = params.get('state');
  if (echoedState && STATE_RE.test(echoedState)) {
    target.searchParams.set('state', echoedState);
  }
  return c.redirect(target.toString(), 302);
});

authRoutes.post('/logout', async (c) => {
  const header = c.req.header('Authorization');
  if (header?.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    if (token) await c.env.SESSIONS.delete(token);
  }
  return c.body(null, 204);
});
