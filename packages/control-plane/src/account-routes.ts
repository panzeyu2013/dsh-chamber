import type { ApiRequest, ApiResponse } from './api.ts'
import type { InstanceProxy, ProxyRequest, ProxyResponse } from './instance-proxy.ts'
import { OAUTH_CALLBACK_PATH } from './oauth-callback.ts'
import { createRemoteLoginRelay, REMOTE_LOGIN_PATH } from './remote-login.ts'
import type { Logger } from './types.ts'

/** The root callback is permanently local. Remote browsers return to dedicated ports. */
export function createAccountRoutes(proxy: InstanceProxy, logger: Logger, allowRemote: boolean) {
  const remote = allowRemote ? createRemoteLoginRelay(proxy) : undefined
  return {
    handle(req: ApiRequest, res: ApiResponse, url: URL, port: number | null): boolean {
      let task: Promise<void>
      if (url.pathname === OAUTH_CALLBACK_PATH) {
        task = proxy.handleLocalOAuthCallback(req as unknown as ProxyRequest, res as ProxyResponse, url)
      } else if (remote && url.pathname === REMOTE_LOGIN_PATH) {
        task = remote.handle(req, res, port)
      } else return false
      void task.catch(() => {
        // Callback errors may include code/state. Never stringify the request or the error.
        logger.error('oauth callback handler failure')
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end('{"error":"internal"}')
      })
      return true
    },
    closeAll() {
      remote?.closeAll()
    },
  }
}
