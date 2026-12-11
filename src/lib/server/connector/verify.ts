import 'server-only';

// Who may call the connector: a token that Supabase Auth still vouches for, that belongs to the connector
// account as that account is right now, and that was issued by an approved authorization — not by signing
// in with the account's password. It does not tell clients apart (mcp-publishing DESIGN §4, §9).

/** Asks the Auth server for the account behind a token; null when Auth no longer knows the session. */
export type AccountLookup = (token: string) => Promise<{ id: string; app_metadata?: Record<string, unknown> | null } | null>;

export type TokenVerdict =
  | { ok: true; userId: string; clientId: string }
  | { ok: false; reason: 'not_an_authorization' | 'session_unknown' | 'auth_unreachable' | 'not_the_connector_account' };

const AUTHORIZATION_CODE = 'oauth_provider/authorization_code';
export const CONNECTOR_ROLE = 'connector';

// Read before Auth has vouched for the token, so nothing here is trusted yet: a forged token can claim any
// client, and fails at the lookup. The claims only rule out what could never pass.
function authorizationOf(token: string): string | null {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { client_id?: unknown; amr?: unknown };
    const methods = Array.isArray(claims.amr) ? claims.amr.map((entry) => (entry as { method?: unknown })?.method) : [];
    return typeof claims.client_id === 'string' && claims.client_id && methods.includes(AUTHORIZATION_CODE) ? claims.client_id : null;
  } catch {
    return null;
  }
}

export async function verifyConnectorToken(token: string, { getUser }: { getUser: AccountLookup }): Promise<TokenVerdict> {
  const clientId = authorizationOf(token);
  if (!clientId) return { ok: false, reason: 'not_an_authorization' };

  let account: Awaited<ReturnType<AccountLookup>>;
  try {
    account = await getUser(token);
  } catch {
    return { ok: false, reason: 'auth_unreachable' };
  }
  if (!account) return { ok: false, reason: 'session_unknown' };
  // The account record, not the token's copy of it: a role removed a moment ago counts at once.
  if (account.app_metadata?.role !== CONNECTOR_ROLE) return { ok: false, reason: 'not_the_connector_account' };
  return { ok: true, userId: account.id, clientId };
}
