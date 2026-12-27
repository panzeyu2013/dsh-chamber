import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
/** The ssh destination a host key belongs to (user is part of argv, never of the pattern). */
export interface HostKeyTarget {
  host: string
  /** SSH daemon port; null/22 = the bare host pattern. */
  sshPort: number | null
  user?: string | null
}

/** One parsed known_hosts line (markers, host patterns, key type, base64 blob). */
export interface KnownHostEntry {
  markers: string[]
  patterns: string[]
  type: string
  blob: string
  /** The verbatim line (no trailing CR/newline). */
  raw: string
}

/** A host key as presented by the server (public material only). */
export interface PresentedHostKey {
  type: string
  blob: string
}

/** The known_hosts host token this app records. Every ssh child is pinned with
 *  `-o HostKeyAlias=<this token>`, so OpenSSH hashes/looks up the ALIAS verbatim
 *  (literal, never rewritten to [host]:port); the trust file must use the same
 *  token or the strict child reports "No ... host key is known" (B1). */
export function hostPatternFor(target: HostKeyTarget): string {
  return hostKeyAliasFor(target)
}

/** The value passed to `-o HostKeyAlias=`. It is the known_hosts token itself:
 *  the bare host on 22/null, `host:port` otherwise, so two servers on one host
 *  keep separate trust entries (OpenSSH hashes the alias verbatim). */
export function hostKeyAliasFor(target: HostKeyTarget): string {
  const bare = bareHost(target.host)
  return target.sshPort === null || target.sshPort === 22 ? bare : bare + ':' + String(target.sshPort)
}

function bareHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/** Candidate names a stored pattern is matched against: the alias token first
 *  (what current ssh children look up), plus the legacy [host]:port forms so an
 *  app file written before HostKeyAlias still recognizes its target. */
function hostCandidatesFor(target: HostKeyTarget): string[] {
  const bare = bareHost(target.host)
  if (target.sshPort === null || target.sshPort === 22) return [bare, '[' + bare + ']:22']
  // Alias form first; the legacy bracketed form keeps pre-HostKeyAlias files
  // recognizable without letting a default-port entry authorize another port.
  return [hostKeyAliasFor(target), '[' + bare + ']:' + String(target.sshPort)]
}

/** The ssh argv target (user@host); the port travels in its own -p flag. */
export function sshTargetArgFor(target: HostKeyTarget): string {
  return target.user !== undefined && target.user !== null && target.user !== ''
    ? target.user + '@' + target.host
    : target.host
}

const KNOWN_HOST_TYPE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9@._+-]*$/
const KNOWN_HOST_BLOB_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/** Parse ONE known_hosts line; null for comments/blanks/malformed lines (tolerated, never fatal). */
export function parseKnownHostsLine(line: string): KnownHostEntry | null {
  const raw = line.replace(/\r$/, '')
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return null
  const fields = trimmed.split(/\s+/)
  const markers: string[] = []
  let index = 0
  while (index < fields.length && (fields[index] as string).startsWith('@')) {
    markers.push(fields[index] as string)
    index += 1
  }
  if (index + 2 >= fields.length) return null
  const patterns = (fields[index] as string).split(',').filter(pattern => pattern !== '')
  const type = fields[index + 1] as string
  const blob = fields[index + 2] as string
  if (patterns.length === 0) return null
  if (!KNOWN_HOST_TYPE_PATTERN.test(type) || !KNOWN_HOST_BLOB_PATTERN.test(blob)) return null
  return { markers, patterns, type, blob, raw }
}

/** Parse a whole known_hosts text; unparsable lines are skipped (a copy of a user file may hold
 *  shapes OpenSSH tolerates but this parser does not need to understand). */
export function parseKnownHosts(text: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = []
  for (const line of text.split('\n')) {
    const entry = parseKnownHostsLine(line)
    if (entry !== null) entries.push(entry)
  }
  return entries
}

/** Render one known_hosts line (markers first, comma-joined patterns). */
export function formatKnownHostsLine(
  entry: Pick<KnownHostEntry, 'patterns' | 'type' | 'blob'> & { markers?: string[] },
): string {
  const markers = entry.markers ?? []
  return markers.concat([entry.patterns.join(','), entry.type, entry.blob]).join(' ')
}

/** SHA256:… of a base64 key blob, in the ssh-keygen -E sha256 shape (no padding). Null for an
 *  invalid blob. */
export function fingerprintSha256(blobBase64: string): string | null {
  if (!KNOWN_HOST_BLOB_PATTERN.test(blobBase64)) return null
  const raw = Buffer.from(blobBase64, 'base64')
  if (raw.length === 0) return null
  return 'SHA256:' + createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')
}

function wildcardMatch(pattern: string, candidates: readonly string[]): boolean {
  let source = ''
  for (const ch of pattern) {
    if (ch === '*') source += '.*'
    else if (ch === '?') source += '.'
    else if ('.+^$()|[]{}'.includes(ch)) source += '\\' + ch
    else source += ch
  }
  const matcher = new RegExp('^' + source + '$')
  return candidates.some(candidate => matcher.test(candidate))
}

/** OpenSSH hashed pattern: |1|<base64 salt>|<base64 HMAC-SHA1(salt, hostname)>. */
function hashedPatternMatches(pattern: string, candidates: readonly string[]): boolean {
  const parts = pattern.split('|')
  if (parts.length !== 4 || parts[0] !== '' || parts[1] !== '1') return false
  const salt = Buffer.from(parts[2] as string, 'base64')
  const expected = Buffer.from(parts[3] as string, 'base64')
  if (salt.length === 0 || expected.length !== 20) return false
  for (const candidate of candidates) {
    const digest = createHmac('sha1', salt).update(candidate).digest()
    if (digest.length === expected.length && timingSafeEqual(digest, expected)) return true
  }
  return false
}

/** Does this stored line cover the target? Honored forms: wildcard/negation patterns, hashed
 *  entries and the plain host / [host]:port shape. */
export function entryMatchesTarget(
  entry: KnownHostEntry,
  target: HostKeyTarget,
  match: 'any' | 'current' = 'any',
): boolean {
  const candidates = match === 'current' ? [hostKeyAliasFor(target)] : hostCandidatesFor(target)
  let matched = false
  for (const pattern of entry.patterns) {
    const negative = pattern.startsWith('!')
    const name = negative ? pattern.slice(1) : pattern
    if (name === '') continue
    const hit = name.startsWith('|1|') ? hashedPatternMatches(name, candidates) : wildcardMatch(name, candidates)
    if (!hit) continue
    if (negative) return false
    matched = true
  }
  return matched
}

/** Three-state comparison of a presented key against the app store text. */
export function classifyPresentedHostKey(
  knownHostsText: string,
  target: HostKeyTarget,
  presented: PresentedHostKey,
): { state: 'unknown' | 'known' | 'changed'; previousFingerprints: string[] } {
  // @revoked is a denial marker, not a trust: never report a revoked key as
  // known (the spawn gate also refuses it; trust() rejects overriding it).
  if (hasRevokedKey(knownHostsText, target, presented)) return { state: 'unknown', previousFingerprints: [] }
  // @cert-authority certifies a CA key, not a host key: never let it prove trust.
  // @revoked rows for OTHER keys are denials too, but not evidence about this key.
  const matching = parseKnownHosts(knownHostsText)
    .filter(entry => !entry.markers.includes('@cert-authority') && !entry.markers.includes('@revoked'))
    .filter(entry => entryMatchesTarget(entry, target))
  if (matching.length === 0) return { state: 'unknown', previousFingerprints: [] }
  const previous = [
    ...new Set(matching.map(entry => fingerprintSha256(entry.blob)).filter((value): value is string => value !== null)),
  ]
  if (matching.some(entry => entry.type === presented.type && entry.blob === presented.blob)) {
    return { state: 'known', previousFingerprints: previous }
  }
  return { state: 'changed', previousFingerprints: previous }
}

/** Validate caller-supplied key material before it can reach the file. */
export function isPresentedHostKey(value: unknown): value is PresentedHostKey {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.type === 'string' &&
    KNOWN_HOST_TYPE_PATTERN.test(record.type) &&
    typeof record.blob === 'string' &&
    KNOWN_HOST_BLOB_PATTERN.test(record.blob)
  )
}

function legacyPatternFor(target: HostKeyTarget): string | null {
  if (target.sshPort === null || target.sshPort === 22) return null
  return '[' + bareHost(target.host) + ']:' + String(target.sshPort)
}

function isExactTargetPattern(pattern: string, target: HostKeyTarget): boolean {
  return pattern === hostPatternFor(target) || pattern === legacyPatternFor(target)
}

function patternMatchesTarget(pattern: string, target: HostKeyTarget): boolean {
  if (pattern.startsWith('!')) return false
  const name = pattern
  const candidates = hostCandidatesFor(target)
  return name.startsWith('|1|') ? hashedPatternMatches(name, candidates) : wildcardMatch(name, candidates)
}

/**
 * Trust one key: drop the target's identical rows first (replace = drop every row for the target,
 * the changed-key case), then append the canonical line. Comments and unrelated lines survive
 * verbatim; a trailing newline is guaranteed.
 */
/** True when this exact key is revoked for the target (OpenSSH @revoked is per key,
 *  not per host). Both the alias token and the legacy [host]:port form count. */
export function hasRevokedKey(knownHostsText: string, target: HostKeyTarget, key: PresentedHostKey): boolean {
  return parseKnownHosts(knownHostsText).some(
    entry =>
      entry.markers.includes('@revoked') &&
      entryMatchesTarget(entry, target, 'any') &&
      entry.type === key.type &&
      entry.blob === key.blob,
  )
}

export function applyTrustedHostKey(
  knownHostsText: string,
  target: HostKeyTarget,
  key: PresentedHostKey,
  options: { replace?: boolean } = {},
): { text: string; replaced: boolean } {
  const replace = options.replace === true
  const kept: string[] = []
  let replaced = false
  for (const rawLine of knownHostsText.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    const entry = parseKnownHostsLine(line)
    if (entry === null) {
      kept.push(line)
      continue
    }
    const sameTarget = entryMatchesTarget(entry, target)
    const sameKey = entry.type === key.type && entry.blob === key.blob
    // A revocation is a standing denial; a trust write must never erase it.
    if (sameTarget && (entry.markers.includes('@revoked') || entry.markers.includes('@cert-authority'))) {
      kept.push(line)
      continue
    }
    if (sameTarget && (replace || sameKey)) {
      const exact = entry.patterns.length === 1 && isExactTargetPattern(entry.patterns[0]!, target)
      if (exact) {
        replaced = true
        continue
      }
      if (replace) {
        // Do not erase a wildcard/multi-pattern row that covers OTHER hosts.
        // Remove the target's exact patterns; if a wildcard/hashed pattern still
        // matches it, prepend a negation so the old key stays valid only for the
        // other hosts (merge review B-M2).
        const remaining = entry.patterns.filter(pattern => !isExactTargetPattern(pattern, target))
        if (remaining.some(pattern => patternMatchesTarget(pattern, target))) {
          remaining.unshift('!' + hostPatternFor(target))
        }
        if (remaining.length > 0) {
          kept.push(
            formatKnownHostsLine({ markers: entry.markers, patterns: remaining, type: entry.type, blob: entry.blob }),
          )
        }
        replaced = true
        continue
      }
    }
    kept.push(line)
  }
  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop()
  kept.push(formatKnownHostsLine({ patterns: [hostPatternFor(target)], type: key.type, blob: key.blob }))
  return { text: kept.join('\n') + '\n', replaced }
}
