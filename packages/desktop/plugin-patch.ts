/** Remote profile reconciliation. The control plane owns the Cordis grammar.
 * A read-only inventory and a seed write must agree on every row and conflict. */
import {
  indexCordisPatch,
  renderCordisInserts,
  type CordisInsert,
  type InsertConflictKind,
} from './control-plane-module.ts'

type ChamberHostInsert = { insertId: string; packageName: string }
export type CordisPatchUpdate = { write: false } | { write: true; content: string } | { error: string }

function cordisConflictMessage(conflict: InsertConflictKind, insert: CordisInsert): string {
  if (conflict === 'duplicate-identity') {
    return `cordis.patch.yml contains duplicate chamber loader identity for id '${insert.id}' or package '${insert.name}'`
  }
  if (conflict === 'id-bound') {
    return `cordis.patch.yml loader id '${insert.id}' is already bound to a different package`
  }
  return `cordis.patch.yml package '${insert.name}' is already mounted under a different loader id`
}

/** Preserve comments before and after an empty list, including a trailing
 * comment on the list itself. A user block sequence is only appended to. */
function appendPrefix(existing: string): string | null {
  const significant = existing.split('\n').filter(line => !/^\s*(?:#|$)/u.test(line))
  if (!significant.length || significant[0]!.trimStart().startsWith('-')) return existing.trimEnd()
  if (significant.length !== 1 || !/^\s*\[\](?:\s+#.*)?\s*$/u.test(significant[0]!)) return null
  return existing.replace(/^[ \t]*\[\][ \t]*/mu, '').trimEnd()
}

export function inspectRemotePatch(existing: string) {
  const index = indexCordisPatch(existing)
  const prefix = appendPrefix(existing)
  function inspect(insert: CordisInsert): { patched: boolean } | { error: string } {
    const result = index.classify(insert)
    if (result === 'present') return { patched: true }
    if (result !== 'missing') return { error: cordisConflictMessage(result, insert) }
    if (prefix === null) {
      return { error: 'cordis.patch.yml is not a top-level YAML array — cannot seed chamber host inserts safely' }
    }
    return { patched: false }
  }
  return { inspect, prefix }
}

/** Check all identities before rendering a single append. */
export function computeCordisPatchUpdate(
  existing: string | null,
  inserts: readonly ChamberHostInsert[],
): CordisPatchUpdate {
  if (existing === null) {
    return { error: 'remote profile is not initialized (cordis.patch.yml missing) — run a plugin add first' }
  }
  const { inspect, prefix } = inspectRemotePatch(existing)
  const missing: CordisInsert[] = []
  for (const { insertId: id, packageName: name } of inserts) {
    const insert = { id, name }
    const result = inspect(insert)
    if ('error' in result) return result
    if (!result.patched) missing.push(insert)
  }
  if (!missing.length) return { write: false }
  const rendered = renderCordisInserts(missing)
  return { write: true, content: prefix ? `${prefix}\n${rendered}` : rendered }
}
