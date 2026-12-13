import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Hono } from 'hono';
import { optionalAuth } from '../src/middleware/auth.ts';
import { authRoutes } from '../src/routes/auth.ts';
import { meRoutes } from '../src/routes/me.ts';
import { isDiscordConfigured } from '../src/env.ts';
import { buildDiscordAuthorizeUrl, exchangeDiscordCode, fetchDiscordUser } from '../src/auth/discordOAuth.ts';
import { linkCredentialToUser, listUserProviders, unlinkCredentialFromUser } from '../src/db/queries.ts';
import { AuthProvidersResponse, AuthLinkBeginResponse, AuthLinkCompleteResponse, MeResponse, UnlinkProviderResponse } from '../packages/social-types/src/schemas.ts';
import { sqliteD1 } from './helpers/d1.mjs';

const app = new Hono();
app.use('*', optionalAuth);
app.route('/v1/auth', authRoutes);
app.route('/v1/me', meRoutes);
const CLIENT_STATE = 'client-state-0123456789abcdef';
const STEAM_ID = '76561198000000001';
const migrations = new URL('../migrations/', import.meta.url);

function fixture(t, { configured = true } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  const sessions = new Map();
  const puts = [];
  const deleted = [];
  const rateKeys = [];
  const calls = [];
  const discord = { id: '100001', global_name: ' Discord Name ', username: 'discord-user', avatar: 'avatar-hash' };
  const env = {
    DB: sqliteD1(db), STEAM_REALM: 'https://worker.example',
    STEAM_RETURN_TO: 'https://worker.example/v1/auth/steam/callback',
    STEAM_API_KEY: 'steam-key', SESSION_TTL_SECONDS: '2592000',
    ...(configured ? {
      DISCORD_CLIENT_ID: 'discord-client', DISCORD_CLIENT_SECRET: 'discord-secret',
      DISCORD_REDIRECT_URI: 'https://worker.example/v1/auth/discord/callback',
    } : {}),
    AUTH_RL: { async limit({ key }) { rateKeys.push(key); return { success: true }; } },
    SESSIONS: {
      async get(key, type) {
        const raw = sessions.get(key) ?? null;
        return type === 'json' && raw !== null ? JSON.parse(raw) : raw;
      },
      async put(key, value, options) { sessions.set(key, value); puts.push({ key, value, options }); },
      async delete(key) { sessions.delete(key); deleted.push(key); },
    },
  };
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === 'https://discord.com/api/oauth2/token') {
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['Content-Type'], 'application/x-www-form-urlencoded');
      const body = new URLSearchParams(init.body);
      assert.equal(body.get('client_id'), env.DISCORD_CLIENT_ID);
      assert.equal(body.get('client_secret'), env.DISCORD_CLIENT_SECRET);
      assert.equal(body.get('redirect_uri'), env.DISCORD_REDIRECT_URI);
      assert.equal(body.get('grant_type'), 'authorization_code');
      assert.equal(body.get('code'), 'discord-code');
      return Response.json({ access_token: 'discord-access-token' });
    }
    if (url === 'https://discord.com/api/v10/users/@me') {
      assert.equal(init.headers.Authorization, 'Bearer discord-access-token');
      return Response.json(discord);
    }
    if (url === 'https://steamcommunity.com/openid/login') {
      assert.equal(new URLSearchParams(init.body).get('openid.mode'), 'check_authentication');
      return new Response('ns:http://specs.openid.net/auth/2.0\nis_valid:true\n');
    }
    if (url.startsWith('https://api.steampowered.com/')) {
      return Response.json({ response: { players: [{ steamid: STEAM_ID, personaname: 'Steam Name', avatarfull: null }] } });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  const request = (path, { method = 'GET', body, token, rawBody } = {}) => app.request(`/v1${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(rawBody !== undefined ? { body: rawBody } : body === undefined ? {} : { body: JSON.stringify(body) }),
  }, env);
  const seed = (id, provider = 'steam', providerId = STEAM_ID, linkedAt = 1) => {
    db.prepare('INSERT INTO users (id, display_name, created_at) VALUES (?, ?, 1)').run(id, `${id} name`);
    db.prepare('INSERT INTO identity_credentials (provider, provider_user_id, user_id, linked_at) VALUES (?, ?, ?, ?)')
      .run(provider, providerId, id, linkedAt);
    sessions.set(id, JSON.stringify({ user_id: id, exp: 9999999999 }));
    return id;
  };
  const beginLogin = async (state = CLIENT_STATE) => {
    const response = await request(`/auth/discord/begin?json=1${state === null ? '' : `&state=${state}`}`);
    assert.equal(response.status, 200, await response.clone().text());
    return new URL((await response.json()).redirect_url).searchParams.get('state');
  };
  const callback = (state, extra = { code: 'discord-code' }) => request(`/auth/discord/callback?${new URLSearchParams({ state, ...extra })}`);
  const beginLink = async (provider, token) => {
    const response = await request(`/auth/${provider}/link/begin`, { method: 'POST', token, body: { state: CLIENT_STATE } });
    assert.equal(response.status, 200, await response.clone().text());
    const url = new URL(AuthLinkBeginResponse.parse(await response.json()).redirect_url);
    return provider === 'discord' ? url.searchParams.get('state') : new URL(url.searchParams.get('openid.return_to')).searchParams.get('link');
  };
  const steamCallback = (link, extra = {}) => request(`/auth/steam/callback?${new URLSearchParams({
    ...(link === undefined ? {} : { link }),
    'openid.return_to': `${env.STEAM_RETURN_TO}${link === undefined ? '' : `?link=${link}`}`,
    'openid.mode': 'id_res', 'openid.claimed_id': `https://steamcommunity.com/openid/id/${STEAM_ID}`,
    ...extra,
  })}`);
  const completeLink = (token, code, state = CLIENT_STATE) =>
    request('/auth/link/complete', { method: 'POST', token, body: { code, state } });
  return { db, env, sessions, puts, deleted, rateKeys, calls, discord, request, seed, beginLogin, callback, beginLink, steamCallback, completeLink };
}

function redirect(response, path = '/done') {
  assert.equal(response.status, 302);
  const url = new URL(response.headers.get('Location'));
  assert.equal(url.protocol, 'grimoire:');
  assert.equal(url.hostname, 'auth');
  assert.equal(url.pathname, path);
  return url.searchParams;
}

test('provider discovery and optional Discord configuration', async (t) => {
  const f = fixture(t, { configured: false });
  let response = await f.request('/auth/providers');
  assert.deepEqual(AuthProvidersResponse.parse(await response.json()), { providers: ['steam'] });
  assert.equal((await f.request('/auth/discord/begin')).status, 503);
  assert.equal((await f.request('/auth/discord/callback')).status, 503);
  f.seed('owner');
  assert.equal((await f.request('/auth/discord/link/begin', { method: 'POST', token: 'owner', body: { state: CLIENT_STATE } })).status, 503);
  Object.assign(f.env, { DISCORD_CLIENT_ID: 'client', DISCORD_CLIENT_SECRET: 'secret', DISCORD_REDIRECT_URI: 'https://worker.example/callback' });
  response = await f.request('/auth/providers');
  assert.deepEqual(await response.json(), { providers: ['steam', 'discord'] });
  assert.equal(isDiscordConfigured({ ...f.env, DISCORD_CLIENT_SECRET: '   ' }), false);
  assert.equal(isDiscordConfigured({ ...f.env, DISCORD_CLIENT_ID: 'replace-with-client-id' }), false);
});

test('Discord authorization URL requests only identify and preserves state and redirect URI', () => {
  const url = new URL(buildDiscordAuthorizeUrl({ clientId: 'client', redirectUri: 'https://worker.example/callback?x=1', state: CLIENT_STATE }));
  assert.equal(url.origin + url.pathname, 'https://discord.com/api/oauth2/authorize');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: 'client', response_type: 'code', redirect_uri: 'https://worker.example/callback?x=1', scope: 'identify', state: CLIENT_STATE,
  });
});

test('Discord HTTP helpers accept injected fetch and handle failed or malformed responses', async () => {
  const options = { clientId: 'id', clientSecret: 'secret', redirectUri: 'https://worker.example/callback', code: 'code' };
  assert.equal(await exchangeDiscordCode(options, async () => Response.json({ access_token: 'token' })), 'token');
  for (const data of [{}, { access_token: 1 }, { access_token: '' }, { access_token: ' ' }, null]) {
    assert.equal(await exchangeDiscordCode(options, async () => Response.json(data)), null);
  }
  for (const fetchImpl of [async () => new Response(null, { status: 500 }), async () => new Response('{'), async () => { throw new Error('network down'); }]) {
    assert.equal(await exchangeDiscordCode(options, fetchImpl), null);
    assert.equal(await fetchDiscordUser('token', fetchImpl), null);
  }
  for (const data of [null, {}, { id: 1 }, { id: '' }, { id: '   ' }]) {
    assert.equal(await fetchDiscordUser('token', async () => Response.json(data)), null);
  }
  assert.deepEqual(await fetchDiscordUser('token', async () => Response.json({ id: 'id/1', global_name: '  ', username: ' Name ', avatar: 'hash/1' })), {
    id: 'id/1', displayName: 'Name', avatarUrl: 'https://cdn.discordapp.com/avatars/id%2F1/hash%2F1.png?size=256',
  });
  assert.deepEqual(await fetchDiscordUser('token', async () => Response.json({ id: 'id', avatar: '' })), {
    id: 'id', displayName: 'Discord User', avatarUrl: null,
  });
  const longName = await fetchDiscordUser('token', async () => Response.json({ id: 'id', global_name: 'a'.repeat(80) }));
  assert.equal(longName.displayName.length, 64);
});

test('Discord login creates one user, mints a session, echoes client state, and rejects replay', async (t) => {
  const f = fixture(t);
  const state = await f.beginLogin();
  assert.match(state, /^[a-f0-9]{64}$/);
  assert.notEqual(state, CLIENT_STATE);
  const stored = f.db.prepare('SELECT kind, provider, client_state FROM oauth_states WHERE token = ?').get(state);
  assert.deepEqual({ ...stored }, { kind: 'login', provider: 'discord', client_state: CLIENT_STATE });
  const params = redirect(await f.callback(state));
  assert.equal(params.get('state'), CLIENT_STATE);
  assert.match(params.get('token'), /^[a-f0-9]{64}$/);
  const session = JSON.parse(f.sessions.get(params.get('token')));
  assert.equal(String(session.exp), params.get('expires_at'));
  assert.ok(Math.abs(session.exp - Math.floor(Date.now() / 1000) - 2592000) <= 1);
  assert.equal(f.puts.at(-1).options.expirationTtl, 2592000);
  assert.equal(f.db.prepare('SELECT token FROM oauth_states WHERE token = ?').get(state), undefined);
  const user = f.db.prepare('SELECT * FROM users').get();
  assert.equal(user.id, session.user_id);
  assert.equal(user.display_name, 'Discord Name');
  assert.equal(user.avatar_url, 'https://cdn.discordapp.com/avatars/100001/avatar-hash.png?size=256');
  assert.equal(f.db.prepare('SELECT user_id FROM identity_credentials WHERE provider = ? AND provider_user_id = ?').get('discord', '100001').user_id, user.id);
  const callCount = f.calls.length;
  assert.equal((await f.callback(state)).status, 400);
  assert.equal(f.calls.length, callCount);
  const me = await f.request('/me', { token: params.get('token') });
  assert.deepEqual(MeResponse.parse(await me.json()).linked_providers, ['discord']);
});

test('second Discord login reuses the user and refreshes name and avatar', async (t) => {
  const f = fixture(t);
  const first = redirect(await f.callback(await f.beginLogin()));
  const originalId = JSON.parse(f.sessions.get(first.get('token'))).user_id;
  Object.assign(f.discord, { global_name: ' Renamed ', avatar: null });
  const second = redirect(await f.callback(await f.beginLogin()));
  assert.equal(JSON.parse(f.sessions.get(second.get('token'))).user_id, originalId);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 1);
  const user = f.db.prepare('SELECT display_name, avatar_url FROM users').get();
  assert.deepEqual({ ...user }, { display_name: 'Renamed', avatar_url: null });
});

test('banned Discord user cannot obtain a session', async (t) => {
  const f = fixture(t);
  f.seed('banned', 'discord', f.discord.id);
  f.db.prepare('UPDATE users SET banned_at = 1 WHERE id = ?').run('banned');
  const state = await f.beginLogin();
  const count = f.puts.length;
  assert.equal((await f.callback(state)).status, 403);
  assert.equal(f.puts.length, count);
});

test('Discord login validates state, handles cancellation, and consumes failed callbacks', async (t) => {
  const f = fixture(t);
  assert.equal((await f.request('/auth/discord/begin?state=short')).status, 400);
  assert.equal(f.puts.length, 0);
  assert.equal((await f.request('/auth/discord/callback?code=discord-code')).status, 400);
  assert.equal((await f.callback('a'.repeat(64))).status, 400);
  let state = await f.beginLogin();
  let response = await f.callback(state, { error: 'access_denied' });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Discord sign-in cancelled' });
  assert.equal((await f.callback(state)).status, 400);
  state = await f.beginLogin();
  assert.equal((await f.callback(state, {})).status, 400);
  assert.equal((await f.callback(state)).status, 400);
  state = await f.beginLogin(null);
  assert.equal(redirect(await f.callback(state)).has('state'), false);
  response = await f.request('/auth/discord/begin');
  assert.equal(response.status, 302);
  assert.equal(new URL(response.headers.get('Location')).hostname, 'discord.com');
});

test('Discord upstream failures do not mint sessions and consume the state', async (t) => {
  const f = fixture(t);
  const state = await f.beginLogin();
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 502 }));
  assert.equal((await f.callback(state)).status, 401);
  assert.equal((await f.callback(state)).status, 400);
  assert.equal(f.puts.length, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM oauth_states').get().count, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0);
});

test('linking Discord to Steam requires authenticated desktop confirmation before committing', async (t) => {
  const f = fixture(t);
  f.seed('steam-owner');
  f.seed('other-user', 'steam', '76561198000000099');
  const state = await f.beginLink('discord', 'steam-owner');
  const params = redirect(await f.callback(state), '/link-done');
  assert.equal(params.get('provider'), 'discord');
  assert.equal(params.get('state'), CLIENT_STATE);
  const code = params.get('code');
  assert.match(code, /^[a-f0-9]{64}$/);
  // Callback alone must NOT attach the credential yet.
  assert.deepEqual(await listUserProviders(f.env, 'steam-owner'), ['steam']);
  // Wrong user or wrong client state must be rejected without consuming the code.
  assert.equal((await f.completeLink('other-user', code)).status, 400);
  assert.equal((await f.completeLink('steam-owner', code, 'wrong-client-state-0123456')).status, 400);
  assert.deepEqual(await listUserProviders(f.env, 'steam-owner'), ['steam']);
  // Initiating session confirms with matching state and commits the link.
  const complete = await f.completeLink('steam-owner', code);
  assert.equal(complete.status, 200);
  assert.deepEqual(AuthLinkCompleteResponse.parse(await complete.json()), {
    status: 'ok', provider: 'discord', linked_providers: ['steam', 'discord'],
  });
  // Confirmation code is single-use.
  assert.equal((await f.completeLink('steam-owner', code)).status, 400);
  const me = await f.request('/me', { token: 'steam-owner' });
  const data = MeResponse.parse(await me.json());
  assert.deepEqual(data.linked_providers, ['steam', 'discord']);
  assert.equal(data.user.display_name, 'steam-owner name');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 2);
  assert.equal((await f.callback(state)).status, 400);
  const login = redirect(await f.callback(await f.beginLogin()));
  assert.equal(JSON.parse(f.sessions.get(login.get('token'))).user_id, 'steam-owner');
});

test('linking Steam to Discord works with confirmation and preserves the legacy Steam login path', async (t) => {
  const f = fixture(t);
  f.seed('discord-owner', 'discord', f.discord.id);
  const link = await f.beginLink('steam', 'discord-owner');
  const params = redirect(await f.steamCallback(link), '/link-done');
  assert.equal(params.get('provider'), 'steam');
  assert.equal(params.get('state'), CLIENT_STATE);
  const code = params.get('code');
  assert.match(code, /^[a-f0-9]{64}$/);
  assert.equal(f.db.prepare('SELECT user_id FROM identity_credentials WHERE provider = ?').get('steam'), undefined);
  const complete = await f.completeLink('discord-owner', code);
  assert.equal(complete.status, 200);
  assert.deepEqual(AuthLinkCompleteResponse.parse(await complete.json()), {
    status: 'ok', provider: 'steam', linked_providers: ['discord', 'steam'],
  });
  assert.equal(f.db.prepare('SELECT user_id FROM identity_credentials WHERE provider = ?').get('steam').user_id, 'discord-owner');
  assert.equal((await f.steamCallback(link)).status, 400);
  const login = redirect(await f.steamCallback(undefined, { state: CLIENT_STATE }));
  assert.equal(login.get('state'), CLIENT_STATE);
  assert.equal(JSON.parse(f.sessions.get(login.get('token'))).user_id, 'discord-owner');
  const begin = await f.request(`/auth/steam/begin?json=1&state=${CLIENT_STATE}`);
  assert.equal(new URL((await begin.json()).redirect_url).searchParams.get('openid.return_to'), `${f.env.STEAM_RETURN_TO}?state=${CLIENT_STATE}`);
});

test('credential conflicts never merge or overwrite either account', async (t) => {
  const f = fixture(t);
  f.seed('steam-owner');
  f.seed('discord-owner', 'discord', f.discord.id);
  const discordCode = redirect(await f.callback(await f.beginLink('discord', 'steam-owner')), '/link-done').get('code');
  const discordDone = await f.completeLink('steam-owner', discordCode);
  assert.equal(AuthLinkCompleteResponse.parse(await discordDone.json()).status, 'conflict');
  const steamCode = redirect(await f.steamCallback(await f.beginLink('steam', 'discord-owner')), '/link-done').get('code');
  const steamDone = await f.completeLink('discord-owner', steamCode);
  assert.equal(AuthLinkCompleteResponse.parse(await steamDone.json()).status, 'conflict');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 2);
  assert.equal(f.db.prepare('SELECT user_id FROM identity_credentials WHERE provider = ?').get('discord').user_id, 'discord-owner');
  assert.equal(f.db.prepare('SELECT user_id FROM identity_credentials WHERE provider = ?').get('steam').user_id, 'steam-owner');
});

test('link begin requires authentication, a supported provider, valid JSON and an unlinked provider', async (t) => {
  const f = fixture(t);
  f.seed('owner');
  assert.equal((await f.request('/auth/discord/link/begin', { method: 'POST', body: { state: CLIENT_STATE } })).status, 401);
  assert.equal((await f.request('/auth/github/link/begin', { method: 'POST', token: 'owner', body: { state: CLIENT_STATE } })).status, 400);
  for (const body of [{}, { state: 'short' }, { state: '../unsafe/path' }]) {
    const response = await f.request('/auth/discord/link/begin', { method: 'POST', token: 'owner', body });
    assert.equal(response.status, 400);
    assert.ok((await response.json()).issues);
  }
  assert.equal((await f.request('/auth/discord/link/begin', { method: 'POST', token: 'owner', rawBody: '{' })).status, 400);
  const response = await f.request('/auth/steam/link/begin', { method: 'POST', token: 'owner', body: { state: CLIENT_STATE } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'Provider already linked to your account' });
  assert.equal(f.puts.length, 0);
  assert.ok(f.rateKeys.includes('link:owner'));
});

test('Discord link cancellation consumes the token and reports the client state', async (t) => {
  const f = fixture(t);
  f.seed('owner');
  const state = await f.beginLink('discord', 'owner');
  const params = redirect(await f.callback(state, { error: 'access_denied' }), '/link-done');
  assert.deepEqual(Object.fromEntries(params), { status: 'cancelled', provider: 'discord', state: CLIENT_STATE });
  assert.equal((await f.callback(state)).status, 400);
  assert.deepEqual(await listUserProviders(f.env, 'owner'), ['steam']);
  assert.equal(f.calls.length, 0);
});

test('callbacks reject wrong-provider, malformed and missing stored state', async (t) => {
  const f = fixture(t);
  f.seed('steam-owner');
  f.seed('discord-owner', 'discord', f.discord.id);
  const steamState = await f.beginLink('steam', 'discord-owner');
  assert.equal((await f.callback(steamState)).status, 400);
  assert.equal((await f.steamCallback(steamState)).status, 400);
  const discordState = await f.beginLink('discord', 'steam-owner');
  assert.equal((await f.steamCallback(discordState)).status, 400);
  assert.equal((await f.callback(discordState)).status, 400);
  assert.equal((await f.steamCallback('a'.repeat(64))).status, 400);
  const loginState = await f.beginLogin();
  f.db.prepare('UPDATE oauth_states SET kind = ? WHERE token = ?').run('bogus', loginState);
  assert.equal((await f.callback(loginState)).status, 400);
  assert.equal(f.db.prepare('SELECT token FROM oauth_states WHERE token = ?').get(loginState), undefined);
  assert.equal(f.calls.length, 0);
});

test('Steam linking rejects a signed return URL from a different attempt', async (t) => {
  const f = fixture(t);
  f.seed('owner', 'discord', f.discord.id);
  const state = await f.beginLink('steam', 'owner');
  assert.equal((await f.steamCallback(state, { 'openid.return_to': f.env.STEAM_RETURN_TO })).status, 401);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await listUserProviders(f.env, 'owner'), ['discord']);
});

test('link callbacks check whether the target account was deleted or banned', async (t) => {
  const f = fixture(t);
  f.seed('steam-owner');
  f.seed('discord-owner', 'discord', 'another-discord');
  let state = await f.beginLink('discord', 'steam-owner');
  f.db.prepare('UPDATE users SET banned_at = 1 WHERE id = ?').run('steam-owner');
  assert.equal((await f.callback(state)).status, 403);
  state = await f.beginLink('steam', 'discord-owner');
  f.db.prepare('UPDATE users SET banned_at = 1 WHERE id = ?').run('discord-owner');
  assert.equal((await f.steamCallback(state)).status, 403);
  f.db.prepare('UPDATE users SET banned_at = NULL').run();
  state = await f.beginLink('discord', 'steam-owner');
  f.db.prepare('DELETE FROM users WHERE id = ?').run('steam-owner');
  assert.equal((await f.callback(state)).status, 404);
  state = await f.beginLink('steam', 'discord-owner');
  f.db.prepare('DELETE FROM users WHERE id = ?').run('discord-owner');
  assert.equal((await f.steamCallback(state)).status, 404);
});

test('simultaneous link attempts return already_linked without attaching a second Discord account', async (t) => {
  const f = fixture(t);
  f.seed('owner');
  const first = await f.beginLink('discord', 'owner');
  const second = await f.beginLink('discord', 'owner');
  const firstCode = redirect(await f.callback(first), '/link-done').get('code');
  assert.equal(AuthLinkCompleteResponse.parse(await (await f.completeLink('owner', firstCode)).json()).status, 'ok');
  f.discord.id = 'different-discord';
  const secondCode = redirect(await f.callback(second), '/link-done').get('code');
  assert.equal(AuthLinkCompleteResponse.parse(await (await f.completeLink('owner', secondCode)).json()).status, 'already_linked');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM identity_credentials WHERE provider = ?').get('discord').count, 1);
});

test('unlink removes a provider, rejects missing or invalid providers, and prevents self-lockout', async (t) => {
  const f = fixture(t);
  f.seed('owner');
  const code1 = redirect(await f.callback(await f.beginLink('discord', 'owner')), '/link-done').get('code');
  await f.completeLink('owner', code1);
  let response = await f.request('/me/providers/discord', { method: 'DELETE', token: 'owner' });
  assert.equal(response.status, 200);
  assert.deepEqual(UnlinkProviderResponse.parse(await response.json()), { linked_providers: ['steam'] });
  response = await f.request('/me/providers/discord', { method: 'DELETE', token: 'owner' });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'Provider is not linked' });
  response = await f.request('/me/providers/steam', { method: 'DELETE', token: 'owner' });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'Cannot unlink your only sign-in method' });
  assert.equal((await f.request('/me/providers/github', { method: 'DELETE', token: 'owner' })).status, 400);
  assert.equal((await f.request('/me/providers/steam', { method: 'DELETE' })).status, 401);
  const code2 = redirect(await f.callback(await f.beginLink('discord', 'owner')), '/link-done').get('code');
  await f.completeLink('owner', code2);
  response = await f.request('/me/providers/steam', { method: 'DELETE', token: 'owner' });
  assert.deepEqual(await response.json(), { linked_providers: ['discord'] });
  response = await f.request('/me/providers/discord', { method: 'DELETE', token: 'owner' });
  assert.equal(response.status, 400);
});

test('unlink refuses to remove Steam when Discord is linked but disabled on the Worker', async (t) => {
  const f = fixture(t, { configured: false });
  f.seed('owner');
  await linkCredentialToUser(f.env, { userId: 'owner', provider: 'discord', providerUserId: f.discord.id });
  const response = await f.request('/me/providers/steam', { method: 'DELETE', token: 'owner' });
  assert.equal(response.status, 400);
  assert.deepEqual(await listUserProviders(f.env, 'owner'), ['steam', 'discord']);
  // Removing the disabled Discord credential is still allowed because Steam stays enabled.
  const ok = await f.request('/me/providers/discord', { method: 'DELETE', token: 'owner' });
  assert.equal(ok.status, 200);
  assert.deepEqual(UnlinkProviderResponse.parse(await ok.json()), { linked_providers: ['steam'] });
});

test('atomic unlink guard preserves one provider during concurrent requests', async (t) => {
  const f = fixture(t);
  f.seed('owner');
  await linkCredentialToUser(f.env, { userId: 'owner', provider: 'discord', providerUserId: f.discord.id });
  const results = await Promise.all([
    unlinkCredentialFromUser(f.env, 'owner', 'steam'),
    unlinkCredentialFromUser(f.env, 'owner', 'discord'),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['last_provider', 'unlinked']);
  assert.equal((await listUserProviders(f.env, 'owner')).length, 1);
});

test('atomic link insert handles a credential claimed by another user between check and insert', async (t) => {
  const f = fixture(t);
  f.seed('owner');
  f.seed('other', 'steam', '76561198000000002');
  const base = f.env.DB;
  let raced = false;
  f.env.DB = { ...base, prepare(sql) {
    const statement = base.prepare(sql);
    if (sql.startsWith('INSERT INTO identity_credentials')) {
      const run = statement.run.bind(statement);
      statement.run = async () => {
        if (!raced) {
          raced = true;
          f.db.prepare('INSERT INTO identity_credentials VALUES (?, ?, ?, ?)').run('discord', f.discord.id, 'other', 2);
        }
        return run();
      };
    }
    return statement;
  } };
  assert.equal(await linkCredentialToUser(f.env, { userId: 'owner', provider: 'discord', providerUserId: f.discord.id }), 'conflict_other_user');
  assert.deepEqual(await listUserProviders(f.env, 'owner'), ['steam']);
});

test('conditional link insert prevents simultaneous different credentials for the same provider', async (t) => {
  const f = fixture(t);
  f.seed('owner');
  const statuses = await Promise.all(['first', 'second'].map((providerUserId) => linkCredentialToUser(f.env, {
    userId: 'owner', provider: 'discord', providerUserId,
  })));
  assert.deepEqual(statuses.sort(), ['already_linked_self', 'linked']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM identity_credentials WHERE provider = ?').get('discord').count, 1);
});

test('provider listing deduplicates providers and sorts by earliest link time with stable ties', async (t) => {
  const f = fixture(t);
  f.seed('owner', 'discord', f.discord.id, 1);
  f.db.prepare('INSERT INTO identity_credentials VALUES (?, ?, ?, ?)').run('steam', STEAM_ID, 'owner', 2);
  f.db.prepare('INSERT INTO identity_credentials VALUES (?, ?, ?, ?)').run('discord', 'legacy-duplicate', 'owner', 3);
  assert.deepEqual(await listUserProviders(f.env, 'owner'), ['discord', 'steam']);
});

test('Discord auth and link routes honor AUTH_RL without minting state or sessions', async (t) => {
  const f = fixture(t);
  f.seed('owner');
  const state = await f.beginLogin();
  f.env.AUTH_RL.limit = async ({ key }) => { f.rateKeys.push(key); return { success: false }; };
  for (const response of [
    await f.request('/auth/discord/begin'),
    await f.callback(state),
    await f.request('/auth/discord/link/begin', { method: 'POST', token: 'owner', body: { state: CLIENT_STATE } }),
  ]) {
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('Retry-After'), '60');
  }
  assert.ok(f.rateKeys.includes('auth:unknown'));
  assert.ok(f.rateKeys.includes('authcb:unknown'));
  assert.ok(f.rateKeys.includes('link:owner'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM oauth_states').get().count, 1);
  assert.equal(f.puts.length, 0);
  assert.equal(f.calls.length, 0);
});
