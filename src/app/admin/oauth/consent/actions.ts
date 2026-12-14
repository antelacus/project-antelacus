'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';

import { answerAuthorization } from '@/lib/server/connector/consent';

const consentSchema = z.object({
  authorizationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  email: z.string().trim().email(),
  password: z.string().min(1),
  decision: z.enum(['approve', 'deny']),
});

export async function answer(formData: FormData) {
  const authorizationId = String(formData.get('authorization_id') ?? '');
  const back = (reason: string) => `/admin/oauth/consent?authorization_id=${encodeURIComponent(authorizationId)}&error=${reason}`;

  const parsed = consentSchema.safeParse({
    authorizationId,
    email: formData.get('email'),
    password: formData.get('password'),
    decision: formData.get('decision'),
  });
  if (!parsed.success) redirect(back('credentials'));

  const outcome = await answerAuthorization(parsed.data);
  redirect(outcome.ok ? outcome.redirectUrl : back(outcome.reason));
}
