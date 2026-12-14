import {
  bearerAuthChallengeResponse,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  McpServer,
  OAuthError,
  OAuthErrorCode,
  verifyBearerToken,
  type AuthInfo,
} from '@modelcontextprotocol/server';

import { revalidateTag } from 'next/cache';

import { getAdminServiceRoleClient, NotTheConnector, ReadOnlyEnvironment } from '@/lib/server/admin-auth';
import { callTool, readMode, TOOLS, toolsFor, tracedCalls, traceLine, type ToolDeps } from '@/lib/server/connector';
import { connectorUrl } from '@/lib/server/connector/config';
import { askAuth, verifyConnectorToken } from '@/lib/server/connector/verify';
import { mediaStorage } from '@/lib/server/media';

// The connector's address (mcp-publishing DESIGN §2): the protocol's shell and nothing else. In order —
// is the connector configured here, is the token the connector account's, where does the switch stand —
// and only then the SDK, which speaks MCP over the tools the switch position offers. The token is shown
// to Auth and to nothing else: the database is read and written with the client the outlet hands out.

const refusal = (status: number, message: string) =>
  Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } });

// A fresh server per request, holding exactly the tools of the position read for this request.
// `reached` takes the name of every tool a call got as far as: those leave their own line.
function serverFor(deps: ToolDeps, reached: string[]) {
  const server = new McpServer({ name: 'antelacus', version: '1.0.0' });
  for (const name of toolsFor(deps.mode)) {
    const { description, input, kind } = TOOLS[name];
    server.registerTool(name, { description, inputSchema: input, annotations: { readOnlyHint: kind === 'read' } }, async (args) => {
      reached.push(name);
      // A refusal is a result too, so the model can read why and what to do next.
      // Pictures travel as pictures, after the text that names them, not as text.
      const { thumbnails = [], ...result } = (await callTool(name, args, deps)) as Awaited<ReturnType<typeof callTool>> & { thumbnails?: { mimeType: string; data: string }[] };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }, ...thumbnails.map((picture) => ({ type: 'image' as const, ...picture }))],
        isError: !result.ok,
      };
    });
  }
  return server;
}

const handler = createMcpHandler(
  ({ authInfo }) => {
    const { deps, reached } = (authInfo?.extra ?? {}) as { deps?: ToolDeps; reached?: string[] };
    if (!deps || !reached) throw new Error('the connector was reached without its checks');
    return serverFor(deps, reached);
  },
  {
    responseMode: 'json',
    // Never the error's own words or the SDK's diagnostics: either can quote a request (REQ §6).
    onerror: (error) => console.error(`[connector] ${error.name}`),
    logger: {},
  },
);

async function handle(request: Request): Promise<Response> {
  const address = connectorUrl();
  if (!address) return new Response(null, { status: 404 });

  // The SDK's gate answers a missing or invalid token with the 401 that tells a client where to authorise.
  // Two refusals are not that: an account that may not use the connector, and an Auth server that could
  // not be asked — re-authorising would change neither, so the client must not be told to.
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(address);
  let refused: Response | undefined;
  let auth: AuthInfo;
  try {
    auth = await verifyBearerToken(request.headers.get('authorization'), {
      resourceMetadataUrl,
      verifier: {
        async verifyAccessToken(token) {
          const verdict = await verifyConnectorToken(token, { getUser: askAuth });
          if (verdict.ok) return { token, clientId: verdict.clientId, scopes: [], expiresAt: verdict.expiresAt };
          if (verdict.reason === 'not_the_connector_account') refused = refusal(403, 'This account may not use the connector.');
          if (verdict.reason === 'auth_unreachable') refused = refusal(503, 'The account could not be confirmed. Try again shortly.');
          throw new OAuthError(OAuthErrorCode.InvalidToken, 'The token is not valid here.');
        },
      },
    });
  } catch (error) {
    return refused ?? bearerAuthChallengeResponse(error, { resourceMetadataUrl });
  }

  const log = (line: string) => console.log(`[connector] ${line}`);
  // The write calls this request asks for. Read only now: nothing an unknown caller sends is looked at.
  const asked = request.method === 'POST' ? tracedCalls(await request.clone().text()) : [];

  // The connector account has no right of its own in the database: the outlet checks the token itself and
  // hands out the client that reads and writes for it. Where there is no such client there is no connector.
  let db: Awaited<ReturnType<typeof getAdminServiceRoleClient>>;
  try {
    db = await getAdminServiceRoleClient({ kind: 'token', token: auth.token });
  } catch (error) {
    if (error instanceof ReadOnlyEnvironment) return refusal(503, 'The connector cannot run in this environment.');
    // The account changed between the two checks, or Auth stopped answering.
    if (error instanceof NotTheConnector) return error.reason === 'auth_unreachable' ? refusal(503, 'The account could not be confirmed. Try again shortly.') : refusal(403, 'This account may not use the connector.');
    throw error;
  }

  // Read once: a call in progress finishes under the position it started with.
  const mode = await readMode(db);
  if (mode === 'off') {
    for (const call of asked) log(traceLine(call.name, call.input, 'connector_off'));
    return refusal(503, 'The connector is switched off.');
  }

  const deps: ToolDeps = {
    mode,
    db,
    // updateTag is a Server Action's; from a route the tag is expired at once instead.
    invalidate: (tag) => { revalidateTag(tag, { expire: 0 }); },
    log,
    origin: address.origin,
    storage: mediaStorage(db),
  };
  // The SDK answers with a stream and runs the tool while the stream is read. Next gathers the cache
  // invalidations of a request when its handler returns and applies them before the response ends, so one
  // asked for after that is dropped in silence: the answer is read to its end here, before it is returned.
  const reached: string[] = [];
  const answer = await handler.fetch(request, { authInfo: { ...auth, extra: { deps, reached } } });
  const body = answer.body ? await answer.arrayBuffer() : null;
  // A write call the protocol layer answered itself — its input had the wrong shape, or the tool is not
  // offered at this position — never reached the place a tool leaves its line: it is left here instead.
  for (const call of asked) {
    const at = reached.indexOf(call.name);
    if (at !== -1) reached.splice(at, 1);
    else log(traceLine(call.name, call.input, toolsFor(mode).includes(call.name) ? 'invalid_input' : 'not_available'));
  }
  return new Response(body, { status: answer.status, headers: answer.headers });
}

// GET and DELETE are the protocol's session operations; the SDK answers them 405 here, after the same checks.
export { handle as DELETE, handle as GET, handle as POST };
