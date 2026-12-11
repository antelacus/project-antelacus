'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';

import { getSafeNextPath } from '@/lib/safe-next-path';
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

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.signInWithPassword({
    email: parsed.data.email,
    password: parsed.data.password,
  });

  // The admin is the only account with a session here. Any other account's correct password — the
  // connector account's above all — is answered like a wrong one, and the session it just opened is
  // closed: this one only, since signing out everywhere would revoke what that account has authorised.
  if (!error && data.user?.app_metadata?.role !== 'admin') {
    await supabase.auth.signOut({ scope: 'local' });
  }
  if (error || data.user?.app_metadata?.role !== 'admin') {
    redirect(`/admin/login?error=credentials&next=${encodeURIComponent(nextPath)}`);
  }

  revalidatePath('/admin', 'layout');
  redirect(nextPath);
}
