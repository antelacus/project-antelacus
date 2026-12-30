import 'server-only';

import { randomBytes } from 'node:crypto';

import { createSupabasePublicServerClient } from '@/lib/supabase/public-server';
import { answeredTarget, callbackTarget, connectorUrl, type CallbackTarget } from './config';
import { CONNECTOR_ROLE } from './verify';

export const CONSENT_SECONDS = 5 * 60;

type Client = ReturnType<typeof createSupabasePublicServerClient>;
type Review = { target: CallbackTarget; clientName: string | null; approvedBefore: boolean };
type Pending = {
  client: Client;
  authorizationId: string;
  review: Review;
  redirectUrl?: string;
  expiresAt: number;
  timer: NodeJS.Timeout;
};

type Failure = { ok: false; reason: 'unavailable' | 'credentials' | 'authorization' | 'callback' | 'expired' | 'declined' };
type Credentials = { authorizationId: string; email: string; password: string };

// Next can bundle the action and page separately. This store assumes a single process (DESIGN §9).
const shared = globalThis as typeof globalThis & { connectorConsents?: Map<string, Pending> };
const pending = shared.connectorConsents ??= new Map<string, Pending>();

async function signOut(client: Client) {
  // Global sign-out would also revoke earlier connections.
  await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
}

// Remove before any await, even for a mismatched or expired submission.
function take(handle: string) {
  const entry = pending.get(handle);
  if (entry) {
    pending.delete(handle);
    clearTimeout(entry.timer);
  }
  return entry;
}

export async function discardConsent(handle: string) {
  const entry = take(handle);
  if (entry) await signOut(entry.client);
}

export async function beginConsent({ authorizationId, email, password }: Credentials): Promise<{ ok: true; handle: string } | Failure> {
  if (!connectorUrl()) return { ok: false, reason: 'unavailable' };

  let client: Client | undefined;
  let retained = false;
  try {
    client = createSupabasePublicServerClient();
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data.session || data.user.app_metadata?.role !== CONNECTOR_ROLE) return { ok: false, reason: 'credentials' };

    // This read binds a pending request to the account. For a previously approved client it issues
    // the code immediately, in place of the details. Keep that redirect out of the review.
    const { data: details, error: failed } = await client.auth.oauth.getAuthorizationDetails(authorizationId);
    if (failed || !details) return { ok: false, reason: 'authorization' };
    const approvedBefore = !('authorization_id' in details);
    if (!approvedBefore && details.authorization_id !== authorizationId) return { ok: false, reason: 'authorization' };
    const target = approvedBefore ? answeredTarget(details.redirect_url) : callbackTarget(details.redirect_uri);
    if (!target) return { ok: false, reason: 'callback' };

    const handle = randomBytes(32).toString('base64url');
    const timer = setTimeout(() => discardConsent(handle), CONSENT_SECONDS * 1000);
    timer.unref();
    pending.set(handle, {
      client, authorizationId, timer, expiresAt: Date.now() + CONSENT_SECONDS * 1000,
      review: { target, approvedBefore, clientName: approvedBefore ? null : details.client.name },
      redirectUrl: approvedBefore ? details.redirect_url : undefined,
    });
    retained = true;
    return { ok: true, handle };
  } catch {
    return { ok: false, reason: 'authorization' };
  } finally {
    if (client && !retained) await signOut(client);
  }
}

export function consentReview(handle: string, authorizationId: string): Review | null {
  const entry = pending.get(handle);
  if (!entry || entry.authorizationId !== authorizationId || Date.now() >= entry.expiresAt) return null;
  return entry.review;
}

function checkedRedirect(redirectUrl: string, shown: CallbackTarget) {
  const actual = answeredTarget(redirectUrl);
  if (!actual || actual.address !== shown.address) return null;
  // Count repeated names too. Auth may reorder the query when it adds the response.
  const remaining = [...shown.parameters];
  for (const name of actual.parameters) {
    const index = remaining.indexOf(name);
    if (index < 0) return null;
    remaining.splice(index, 1);
  }
  return new URL(redirectUrl).href;
}

export async function answerAuthorization(handle: string, authorizationId: string, decision: 'approve' | 'deny'):
  Promise<{ ok: true; redirectUrl: string } | Failure> {
  const entry = take(handle);
  if (!entry) return { ok: false, reason: 'expired' };

  const { client, review } = entry;
  try {
    if (!connectorUrl()) return { ok: false, reason: 'unavailable' };
    if (entry.authorizationId !== authorizationId || Date.now() >= entry.expiresAt) return { ok: false, reason: 'expired' };

    let redirect = entry.redirectUrl;
    if (review.approvedBefore) {
      if (decision === 'deny') return { ok: false, reason: 'declined' };
    } else {
      const { data, error } = decision === 'approve'
        ? await client.auth.oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true })
        : await client.auth.oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true });
      if (error || !data) return { ok: false, reason: 'authorization' };
      redirect = data.redirect_url;
    }
    const redirectUrl = redirect && checkedRedirect(redirect, review.target);
    return redirectUrl ? { ok: true, redirectUrl } : { ok: false, reason: 'callback' };
  } catch {
    return { ok: false, reason: 'authorization' };
  } finally {
    await signOut(client);
  }
}
