import { isAbsolute, relative, sep } from 'node:path'

/** Lexical check. Callers that require realpath containment must resolve both inputs first. */
export function isContained(root: string, candidate: string, allowRoot = true): boolean {
  const path = relative(root, candidate)
  if (!path) return allowRoot
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}
