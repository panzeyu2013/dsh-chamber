/**
 * Root OAuth callback routing policy (official web account login closure).
 *
 * The official DeepSeek account plugin handles the browser's authorization
 * redirect on `/oauth/callback` and validates that the request's Host is the
 * exact `callbackOrigin` the renderer supplied to `startSignIn`. In the chamber
 * N-ctx shell that origin is the loopback control-plane origin, not the managed
 * dsh Host's own `127.0.0.1:<dshPort>`. The root route therefore forwards this
 * one path to the LOCAL managed host while preserving the browser's Host header
 * verbatim, injecting the local launch-token cookie server-side, and never
 * touching static serving or a remote instance transport.
 *
 * This module is the pure validation half (no I/O, no logging) so the routing
 * truth table can be tested without a live host.
 */

/** The only path the account plugin accepts for the authorization redirect. */
export const OAUTH_CALLBACK_PATH = '/oauth/callback'

/** Bounded callback query forwarding; the real code/state pair is far smaller. */
export const OAUTH_CALLBACK_QUERY_MAX_BYTES = 16 * 1024

/** The validated forwarding plan for one callback request. */
export interface OAuthCallbackForwardPlan {
  /** The browser's Host authority, forwarded unchanged as the upstream Host. */
  readonly authority: string
  /** The raw query string (including the leading `?`), forwarded unchanged. */
  readonly search: string
}

/** A fail-closed rejection for one callback request. */
export interface OAuthCallbackRejection {
  readonly status: number
  readonly code: string
  readonly message: string
  readonly allow?: string
}

/** The pure routing decision. */
export type OAuthCallbackDecision =
  | { readonly ok: true; readonly plan: OAuthCallbackForwardPlan }
  | { readonly ok: false; readonly rejection: OAuthCallbackRejection }

/** Inputs read from the incoming HTTP request/URL. */
export interface OAuthCallbackRequestFacts {
  readonly method: string | undefined
  readonly pathname: string
  readonly search: string
  readonly host: string | string[] | undefined
}

/**
 * Validate a loopback HTTP Host authority exactly as the account plugin's
 * `loginOrigin` accepts its `callbackOrigin`: `localhost`, `127.0.0.1` or
 * `[::1]` with an explicit non-zero port and no credentials/path/query/fragment.
 * @returns the raw authority to preserve upstream, or null when inadmissible.
 */
export function oauthCallbackAuthority(host: string | string[] | undefined): string | null {
  if (typeof host !== 'string') return null
  // No whitespace, control characters, userinfo, path or query may ride into the
  // upstream Host header. The shape follows the account plugin's loginOrigin regex
  // (authority only; the scheme is added locally for URL parsing).
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\]):[0-9]+$/iu.test(host)) return null
  let parsed: URL
  try {
    parsed = new URL(`http://${host}`)
  } catch {
    return null
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.port === '' ||
    Number(parsed.port) === 0
  )
    return null
  return host
}

/**
 * Decide whether one request may be forwarded to the local Host.
 *
 * Only `GET /oauth/callback` is accepted. A malformed Host, oversized query or
 * any other path/method is rejected before any upstream/static/remote target is
 * chosen, so every failure is explicit and cannot fall through to the SPA.
 */
export function planOAuthCallbackRequest(facts: OAuthCallbackRequestFacts): OAuthCallbackDecision {
  if (facts.pathname !== OAUTH_CALLBACK_PATH) {
    return { ok: false, rejection: { status: 404, code: 'not_found', message: 'not found' } }
  }
  const method = facts.method === undefined || facts.method === '' ? 'GET' : facts.method
  if (method !== 'GET') {
    return {
      ok: false,
      rejection: { status: 405, code: 'method_not_allowed', message: 'oauth callback requires GET', allow: 'GET' },
    }
  }
  const authority = oauthCallbackAuthority(facts.host)
  if (authority === null) {
    return {
      ok: false,
      rejection: { status: 400, code: 'invalid_host', message: 'oauth callback requires a loopback Host authority' },
    }
  }
  const { search } = facts
  if (search !== '' && !search.startsWith('?')) {
    return {
      ok: false,
      rejection: { status: 400, code: 'invalid_query', message: 'oauth callback query is malformed' },
    }
  }
  if (/[\u0000-\u001f\u007f#]/u.test(search)) {
    return {
      ok: false,
      rejection: { status: 400, code: 'invalid_query', message: 'oauth callback query is malformed' },
    }
  }
  if (Buffer.byteLength(search, 'utf8') > OAUTH_CALLBACK_QUERY_MAX_BYTES) {
    return {
      ok: false,
      rejection: { status: 414, code: 'query_too_long', message: 'oauth callback query is too long' },
    }
  }
  return { ok: true, plan: { authority, search } }
}

/** Authenticated gateway hop. The callback code travels in the POST body, outside access-log URLs. */
export const GATEWAY_LOGIN_PATH = '/chamber/oauth/callback'

/** Project only the two fields consumed by dsh. The host alone can verify state and redeem the code. */
export function remoteCallbackQuery(raw: string): string | null {
  if (!raw || Buffer.byteLength(raw) > OAUTH_CALLBACK_QUERY_MAX_BYTES || /[\u0000-\u001f\u007f#]/u.test(raw))
    return null
  const query = new URLSearchParams(raw)
  const code = query.get('code')
  const state = query.get('state')
  if (!code || !state || query.getAll('code').length !== 1 || query.getAll('state').length !== 1) return null
  const body = new URLSearchParams({ code, state }).toString()
  return body.length + 1 <= OAUTH_CALLBACK_QUERY_MAX_BYTES ? body : null
}
