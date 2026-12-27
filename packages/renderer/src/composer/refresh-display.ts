import { useLayoutEffect, useRef } from 'react'

/**
 * Keep only the last committed presentation of this mounted binding. The live
 * catalog and projection remain the sole inputs to commands and menus. Once a
 * refresh settles, absence is authoritative too.
 */
export function useRefreshDisplay<T>(
  owner: object,
  value: T | undefined,
  refreshing: boolean,
  pending = false,
): T | undefined {
  const last = useRef<{ owner: object; value: T } | undefined>(undefined)
  useLayoutEffect(() => {
    if (last.current?.owner !== owner) last.current = undefined
    if (pending || (refreshing && value === undefined)) return
    last.current = value === undefined ? undefined : { owner, value }
  }, [owner, value, refreshing, pending])
  return refreshing && value === undefined && last.current?.owner === owner ? last.current.value : value
}
