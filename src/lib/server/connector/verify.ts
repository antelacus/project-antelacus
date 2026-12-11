import 'server-only';

import { getSupabasePublicEnv } from '@/lib/supabase/public-env';

// Who may call the connector: a token that Supabase Auth still vouches for, that belongs to the connector
// account as that account is right now, and that was issued by an approved authorization — not by signing
// in with the account's password. It does not tell clients apart (mcp-publishing DESIGN §4, §9).

/** Asks the Auth server for the account behind a token; null when Auth no longer knows the session. */
export type AccountLookup = (token: string) => Promise<{ id: string; app_metadata?: Record<string, unknown> | null } | null>;

export type TokenVerdict =
  | { ok: true; userId: string; clientId: string; /** Seconds since the epoch, as the token states it. */ expiresAt?: number }
  | { ok: false; reason: 'not_an_authorization' | 'session_unknown' | 'auth_unreachable' | 'not_the_connector_account' };

const AUTHORIZATION_CODE = 'oauth_provider/authorization_code';
export const CONNECTOR_ROLE = 'connector';

// Read before Auth has vouched for the token, so nothing here is trusted yet: a forged token can claim any
// client, and fails at the lookup. The claims only rule out what could never pass.
function authorizationOf(token: string): { clientId: string; expiresAt?: number } | null {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { client_id?: unknown; amr?: unknown; exp?: unknown };
    const methods = Array.isArray(claims.amr) ? claims.amr.map((entry) => (entry as { method?: unknown })?.method) : [];
    if (typeof claims.client_id !== 'string' || !claims.client_id || !methods.includes(AUTHORIZATION_CODE)) return null;
    return { clientId: claims.client_id, expiresAt: typeof claims.exp === 'number' ? claims.exp : undefined };
  } catch {
    return null;
  }
}

export async function verifyConnectorToken(token: string, { getUser }: { getUser: AccountLookup }): Promise<TokenVerdict> {
  const authorization = authorizationOf(token);
  if (!authorization) return { ok: false, reason: 'not_an_authorization' };

  let account: Awaited<ReturnType<AccountLookup>>;
  try {
    account = await getUser(token);
  } catch {
    return { ok: false, reason: 'auth_unreachable' };
  }
  if (!account) return { ok: false, reason: 'session_unknown' };
  // The account record, not the token's copy of it: a role removed a moment ago counts at once.
  if (account.app_metadata?.role !== CONNECTOR_ROLE) return { ok: false, reason: 'not_the_connector_account' };
  return { ok: true, userId: account.id, ...authorization };
}

const AUTH_TIMEOUT_MS = 5000;

// One request with a hard timeout and a three-way answer (the account, no such session, could not ask),
// which is why it is a plain fetch and not the Supabase client: the client folds the last two together.
export const askAuth: AccountLookup = async (token) => {
  const { url, publishableKey } = getSupabasePublicEnv();
  const res = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: publishableKey, authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
    cache: 'no-store',
  });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Auth answered ${res.status}`);
  return (await res.json()) as { id: string; app_metadata?: Record<string, unknown> | null };
};
