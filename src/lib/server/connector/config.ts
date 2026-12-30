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

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const RESPONSE_PARAMETERS = new Set(['code', 'state', 'iss', 'error', 'error_description', 'error_uri']);

export type CallbackTarget = {
  host: string;
  address: string;
  loopback: boolean;
  parameters: string[];
};

function readTarget(value: string): { target: CallbackTarget; response: string[] } | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  // URL.hash is also empty for a trailing '#'. Next cuts a redirect at the first ';' (DESIGN §8.5), so the
  // browser would go somewhere other than the address shown.
  if (url.username || url.password || url.href.includes('#') || url.href.includes(';')) return null;
  const loopback = LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
  const names = [...url.searchParams.keys()];
  return {
    target: {
      host: url.host,
      address: url.origin + url.pathname,
      loopback,
      parameters: names.filter((name) => !RESPONSE_PARAMETERS.has(name)),
    },
    response: names.filter((name) => RESPONSE_PARAMETERS.has(name)),
  };
}

/** A callback as the client registered it, before any answer: it may not carry an answer's parameters itself. */
export function callbackTarget(registered: string): CallbackTarget | null {
  const read = readTarget(registered);
  return read && !read.response.length ? read.target : null;
}

/**
 * The same callback once Auth has added its answer. Only the parts safe to show are returned. A response
 * parameter given twice, or a code beside an error, means the client had put one there; a single one
 * cannot be told from Auth's own (DESIGN §4).
 */
export function answeredTarget(redirectUrl: string): CallbackTarget | null {
  const read = readTarget(redirectUrl);
  if (!read || new Set(read.response).size !== read.response.length) return null;
  return read.response.includes('code') && read.response.includes('error') ? null : read.target;
}
