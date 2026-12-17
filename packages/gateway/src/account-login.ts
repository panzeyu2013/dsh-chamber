import {
  GATEWAY_LOGIN_PATH,
  OAUTH_CALLBACK_QUERY_MAX_BYTES,
  remoteCallbackQuery,
  type ApiRequest,
  type ApiResponse,
  type PlaneMiddlewareContext,
  type ProxyRequest,
  type ProxyResponse,
} from '@dsh-chamber/control-plane'
import type { AuthProvider } from './auth.ts'
import { jsonResponse, readBoundedBody } from './http-utils.ts'

export { GATEWAY_LOGIN_PATH }

/** The desktop authenticates against the gateway's real authority. Only this
 * fixed hop restores the assigned browser port for the managed dsh callback. */
export async function handleGatewayLogin(
  req: ApiRequest,
  res: ApiResponse,
  url: URL,
  ctx: PlaneMiddlewareContext,
  authKind: AuthProvider['kind'],
  stale: () => boolean,
): Promise<true> {
  if (stale()) return true
  if (authKind === 'none' || url.search) return jsonResponse(res, 403, { code: 'forbidden' })
  if (req.method === 'HEAD') {
    res.writeHead(204, { 'x-chamber-remote-login': '1', 'cache-control': 'no-store' })
    res.end()
    return true
  }
  if (req.method !== 'POST') return jsonResponse(res, 405, { code: 'method_not_allowed' })
  const port = req.headers['x-chamber-callback-port']
  if (
    typeof port !== 'string' ||
    !/^[1-9]\d{0,4}$/u.test(port) ||
    Number(port) > 65535 ||
    port === '80' ||
    req.headers['content-type'] !== 'application/x-www-form-urlencoded'
  )
    return jsonResponse(res, 400, { code: 'bad_request' })
  const input = await readBoundedBody(req, OAUTH_CALLBACK_QUERY_MAX_BYTES, 5000)
  if (input.kind !== 'body') {
    if (input.kind === 'oversize') {
      jsonResponse(res, 413, { code: 'body_too_large' })
      req.destroy?.()
    }
    return true
  }
  const body = remoteCallbackQuery(input.buffer.toString('utf8'))
  if (body === null) return jsonResponse(res, 400, { code: 'bad_request' })
  if (stale()) return true
  // Drop gateway credentials, browser headers and body framing. The local
  // proxy supplies its own launch cookie, admission and response filters.
  req.headers = { host: `127.0.0.1:${port}` }
  req.method = 'GET'
  const callback = new URL(`http://127.0.0.1:${port}/oauth/callback?${body}`)
  await ctx.instanceProxy.handleLocalOAuthCallback(req as unknown as ProxyRequest, res as ProxyResponse, callback)
  return true
}
