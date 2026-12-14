import { connectorUrl } from '@/lib/server/connector/config';
import { getSupabasePublicEnv } from '@/lib/supabase/public-env';

// Where a client goes to be authorised for the connector (RFC 9728): the 401 of /api/mcp points here.
// `resource` must equal the address the user typed into the client, character for character. Written out
// rather than built with the SDK's helper, which wants the authorization server's own metadata — that
// document is Supabase's to publish, not this site's to copy.
export const dynamic = 'force-dynamic';

export function GET() {
  const address = connectorUrl();
  if (!address) return new Response(null, { status: 404 });

  return Response.json(
    {
      resource: address.href,
      authorization_servers: [new URL('/auth/v1', getSupabasePublicEnv().url).href],
      bearer_methods_supported: ['header'],
    },
    { headers: { 'cache-control': 'no-store', 'access-control-allow-origin': '*' } },
  );
}
