import 'server-only';

// Where the connector lives, and so whether it exists: set only in an environment meant to run it
// (production; the UI gate's local stack). Without it the route, its metadata and the consent page's
// submit are not there. Staging's deploy check refuses the variable (scripts/release/decide.mjs).
export function connectorUrl(): URL | null {
  const value = process.env.CONNECTOR_URL;
  if (!value) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const CLAUDE_HOSTS = ['claude.ai', 'claude.com'];
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1'];

// Where an approval may be sent: Claude's own callback (web, desktop, mobile) and the loopback callback
// Claude Code listens on, whatever its port. An authorization that would hand its code anywhere else is
// not approved, whoever asks (DESIGN §8.1).
export function isAllowedCallback(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  // `host` carries a non-default port, so Claude's callback is accepted on 443 only.
  if (url.protocol === 'https:') return CLAUDE_HOSTS.includes(url.host) && url.pathname === '/api/mcp/auth_callback';
  return url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname) && url.pathname === '/callback';
}
