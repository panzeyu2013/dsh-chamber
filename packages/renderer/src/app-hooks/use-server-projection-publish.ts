/**
 * 服务器投影的发布闸与缓存（性能 A1/A2）：
 *  - useServerProjectionCaches 持有 derive 的按来源投影缓存与签名片段缓存（都在本 hook 内建，App 只透传）；
 *  - usePublishServerProjection 按内容去重，把最终签名绑定到发布的数组。
 *    屏上侧栏读结构和会话行快照，各自比较所消费的字段。
 */
import { useEffect, useRef } from 'react'
import {
  cachedServersProjectionSignature,
  chamberBridge,
  countChangedProjectionSources,
  createChamberProjectionSignatureCache,
  recordProjectionPublish,
  rememberServersProjectionSignature,
  type ChamberProjectionSignatureCache,
  type ChamberServerAggregate,
} from '@dsh-chamber/dsh-chamber-client-core'
import { createServerProjectionCache, type ServerProjectionCache } from '../host/servers.ts'

export interface ServerProjectionCaches {
  readonly servers: ServerProjectionCache
  readonly signature: ChamberProjectionSignatureCache
}

export function useServerProjectionCaches(): ServerProjectionCaches {
  const ref = useRef<ServerProjectionCaches | null>(null)
  if (ref.current === null) {
    ref.current = {
      servers: createServerProjectionCache(),
      signature: createChamberProjectionSignatureCache(),
    }
  }
  return ref.current
}

export function usePublishServerProjection(
  servers: ChamberServerAggregate[],
  caches: ServerProjectionCaches,
  // Git 布局版本（design 08 §3.2-§3.3）：派生 checkout 行的来源通道推进时必须走一次发布
  // 流程，即使内容签名巧合未变。侧栏读到相同的快照时会跳过渲染。
  gitFlagsVersion = 0,
): void {
  const lastGateRef = useRef('')
  // 诊断仪表（design 05 §3）：上次真正发布的数组，用于数「本次发布的 servers 变化来源数」。
  // 来源对象由投影缓存按身份保持（未变来源是同一个对象），因此身份比较即变化判定。
  const lastPublishedRef = useRef<readonly ChamberServerAggregate[] | null>(null)
  useEffect(() => {
    const signature = cachedServersProjectionSignature(servers, caches.signature)
    const gate = `${gitFlagsVersion}\u0000${signature}`
    if (gate === lastGateRef.current) return
    lastGateRef.current = gate
    // 绑定纯内容签名。Git 布局版本是本发布闸的额外输入。
    rememberServersProjectionSignature(servers, signature)
    recordProjectionPublish(countChangedProjectionSources(lastPublishedRef.current, servers))
    lastPublishedRef.current = servers
    chamberBridge.publish(servers)
  }, [servers, caches, gitFlagsVersion])
}
