import 'server-only';

import { cookies } from 'next/headers';

import { callbackTarget, connectorUrl } from '@/lib/server/connector/config';
import { CONSENT_SECONDS } from '@/lib/server/connector/consent';

export const CONSENT_PATH = '/admin/oauth/consent';
const NAME = 'connector-consent';

export function cookieOptions(handle: string) {
  const site = connectorUrl();
  // The UI gate runs a production build on local HTTP. Never trust request headers for this exception.
  const localHttp = site?.protocol === 'http:' && callbackTarget(site.href)?.loopback;
  return {
    httpOnly: true, sameSite: 'strict' as const, secure: !localHttp, path: CONSENT_PATH,
    maxAge: handle ? CONSENT_SECONDS : 0,
  };
}

export async function consentCookie() {
  const jar = await cookies();
  return {
    handle: jar.get(NAME)?.value ?? '',
    set(handle: string) {
      jar.set(NAME, handle, cookieOptions(handle));
    },
  };
}
