import 'server-only';

import { redirect } from 'next/navigation';
import type { User } from '@supabase/supabase-js';

import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseServiceRoleClient } from '@/lib/supabase/service-role';
import { askAuth, verifyConnectorToken, type TokenVerdict } from './connector/verify';
import { hasSupabaseServiceRoleEnv, READ_ONLY_MESSAGE, ReadOnlyEnvironment } from './supabase-env';

export { READ_ONLY_MESSAGE, ReadOnlyEnvironment };

export type AdminSession = {
  email: string;
  user: User;
};

// An admin is a user whose app_metadata.role is 'admin': only the service role can set app_metadata, and
// the RLS policies read the same claim (supabase/migrations/20260928100000_admin_read.sql). getUser() asks
// the Auth server, so a role set a moment ago counts here at once; RLS sees it after the next sign-in.
export async function getAdminSession(): Promise<AdminSession | null> {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user?.email || user.app_metadata?.role !== 'admin') {
    return null;
  }

  return {
    email: user.email.trim().toLowerCase(),
    user,
  };
}

export async function requireAdminUser(nextPath: string = '/admin'): Promise<AdminSession> {
  const session = await getAdminSession();

  if (session) {
    return session;
  }

  const loginUrl = new URL('/admin/login', 'http://localhost');
  loginUrl.searchParams.set('next', nextPath);
  redirect(`${loginUrl.pathname}${loginUrl.search}`);
}

// Reads: the admin's own session, so RLS decides what it sees (drafts included, for an admin).
export async function getAdminReadClient(nextPath: string = '/admin') {
  await requireAdminUser(nextPath);
  return createSupabaseServerClient();
}

/** What a caller holds. The entry point names the kind; it is never guessed from the request. */
export type Credential = { kind: 'session'; nextPath?: string } | { kind: 'token'; token: string };

export class NotTheConnector extends Error {
  constructor(readonly reason: Exclude<TokenVerdict, { ok: true }>['reason']) {
    super('This account may not use the connector.');
    this.name = 'NotTheConnector';
  }
}

// The connector's side of the door: the token itself is checked, every time (connector/verify.ts).
export async function requireConnectorToken(token: string): Promise<Extract<TokenVerdict, { ok: true }>> {
  const verdict = await verifyConnectorToken(token, { getUser: askAuth });
  if (!verdict.ok) throw new NotTheConnector(verdict.reason);
  return verdict;
}

// The service-role client bypasses RLS, so it is handed out only here, after the check that belongs to the
// credential: a browser session must be the admin's, a token must be the connector's. The two never stand
// in for each other — a token call does not look at cookies, a session call takes no token — so an admin's
// token opens nothing and neither does the connector account's session. The admin uses it for writes only
// (it reads through its own session, above); the connector uses it for everything, because the connector
// account holds no right of its own in the database and its token is never sent there. A check in a layout
// does not protect a page: Next renders both in parallel and streams the page's data before the layout's
// redirect lands.
export async function getAdminServiceRoleClient(credential: Credential) {
  if (credential.kind === 'token') await requireConnectorToken(credential.token);
  else await requireAdminUser(credential.nextPath);
  if (!hasSupabaseServiceRoleEnv()) throw new ReadOnlyEnvironment();
  return createSupabaseServiceRoleClient();
}
