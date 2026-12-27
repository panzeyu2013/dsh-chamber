/**
 * Application-owned SSH known_hosts + the failure-triggered "ssh self-proof" host-key probe
 * (remote-connection hardening §4.3).
 *
 * WHY a second known_hosts: the app must never let ssh auto-accept an unknown host key, and it
 * must never mutate the user's ~/.ssh/known_hosts. The app therefore owns
 * <userData>/ssh/known_hosts (0600, atomic replace, module-level mutex). On first use the user
 * file is COPIED in, so hosts the user already trusts stay known; from then on the app file is
 * the only trust store the ssh children read
 * (-o StrictHostKeyChecking=yes -o UserKnownHostsFile="<app>" -o GlobalKnownHostsFile=/dev/null;
 * paths are quoted for ssh — see sshOptionValue).
 *
 * WHY the self-proof probe: with StrictHostKeyChecking=yes a new/changed host fails BEFORE the app
 * can show what it actually presented. ssh can prove a host key without authenticating:
 *   ssh -o UserKnownHostsFile="<fresh tmp 0600>" -o GlobalKnownHostsFile=/dev/null
 *       -o StrictHostKeyChecking=no -o BatchMode=yes -o ConnectTimeout=8
 *       -o PreferredAuthentications=none <target> true
 * KEX runs first, ssh writes the presented key to the throwaway file, then auth fails (by design:
 * PreferredAuthentications=none is not a credential path) and the file is read and deleted.
 * Going through the real ssh binary means ProxyJump / ProxyCommand / HostName / HostKeyAlias in the
 * user's config are honored without the app parsing ssh_config.
 *
 * TRUST DISCIPLINE: the trust IPC only accepts the (type, blob) pair of the MOST RECENT probe for
 * that target within HOST_KEY_PROBE_TTL_MS. Nothing in the renderer can invent key material; a
 * stale tab cannot trust a key the server stopped presenting.
 *
 * Non-secret by construction: a host key is public key material. Fingerprints and the base64 blob
 * may cross IPC; no credential ever does.
 */
import { runSelfProof, type HostKeySpawnFn } from './host-key-self-proof.ts'
import { spawn, spawnSync } from 'node:child_process'
import type { SpawnOptions } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  atomicWritePrivateFileNoFollow,
  ensurePrivateDirectoryNoFollow,
  readPrivateFileNoFollow,
} from './control-plane-module.ts'
import type { HostKeyProjection, SpawnedProcess } from './transport-provider.ts'
import {
  type HostKeyTarget,
  type KnownHostEntry,
  type PresentedHostKey,
  hostKeyAliasFor,
  sshTargetArgFor,
  parseKnownHosts,
  fingerprintSha256,
  entryMatchesTarget,
  classifyPresentedHostKey,
  isPresentedHostKey,
  hasRevokedKey,
  applyTrustedHostKey,
} from './known-hosts.ts'
import {
  type HostKeyProbeOutcome,
  beginHostKeyProbe,
  lastHostKeyProbe,
  observedHostKey,
  recordHostKeyProbe,
  toHostKeyProjection,
} from './host-key-probes.ts'

export {
  type HostKeyState,
  type HostKeyProbeOutcome,
  HOST_KEY_PROBE_TTL_MS,
  lastHostKeyProbe,
  recordHostKeyProbe,
  toHostKeyProjection,
} from './host-key-probes.ts'

/** Upper bound of a known_hosts file the app will read/import (a real file is a few KiB). */
export const KNOWN_HOSTS_MAX_BYTES = 4 * 1024 * 1024

/** Whole self-proof budget: ConnectTimeout (8s) + KEX + one auth round trip, with margin. */
export const HOST_KEY_PROBE_TIMEOUT_MS = 20_000

/** The ssh ConnectTimeout the self-proof probe passes (same value as the tunnel's). */
export const HOST_KEY_CONNECT_TIMEOUT_SECONDS = 8

export {
  type HostKeyTarget,
  type KnownHostEntry,
  type PresentedHostKey,
  hostPatternFor,
  hostKeyAliasFor,
  sshTargetArgFor,
  parseKnownHostsLine,
  parseKnownHosts,
  formatKnownHostsLine,
  fingerprintSha256,
  entryMatchesTarget,
  classifyPresentedHostKey,
  isPresentedHostKey,
  hasRevokedKey,
  applyTrustedHostKey,
} from './known-hosts.ts'
/** The two ssh arguments that point every child at the app-owned trust store. */
export interface KnownHostsArgs {
  knownHostsFile: string
  globalKnownHostsFile: string
}

export type { HostKeySpawnFn } from './host-key-self-proof.ts'

/** The store/guard consumed by the transport manager and the host-key IPC handlers. */
export interface HostKeyGuard {
  readonly knownHostsFile: string
  /** The -o values for every ssh child that must enforce the app trust store. */
  knownHostsArgs(): KnownHostsArgs
  /** Synchronous pre-spawn gate: does the app file hold ANY key for this target? */
  isKnown(target: HostKeyTarget): boolean
  /** Failure-triggered self-proof; records the outcome for the trust IPC. */
  probe(target: HostKeyTarget, signal?: AbortSignal, markStarted?: () => void): Promise<HostKeyProbeOutcome>
  /** The last recorded probe projection for display (null = never probed). */
  projection(target: HostKeyTarget): HostKeyProjection | null
  /** Write the last-probed key into the app file (changed state replaces the target's rows). */
  trust(
    target: HostKeyTarget,
    candidate: PresentedHostKey,
  ): Promise<{ ok: true; replaced: boolean; projection: HostKeyProjection } | { ok: false; error: string }>
}

/** <userData>/ssh/known_hosts — the app-owned store (never the user's ~/.ssh file). */
export function knownHostsPathFor(userDataDir: string): string {
  return join(userDataDir, 'ssh', 'known_hosts')
}

/** The import source: the user's own OpenSSH file (read-only; never written by the app). */
export function defaultUserKnownHostsPath(home: string = homedir()): string {
  return join(home, '.ssh', 'known_hosts')
}

/** GlobalKnownHostsFile per platform: /dev/null, or NUL on Win32-OpenSSH. */
export function globalKnownHostsFileFor(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null'
}

/**
 * Module-level mutex: every read-modify-write of the app file serializes through ONE promise chain
 * (a rejected task must not poison the chain). Concurrent trust calls can therefore never lose a
 * row to a lost update.
 */
let knownHostsMutex: Promise<unknown> = Promise.resolve()
export function withKnownHostsMutex<T>(task: () => T | Promise<T>): Promise<T> {
  const run = knownHostsMutex.then(task, task)
  knownHostsMutex = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

export interface KnownHostsStoreOptions {
  knownHostsFile: string
  /** First-use import source; null/absent = no import (tests). */
  userKnownHostsFile?: string | null
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

function logLine(options: KnownHostsStoreOptions, level: 'info' | 'warn' | 'error', message: string): void {
  options.log?.(level, message)
}

/** Read the app file (0600 tightened on read, bounded, no symlink following). Missing = ''. */
function readKnownHostsText(options: KnownHostsStoreOptions): string {
  try {
    return readPrivateFileNoFollow(options.knownHostsFile, {
      maxBytes: KNOWN_HOSTS_MAX_BYTES,
      tightenMode: 0o600,
    }).value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

/**
 * Ensure the app file exists: create <userData>/ssh (0700) and, on FIRST use, copy the user's
 * ~/.ssh/known_hosts in (read-only source) so already-trusted hosts stay known. Synchronous on
 * purpose: it runs on the pre-spawn path and can never interleave with another synchronous writer.
 */
export function ensureKnownHostsFile(options: KnownHostsStoreOptions): void {
  if (existsSync(options.knownHostsFile)) return
  ensurePrivateDirectoryNoFollow(dirname(options.knownHostsFile), 0o700)
  let imported = ''
  const source = options.userKnownHostsFile ?? null
  if (source !== null) {
    try {
      const stat = statSync(source)
      if (stat.isFile() && stat.size <= KNOWN_HOSTS_MAX_BYTES) imported = readFileSync(source, 'utf8')
    } catch {
      // A missing/unreadable user file is not an error: the app starts empty and every host goes
      // through the explicit trust flow.
    }
  }
  atomicWritePrivateFileNoFollow(options.knownHostsFile, imported, { mode: 0o600 })
  logLine(
    options,
    'info',
    'initialized ' + options.knownHostsFile + (imported === '' ? ' (empty)' : ' (imported from the user known_hosts)'),
  )
}

/** Synchronous pre-spawn gate: any stored key for the target = known. Read failures fail CLOSED. */
export function isHostKeyKnown(options: KnownHostsStoreOptions, target: HostKeyTarget): boolean {
  try {
    ensureKnownHostsFile(options)
    const text = readKnownHostsText(options)
    // Only the token ssh ACTUALLY looks up proves the spawn gate; a legacy
    // [host]:port row is not seen by a HostKeyAlias child.
    return parseKnownHosts(text)
      .filter(entry => !entry.markers.includes('@cert-authority') && !entry.markers.includes('@revoked'))
      .some(entry => entryMatchesTarget(entry, target, 'current'))
  } catch (error) {
    logLine(options, 'warn', 'cannot read ' + options.knownHostsFile + ': ' + String(error))
    return false
  }
}

function defaultSpawn(command: string, args: readonly string[], options: SpawnOptions): SpawnedProcess {
  return spawn(command, args, options)
}

let knownHostsCommandSupported: boolean | undefined

/** `KnownHostsCommand=none` was added in OpenSSH 8.5; older ssh treats the option
 *  as a fatal config error. Probe once and only pin it when the local client
 *  understands it, so an old Linux/Win32 ssh keeps working. */
export function sshSupportsKnownHostsCommand(): boolean {
  if (knownHostsCommandSupported !== undefined) return knownHostsCommandSupported
  try {
    const result = spawnSync('ssh', ['-V'], { encoding: 'utf8', timeout: 2_000 })
    const text = String(result.stderr ?? '') + String(result.stdout ?? '')
    const match = /OpenSSH_(\d+)\.(\d+)/.exec(text)
    knownHostsCommandSupported =
      match !== null && (Number(match[1]) > 8 || (Number(match[1]) === 8 && Number(match[2]) >= 5))
  } catch {
    knownHostsCommandSupported = false
  }
  return knownHostsCommandSupported
}

/** Trust pins shared by the self-proof, tunnel and exec argv. */
export function sshTrustPins(): string[] {
  const pins = ['-o', 'UpdateHostKeys=no', '-o', 'VerifyHostKeyDNS=no']
  if (sshSupportsKnownHostsCommand()) pins.push('-o', 'KnownHostsCommand=none')
  return pins
}

/**
 * Quote one ssh-config option VALUE for `-o`: ssh splits the argument on whitespace and honours
 * double quotes only inside it, so an unquoted path with a space is silently truncated. On macOS
 * userData is `~/Library/Application Support/<app>/…`, so the app-owned known_hosts path always
 * contains one — without quoting no strict child could read the store (0.4.4-beta.3 P0: trust
 * never took effect and the panel kept re-offering the same key).
 */
export function sshOptionValue(value: string): string {
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

/** The exact self-proof argv (exported for the argv pin test). */
export function buildSelfProofArgs(
  target: HostKeyTarget,
  knownHostsFile: string,
  globalKnownHostsFile: string = globalKnownHostsFileFor(),
): string[] {
  return [
    '-o',
    'UserKnownHostsFile=' + sshOptionValue(knownHostsFile),
    '-o',
    'GlobalKnownHostsFile=' + sshOptionValue(globalKnownHostsFile),
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=' + String(HOST_KEY_CONNECT_TIMEOUT_SECONDS),
    '-o',
    'PreferredAuthentications=none',
    // A user ControlMaster would serve KEX from an existing connection and the
    // throwaway known_hosts would stay empty.
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    ...sshTrustPins(),
    '-o',
    'HostKeyAlias=' + hostKeyAliasFor(target),
    ...(target.sshPort === null ? [] : ['-p', String(target.sshPort)]),
    sshTargetArgFor(target),
    'true',
  ]
}

export interface ProbeHostKeyOptions extends KnownHostsStoreOptions {
  markStarted?: (() => void) | undefined
  signal?: AbortSignal | undefined
  target: HostKeyTarget
  spawnFn?: HostKeySpawnFn
  timeoutMs?: number
  now?: () => number
}

/**
 * The failure-triggered ssh self-proof: run ssh against the target with a THROWAWAY known_hosts,
 * read the key ssh recorded there, compare it with the app store and classify unknown/known/
 * changed/unavailable. Never throws; the throwaway file is always deleted.
 */
export async function probeHostKey(options: ProbeHostKeyOptions): Promise<HostKeyProbeOutcome> {
  const now = options.now ?? Date.now
  const probedAt = now()
  const unavailable = (reason: string): HostKeyProbeOutcome => ({
    state: 'unavailable',
    type: null,
    blob: null,
    fingerprints: [],
    previousFingerprints: [],
    changed: false,
    probedAt,
    reason,
  })
  try {
    ensureKnownHostsFile(options)
  } catch (error) {
    return unavailable('cannot initialize ' + options.knownHostsFile + ': ' + String(error))
  }
  let dir: string | null = null
  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-chamber-hostkey-'))
    chmodSync(dir, 0o700)
    const probeFile = join(dir, 'known_hosts')
    const fd = openSync(probeFile, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
    closeSync(fd)
    const proof = await runSelfProof(
      buildSelfProofArgs(options.target, probeFile),
      options.spawnFn ?? defaultSpawn,
      options.timeoutMs ?? HOST_KEY_PROBE_TIMEOUT_MS,
      options.signal,
      options.markStarted,
    )
    if (options.signal?.aborted) return unavailable('ssh self-proof cancelled')
    let probeText = ''
    try {
      probeText = readFileSync(probeFile, 'utf8')
    } catch {
      probeText = ''
    }
    const entries = parseKnownHosts(probeText)
    if (entries.length === 0) {
      const detail = proof.stderr.trim().split('\n')[0]?.slice(0, 200) ?? ''
      return unavailable(
        proof.timedOut
          ? 'ssh self-proof timed out'
          : 'ssh self-proof wrote no host key' + (detail === '' ? '' : ': ' + detail),
      )
    }
    const matching = entries.filter(entry => entryMatchesTarget(entry, options.target))
    if (matching.length === 0) {
      // A ProxyJump hop or a failed target can leave only OTHER hosts in the
      // throwaway file; never present an unrelated key as this target's key.
      return unavailable('ssh self-proof wrote no host key for the target')
    }
    const presentedEntry = matching[matching.length - 1] as KnownHostEntry
    const presented: PresentedHostKey = { type: presentedEntry.type, blob: presentedEntry.blob }
    const fingerprint = fingerprintSha256(presented.blob)
    let classified: { state: 'unknown' | 'known' | 'changed'; previousFingerprints: string[] }
    try {
      classified = classifyPresentedHostKey(readKnownHostsText(options), options.target, presented)
    } catch (error) {
      logLine(options, 'warn', 'cannot compare against ' + options.knownHostsFile + ': ' + String(error))
      classified = { state: 'unknown', previousFingerprints: [] }
    }
    return {
      state: classified.state,
      type: presented.type,
      blob: presented.blob,
      fingerprints: fingerprint === null ? [] : [fingerprint],
      previousFingerprints: classified.previousFingerprints,
      changed: classified.state === 'changed',
      probedAt,
    }
  } catch (error) {
    return unavailable('host-key probe failed: ' + String(error))
  } finally {
    if (dir !== null) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    }
  }
}

/** Validate revocation and commit while the caller owns the known_hosts mutex. */
function commitHostKey(
  options: KnownHostsStoreOptions,
  target: HostKeyTarget,
  candidate: PresentedHostKey,
  replace: boolean,
) {
  ensureKnownHostsFile(options)
  const text = readKnownHostsText(options)
  if (hasRevokedKey(text, target, candidate))
    throw new Error('the offered host key is @revoked; refusing to override revocation')
  const next = applyTrustedHostKey(text, target, candidate, { replace })
  atomicWritePrivateFileNoFollow(options.knownHostsFile, next.text, { mode: 0o600 })
  return { replaced: next.replaced }
}

export interface CreateHostKeyGuardOptions extends KnownHostsStoreOptions {
  spawnFn?: HostKeySpawnFn
  timeoutMs?: number
  now?: () => number
}

/** Build the store/guard used by the transport manager and the host-key IPC handlers. Two guards
 *  over the same file are safe: the file is the state and the probe registry is module-level. */
export function createHostKeyGuard(options: CreateHostKeyGuardOptions): HostKeyGuard {
  const storeOptions: KnownHostsStoreOptions = {
    knownHostsFile: options.knownHostsFile,
    ...(options.userKnownHostsFile === undefined ? {} : { userKnownHostsFile: options.userKnownHostsFile }),
    ...(options.log === undefined ? {} : { log: options.log }),
  }
  return {
    knownHostsFile: options.knownHostsFile,
    knownHostsArgs(): KnownHostsArgs {
      return {
        knownHostsFile: options.knownHostsFile,
        globalKnownHostsFile: globalKnownHostsFileFor(),
      }
    },
    isKnown(target) {
      return isHostKeyKnown(storeOptions, target)
    },
    async probe(target, signal, markStarted) {
      const slot = signal?.aborted ? null : beginHostKeyProbe(options.knownHostsFile, target)
      const outcome = await probeHostKey({
        ...storeOptions,
        target,
        signal,
        markStarted,
        ...(options.spawnFn === undefined ? {} : { spawnFn: options.spawnFn }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.now === undefined ? {} : { now: options.now }),
      })
      if (slot && !signal?.aborted) slot.outcome = outcome
      return outcome
    },
    projection(target) {
      const outcome = observedHostKey(options.knownHostsFile, target)
      return outcome === null ? null : toHostKeyProjection(outcome)
    },
    async trust(target, candidate) {
      if (!isPresentedHostKey(candidate)) return { ok: false, error: 'invalid host key payload' }
      const now = options.now ?? Date.now
      const record = lastHostKeyProbe(options.knownHostsFile, target, now())
      if (record === null) {
        return { ok: false, error: 'no recent host-key probe — probe again before trusting' }
      }
      if (record.state === 'unavailable' || record.type === null || record.blob === null) {
        return { ok: false, error: 'the last host-key probe did not observe a key' }
      }
      if (record.type !== candidate.type || record.blob !== candidate.blob) {
        return { ok: false, error: 'the offered host key does not match the most recent probe' }
      }
      const verified = { type: record.type, blob: record.blob }
      const replace = record.state === 'changed'
      try {
        return await withKnownHostsMutex(() => {
          if (lastHostKeyProbe(options.knownHostsFile, target, now()) !== record)
            return { ok: false as const, error: 'host-key probe changed or expired before trust' }
          const written = commitHostKey(storeOptions, target, verified, replace)
          recordHostKeyProbe(options.knownHostsFile, target, {
            ...record,
            state: 'known',
            changed: false,
            previousFingerprints: [],
          })
          return {
            ok: true as const,
            replaced: written.replaced,
            projection: {
              state: 'known' as const,
              fingerprints: record.fingerprints.length > 0 ? [...record.fingerprints] : [],
            },
          }
        })
      } catch (error) {
        return { ok: false, error: 'cannot write ' + options.knownHostsFile + ': ' + String(error) }
      }
    },
  }
}
