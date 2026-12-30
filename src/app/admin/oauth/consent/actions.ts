'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';

import { answerAuthorization, beginConsent, discardConsent } from '@/lib/server/connector/consent';
import { CONSENT_PATH, consentCookie } from './cookie';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const credentials = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

function back(authorizationId: string, error?: string) {
  return `${CONSENT_PATH}?authorization_id=${authorizationId}&${error ? 'error=' + error : 'review=1'}`;
}

export async function review(formData: FormData) {
  const cookie = await consentCookie();
  if (cookie.handle) {
    cookie.set('');
    await discardConsent(cookie.handle);
  }
  const authorizationId = id.safeParse(formData.get('authorization_id'));
  if (!authorizationId.success) redirect(CONSENT_PATH);
  const parsed = credentials.safeParse({ email: formData.get('email'), password: formData.get('password') });
  if (!parsed.success) redirect(back(authorizationId.data, 'credentials'));

  const outcome = await beginConsent({ authorizationId: authorizationId.data, ...parsed.data });
  if (!outcome.ok) redirect(back(authorizationId.data, outcome.reason));
  try {
    cookie.set(outcome.handle);
  } catch {
    await discardConsent(outcome.handle);
    redirect(back(authorizationId.data, 'expired'));
  }
  redirect(back(authorizationId.data));
}

export async function answer(formData: FormData) {
  const cookie = await consentCookie();
  cookie.set('');
  const authorizationId = id.safeParse(formData.get('authorization_id'));
  const decision = formData.get('decision');
  if (!authorizationId.success || (decision !== 'approve' && decision !== 'deny')) {
    await discardConsent(cookie.handle);
    redirect(CONSENT_PATH);
  }

  const outcome = await answerAuthorization(cookie.handle, authorizationId.data, decision);
  redirect(outcome.ok ? outcome.redirectUrl : back(authorizationId.data, outcome.reason));
}
