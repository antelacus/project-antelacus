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
