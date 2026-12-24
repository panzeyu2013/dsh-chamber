/**
 * Chamber host gateway: read-only projection of the instance's client-plugin
 * boot graph (`clientModules.graph()` — the same graph the client-modules node
 * half injects as `window.__DSH_BOOT__`). The graph endpoint is read-only and
 * runs in the web profile. The managed Swift host also attaches its private
 * parent-process task protection channel here.
 * Endpoint contract (global, fixed): namespace 'clientGraph', method 'graph' →
 * wire endpoint 'clientGraph/graph', returning the WebBootGraph shape
 * {rev, entries: [{id, url, rev, inject?, external?, immediately?}]}, single-sourced from
 * client-modules' protocol.ts (client/manifest.ts is only its re-export facade).
 * Vendor TypertGatewayService discovers live @Remote-marked subclasses; `static inject` orders after the node half.
 */

import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
// The `ctx.clientModules` augmentation and graph shape come from the node half.
import type { WebBootGraph } from '@deepseek-ai/dsh-client-modules'
import { installLocalHostLifecycle } from './local-host-lifecycle.mjs'

/** Remote-only gateway serving the composed client boot graph. */
export class ClientGraphGateway extends TypertRemoteService {
  static inject = ['clientModules']

  constructor(ctx: Context) {
    super(ctx, 'clientGraph')
    installLocalHostLifecycle(ctx)
  }

  /**
   * Read the current composed boot graph. It is a stable object between changes
   * (client-modules recomposes on plugin fiber events), so a plain read on every
   * call is the single source of truth — no local cache to keep synchronized.
   */
  @Remote('graph')
  graph(): WebBootGraph {
    return this.ctx.clientModules.graph()
  }
}

export default ClientGraphGateway
