import 'server-only';

import { createSupabasePublicServerClient } from '@/lib/supabase/public-server';
import { connectorUrl, isAllowedCallback } from './config';
import { CONNECTOR_ROLE } from './verify';

// The consent page's one decision (mcp-publishing DESIGN §4): signs in with the credentials typed for this
// one request, on a client of its own that keeps the session in memory — nothing reaches the browser's
// cookies, so whoever is signed in to the admin stays signed in and the connector account never is.

export type ConsentRequest = { authorizationId: string; email: string; password: string; decision: 'approve' | 'deny' };

export type ConsentOutcome =
  | { ok: true; redirectUrl: string }
  | { ok: false; reason: 'unavailable' | 'credentials' | 'authorization' | 'callback' | 'declined' };

export async function answerAuthorization({ authorizationId, email, password, decision }: ConsentRequest): Promise<ConsentOutcome> {
  if (!connectorUrl()) return { ok: false, reason: 'unavailable' };

  const supabase = createSupabasePublicServerClient();
  const { data: signedIn, error: signInError } = await supabase.auth.signInWithPassword({ email, password });
  if (signInError || !signedIn.session) return { ok: false, reason: 'credentials' };

  try {
    // Any other account, the admin's included, is answered like a wrong password.
    if (signedIn.user.app_metadata?.role !== CONNECTOR_ROLE) return { ok: false, reason: 'credentials' };

    // Reading the details is what ties the pending authorization to this account; only then can it be answered.
    const { data: details, error: detailsError } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
    if (detailsError || !details) return { ok: false, reason: 'authorization' };

    // This account approved this client before: the read above has already approved it again, and what came
    // back is the redirect carrying the code. Not following it is all that is left to decide.
    if (!('authorization_id' in details)) {
      if (decision === 'deny') return { ok: false, reason: 'declined' };
      return isAllowedCallback(details.redirect_url) ? { ok: true, redirectUrl: details.redirect_url } : { ok: false, reason: 'callback' };
    }

    if (!isAllowedCallback(details.redirect_uri)) return { ok: false, reason: 'callback' };
    const { data: answer, error: answerError } = decision === 'approve'
      ? await supabase.auth.oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true })
      : await supabase.auth.oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true });
    if (answerError || !answer) return { ok: false, reason: 'authorization' };
    return isAllowedCallback(answer.redirect_url) ? { ok: true, redirectUrl: answer.redirect_url } : { ok: false, reason: 'callback' };
  } finally {
    // This session only. A global sign-out would revoke every authorization the account has approved.
    await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
  }
}
