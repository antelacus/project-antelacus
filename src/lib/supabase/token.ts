import 'server-only';

import { createClient } from '@supabase/supabase-js';

import type { Database } from '@/lib/server/database.types';
import { getSupabasePublicEnv } from './public-env';

// Reads as whoever the token belongs to: row-level security decides what comes back. For a caller that
// arrives with a bearer token instead of a browser session (the connector).
export function createSupabaseTokenClient(token: string) {
  const env = getSupabasePublicEnv();

  return createClient<Database>(env.url, env.publishableKey, { accessToken: async () => token });
}
