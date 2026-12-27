/** Best-effort signal to a spawned child (shared by kill/escalation and teardown). */
export function signalChild(child: SpawnedProcess | null, signal: NodeJS.Signals) {
  if (child === null) return
  try {
    child.kill(signal)
  } catch {
    /* already gone */
  }
}

/** Spawn-result surface the runtime needs — satisfied by the real ChildProcess and the tests' fake. */
export interface SpawnedProcess {
  /** OS pid when the real child exposes one (ChildProcess.pid). Used ONLY for the
   *  crash-orphan ledger (ssh-orphan.ts); absent/null in minimal test fakes. */
  pid?: number | null
  /** stdin is a real Writable in production; the event seam is optional so minimal fakes (no
   *  stdin payload) stay valid. The bounded ssh child attaches error/close BEFORE writing. */
  stdin: {
    write(chunk: string | Buffer): unknown
    end(): unknown
    on?(event: string, listener: (payload?: unknown) => void): unknown
  } | null
  stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null
  stderr: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
}

/** One complete stderr line, classified by the provider. */
export interface StderrClassification {
  /**
   * Redacted display text (trimEnd'ed); empty lines are dropped. PRECEDENCE: a provider must never
   * return { log: '', terminalAuth: true } — terminalAuth is only evaluated on non-empty lines.
   */
  log: string
  /** True = terminal auth/host-key failure: never auto-retried, requiresUserAction. */
  terminalAuth: boolean
  /** True = the failure is a HOST-KEY failure (unknown/changed key) rather than a credential
   *  failure. The runtime probes the host key and projects it as the 'hostkey' action class;
   *  credential failures must never set this bit. Absent = not a host-key failure. */
  hostKey?: boolean
  /**
   * True = the RAW line is an "absent file" signal (remote `cat` ENOENT), classified on the
   * UNREDACTED text — redaction can replace the whole line (a `.ssh*`-named remote home path) and
   * erase the signal the `run` caller's ENOENT classification relies on.
   */
  enoent: boolean
}

/** Remote-service exec channel action (ssh: systemctl start|stop|restart|is-active;
 *  `run` = a whitelisted remote command). */
export type TransportExecAction = 'start' | 'stop' | 'restart' | 'is-active' | 'run'

/** The `run`-channel remote command vocabulary — single source of truth (plugin-sync's contract A
 *  types import it). `buildRemoteExecArgv` ACCEPTS `cat` alone; every other member is a
 *  refused-input shape:
 *  - `dsh`: `dsh plugin` argv is refused by construction since the user plugin write surface
 *    retired, and it is the shape the whitelist negative controls exercise (ssh-provider-exec's
 *    "refuses every dsh argv" + transport-manager's "a whitelist refusal never spawns"). Do not
 *    narrow it away: the refusals would stop being expressible and the controls would be lost.
 *  - 'base64'/'mkdir' are NOT exec commands (write-file builds them into its own shell template),
 *    so they are deliberately absent; `printf` was declared but produced by nobody, so it is gone. */
export type TransportRunCommand = 'dsh' | 'cat'

/** The `run` action payload: a whitelisted remote command (`exec`) or a file write over ssh stdin (`write-file`). */
export interface TransportRunPayload {
  op: 'exec' | 'write-file'
  /** op='exec': remote command name (whitelisted). */
  command?: TransportRunCommand
  /** op='exec': argv after the command name (whitelisted per command). */
  argv?: string[]
  /** op='write-file': target path (whitelisted prefixes). */
  path?: string
  /** op='write-file': file bytes, base64-encoded (no shell quoting needed). */
  contentBase64?: string
  /** op='write-file': expected SHA-256 hex of the decoded content (verified after write). */
  sha256?: string
  /**
   * True = a non-zero exit is EXPECTED (first-seed probe of a not-yet-existing file): still
   * `ok:false` with the same error text (callers' ENOENT classification keeps working), but the
   * ERROR-level "run command failed" log and raw-stderr INFO echo are suppressed so an expected
   * probe does not pollute the log panel. Auth failures are NEVER silenced.
   */
  quiet?: boolean
}

/**
 * Provider-owned environment material leased to exactly one transport child; values may name
 * ephemeral resources (ssh: SSH_ASKPASS), so the runtime keeps them alive until the child exits or
 * reports a spawn error and releases them if spawn throws. `release` must be idempotent because
 * Node may report both error and exit.
 */
export interface TransportSpawnLease {
  env: NodeJS.ProcessEnv
  release(): void
}
