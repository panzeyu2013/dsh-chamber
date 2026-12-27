import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SshInstanceSpec } from '../global.d.ts'
import { createConnectionRows, loadConnectionSnapshot, ssh, connectionKey } from './connection-rows.ts'
import { errorMessage } from './error-text.ts'
import { type ConnectionsSectionProps } from './connections-section-props.ts'

// Keep an open dialog tied to its row, including during a synchronous
// roster replacement before React commits the new set of cards.
export function useConnectionDialog<T extends { kind: 'local' } | { spec: SshInstanceSpec }>(
  rows: ReturnType<typeof createConnectionRows>,
) {
  const [selected, setSelected] = useState<T | null>(null)
  const ownsTarget = () => !!selected && (!('spec' in selected) || rows.owns(selected.spec))
  const target = ownsTarget() ? selected : null
  useEffect(() => {
    if (selected && !target) setSelected(null)
  }, [selected, target])
  return [target, setSelected, ownsTarget] as const
}

export function useConnectionRoster(t: ConnectionsSectionProps['t']) {
  const [hostSshPasswordSupported, setHostSshPasswordSupported] = useState<boolean>()
  // Older Swift builds have no capability field on the roster reply.
  const sshPasswordSupported = hostSshPasswordSupported ?? window.dshChamber?.platform === 'darwin'
  const [rows] = useState(createConnectionRows)
  const { instances, statuses } = useSyncExternalStore(rows.subscribe, rows.getSnapshot)
  const { setInstances } = rows
  const [rosterError, setRosterError] = useState<string | null>(null)
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const [opError, setOpError] = useState<Record<string, string>>({})

  // The preload bridge is exposed asynchronously after dsh-chamber:info; while absent
  // the SSH surface is inert — track its arrival so the mount-time loads retry once.
  const [bridgeUp, setBridgeUp] = useState<boolean>(() => ssh() !== null)
  // Whether the remote roster is mid-load (first paint / refresh).
  const [rosterLoading, setRosterLoading] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<SshInstanceSpec | null>(null)
  const [deleting, setDeleting] = useState(false)
  const clearOpError = useCallback((id: string): void => {
    setOpError(prev => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])

  /** 装载注册表实例；每个实例回读一次隧道 phase 与（配置了服务时的）systemd 激活态。 */
  const loadRemote = useCallback(async (): Promise<void> => {
    const bridge = ssh()
    if (bridge === null) return
    const ticket = rows.beginRead()
    setRosterLoading(true)
    try {
      const { instances: specs, status, sshPasswordSupported: supported } = await loadConnectionSnapshot(bridge)
      if (!rows.current(ticket)) return
      setHostSshPasswordSupported(supported)
      setInstances(specs, status)
      setOpError(previous => {
        if (!Object.keys(previous).length) return previous
        const live = new Set(specs.map(connectionKey))
        return Object.fromEntries(Object.entries(previous).filter(([key]) => live.has(key)))
      })
      setRosterError(null)
      // 背景刷新只更新投影，不清除行内错误——并发用户操作刚设置的错误不能被背景成功误清。
      for (const spec of specs) {
        if (!status)
          void bridge
            .status(spec.id)
            .then(projection => {
              if (rows.current(ticket) && rows.owns(spec)) rows.publish(spec.id, projection)
            })
            .catch((err: unknown) => {
              if (rows.current(ticket) && rows.owns(spec))
                setOpError(prev => ({ ...prev, [connectionKey(spec)]: errorMessage(err) }))
            })
        if (spec.serviceName === null) continue
        void bridge
          .is_active(spec.id)
          .then(result => {
            if (!rows.current(ticket) || !rows.owns(spec)) return
            if ('error' in result) setOpError(prev => ({ ...prev, [connectionKey(spec)]: result.error }))
            else {
              rows.publish(spec.id, result)
            }
          })
          .catch((err: unknown) => {
            if (rows.current(ticket) && rows.owns(spec))
              setOpError(prev => ({ ...prev, [connectionKey(spec)]: errorMessage(err) }))
          })
      }
    } catch (err) {
      if (rows.current(ticket)) setRosterError(errorMessage(err))
    } finally {
      if (rows.current(ticket)) setRosterLoading(false)
    }
  }, [rows, setInstances])

  const executing = useRef(new Set<string>())
  /** Transport and service commands both return the row's ordered projection. */
  const runConnectionOp = useCallback(
    async (
      row: SshInstanceSpec,
      op: 'connect' | 'disconnect' | 'start_service' | 'stop_service' | 'restart_service' | 'is_active',
    ): Promise<void> => {
      const bridge = ssh()
      if (!bridge || !rows.owns(row)) return
      const { id } = row

      const key = connectionKey(row)
      if (executing.current.has(key)) return
      executing.current.add(key)
      setBusy(new Set(executing.current))
      try {
        const result = await bridge[op](id)
        if (!rows.owns(row)) return
        if (result && 'error' in result) {
          setOpError(prev => ({ ...prev, [key]: result.error }))
          return
        }
        rows.publish(id, result)
        clearOpError(key)
      } catch (err) {
        if (rows.owns(row)) setOpError(prev => ({ ...prev, [key]: errorMessage(err) }))
      } finally {
        executing.current.delete(key)
        setBusy(new Set(executing.current))
      }
    },
    [clearOpError, rows],
  )
  const removeInstance = useCallback(async (): Promise<void> => {
    const bridge = ssh()
    if (bridge === null || pendingDelete === null || !rows.owns(pendingDelete)) return
    const key = connectionKey(pendingDelete)
    if (executing.current.has(key)) return
    executing.current.add(key)
    setBusy(new Set(executing.current))
    setDeleting(true)
    try {
      // Exact id-addressed main transaction: never send a roster snapshot — a stale
      // read-modify-write could delete a connection added concurrently after this dialog opened.
      const saved = await bridge.delete_connection(pendingDelete.id)
      void loadRemote()
      setPendingDelete(current => (current === pendingDelete ? null : current))
      // Loud-failure invariant: delete_connection returns the authoritative current
      // registry — if the deletion did not land, say so instead of a silent no-op.
      if (saved.some(instance => instance.id === pendingDelete.id)) {
        setOpError(prev => ({ ...prev, [key]: t('deleteNotEffective') }))
      } else {
        clearOpError(key)
      }
    } catch (err) {
      // 删除失败：卡片保留，错误留在卡片与弹窗内
      setOpError(prev => ({ ...prev, [key]: errorMessage(err) }))
    } finally {
      executing.current.delete(key)
      setBusy(new Set(executing.current))
      setDeleting(false)
    }
  }, [rows, pendingDelete, clearOpError, loadRemote, t])
  useEffect(() => {
    if (!bridgeUp) return
    const bridge = ssh()
    if (bridge === null) return

    const unsubscribe = bridge.onStatusChanged(payload => {
      if (rows.publish(payload.id, payload.status)) {
        const row = rows.getSnapshot().instances.find(item => item.id === payload.id)
        if (row) clearOpError(connectionKey(row))
      }
    })
    // 注册表变更推送：设置页之外的增删改即刻重拉 roster——否则外部编辑要等重挂载才可见。
    const unsubscribeInstances = bridge.onInstancesChanged(() => {
      void loadRemote()
    })
    void loadRemote()
    return () => {
      rows.beginRead()
      unsubscribe()
      unsubscribeInstances()
    }
  }, [bridgeUp, clearOpError, loadRemote, rows])

  // Poll for the bridge while it is absent (preload exposes it after the async dsh-chamber:info round-trip).
  useEffect(() => {
    if (bridgeUp) return
    const timer = setInterval(() => {
      if (ssh() !== null) setBridgeUp(true)
    }, 500)
    return () => {
      clearInterval(timer)
    }
  }, [bridgeUp])

  useEffect(() => {
    if (pendingDelete && !rows.owns(pendingDelete)) setPendingDelete(null)
  }, [rows, instances, pendingDelete])
  return {
    rows,
    instances,
    statuses,
    sshPasswordSupported,
    bridgeUp,
    rosterLoading,
    rosterError,
    busy,
    opError,
    runConnectionOp,
    loadRemote,
    pendingDelete,
    setPendingDelete,
    deleting,
    removeInstance,
  }
}
