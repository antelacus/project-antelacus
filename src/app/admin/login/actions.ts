'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { getSafeNextPath } from '@/lib/safe-next-path';
import { createSupabasePublicServerClient } from '@/lib/supabase/public-server';
import { createSupabaseServerClient } from '@/lib/supabase/server';

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(6),
  next: z.string().optional(),
});

export async function login(formData: FormData) {
  const parsed = loginSchema.safeParse({
    email: formData.get('email'),
    password: formData.get('password'),
    next: formData.get('next'),
  });

  const nextPath = getSafeNextPath(formData.get('next'), '/admin', '/admin');

  if (!parsed.success) {
    redirect(`/admin/login?error=validation&next=${encodeURIComponent(nextPath)}`);
  }

  // The credentials are tried on a client that keeps its session in memory, so the browser's cookies only
  // ever receive an admin's session. Any other account's correct password — the connector account's above
  // all — is answered like a wrong one, and the session it opened is closed: that one only, since signing
  // out everywhere would revoke what the account has authorised.
  const attempt = createSupabasePublicServerClient();
  const { data, error } = await attempt.auth.signInWithPassword({
    email: parsed.data.email,
    password: parsed.data.password,
  });
  const session = !error && data.user?.app_metadata?.role === 'admin' ? data.session : null;
  if (!error && !session) await attempt.auth.signOut({ scope: 'local' }).catch(() => undefined);

  const supabase = await createSupabaseServerClient();
  const kept = session ? await supabase.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token }) : null;
  if (!kept || kept.error) {
    redirect(`/admin/login?error=credentials&next=${encodeURIComponent(nextPath)}`);
  }

  revalidatePath('/admin', 'layout');
  redirect(nextPath);
}
