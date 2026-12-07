interface DiscordAuthorizeOptions {
  clientId: string;
  redirectUri: string;
  state: string;
}

interface DiscordCodeOptions extends Omit<DiscordAuthorizeOptions, 'state'> {
  clientSecret: string;
  code: string;
}

export function buildDiscordAuthorizeUrl({ clientId, redirectUri, state }: DiscordAuthorizeOptions): string {
  const url = new URL('https://discord.com/api/oauth2/authorize');
  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: 'identify',
    state,
  }).toString();
  return url.toString();
}

export async function exchangeDiscordCode(
  { clientId, clientSecret, redirectUri, code }: DiscordCodeOptions,
  fetchImpl: typeof fetch = fetch
): Promise<string | null> {
  try {
    const response = await fetchImpl('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code,
        grant_type: 'authorization_code',
      }).toString(),
    });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    if (typeof data !== 'object' || data === null || !('access_token' in data)) return null;
    return typeof data.access_token === 'string' && data.access_token.trim()
      ? data.access_token : null;
  } catch {
    return null;
  }
}

export async function fetchDiscordUser(
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ id: string; displayName: string; avatarUrl: string | null } | null> {
  try {
    const response = await fetchImpl('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    if (typeof data !== 'object' || data === null || !('id' in data)
      || typeof data.id !== 'string' || !data.id.trim()) return null;
    const globalName = 'global_name' in data && typeof data.global_name === 'string'
      ? data.global_name.trim() : '';
    const username = 'username' in data && typeof data.username === 'string'
      ? data.username.trim() : '';
    const avatar = 'avatar' in data && typeof data.avatar === 'string' ? data.avatar.trim() : '';
    return {
      id: data.id,
      displayName: (globalName || username || 'Discord User').slice(0, 64),
      avatarUrl: avatar
        ? `https://cdn.discordapp.com/avatars/${encodeURIComponent(data.id)}/${encodeURIComponent(avatar)}.png?size=256`
        : null,
    };
  } catch {
    return null;
  }
}
