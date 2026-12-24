/**
 * Untrusted-input validation helpers and the node filesystem adapter.
 */
import { GitWorktreeError } from './core-errors.ts'
import { GIT_DIR_POINTER_MAX_BYTES } from './core-constants.ts'
import type {
  BranchesInput,
  CreateInput,
  PreviewCreateInput,
  RemoveInput,
  WorkspaceFact,
  WorktreeFileSystem,
} from './core-types.ts'
import { createHash } from 'node:crypto'
import { access, lstat, mkdir, open, opendir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

export const nodeFileSystem: WorktreeFileSystem = {
  realpath,
  lstat,
  async *readDirectory(path) {
    yield* await opendir(path)
  },
  mkdir: async path => {
    await mkdir(path, { recursive: true })
  },
  exists: async path => {
    try {
      await access(path)
      return true
    } catch {
      return false
    }
  },
  // Bounded read: a hostile or corrupt `.git` pointer must never be read whole into
  // memory; only the prefix is used.
  readFile: async path => {
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(GIT_DIR_POINTER_MAX_BYTES)
      const { bytesRead } = await handle.read(buffer, 0, GIT_DIR_POINTER_MAX_BYTES, 0)
      return buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  },
  // CREATE-ONLY: `wx` fails with EEXIST instead of truncating, so an existing pool ignore
  // file (or any pre-existing path) is never rewritten.
  writeFile: async (path, content) => {
    await writeFile(path, content, { encoding: 'utf8', flag: 'wx' })
  },
}

/** Structural host view of the workspace registry consumed by the seed gateway. */
export interface WorkspaceRegistryHostView {
  list(): ReadonlyArray<{
    readonly id: unknown
    readonly defaultEnvironmentId: string
    readonly sessionIds: readonly unknown[]
  }>
  readonly environments: {
    mainDirectory(id: string): string
  }
}

/**
 * Map the target workspace/environment registry into the immutable core facts.
 * @param registry - host workspace registry view with environment directory reads.
 * @returns the workspace facts consumed by the worktree core.
 */
export function workspaceFactsFromRegistry(registry: WorkspaceRegistryHostView): readonly WorkspaceFact[] {
  return registry.list().map(workspace => ({
    workspaceId: String(workspace.id),
    path: registry.environments.mainDirectory(workspace.defaultEnvironmentId),
    sessionIds: workspace.sessionIds.map(String),
  }))
}

export function fail(code: string, message: string): never {
  throw new GitWorktreeError(code, message)
}

export function safeErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/[\r\n\t]+/g, ' ').slice(0, 512)
}

export function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('invalid-input', `${label} must be an object`)
  }
}

export function assertExactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const allowed = new Set(keys)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail('invalid-input', `${label} contains unsupported field '${key}'`)
  }
  for (const key of keys) {
    if (!(key in value)) fail('invalid-input', `${label}.${key} is required`)
  }
}

export function requiredString(value: unknown, label: string, max = 1024): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('invalid-input', `${label} must be a non-empty bounded string without control characters`)
  }
  return value
}

export function operationId(value: unknown): string {
  const id = requiredString(value, 'operationId', 128)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(id)) {
    fail('invalid-input', 'operationId contains unsupported characters')
  }
  return id
}

export function previewToken(value: unknown): string {
  const token = requiredString(value, 'previewToken', 128)
  if (!/^[A-Za-z0-9-]+$/u.test(token)) fail('invalid-input', 'previewToken is malformed')
  return token
}

export function safeBasename(value: unknown): string {
  const name = requiredString(value, 'basename', 255)
  if (name !== name.trim() || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    fail('unsafe-path', 'basename must be one trimmed path segment')
  }
  if (Buffer.byteLength(name, 'utf8') > 255) fail('unsafe-path', 'basename is too long')
  return name
}

export function safeBranchName(value: unknown, label = 'branch.name'): string {
  const name = requiredString(value, label, 1024)
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.includes('\\')) {
    fail('invalid-branch', `${label} is not a safe local branch name`)
  }
  return name
}

export function absoluteExpectedPath(value: unknown, label: string): string {
  const path = requiredString(value, label, 4096)
  if (!isAbsolute(path) || resolve(path) !== path) {
    fail('unsafe-path', `${label} must be a normalized absolute path`)
  }
  return path
}

export function objectFingerprint(value: unknown): string {
  return JSON.stringify(value)
}

export function opaqueId(kind: 'repo' | 'worktree', ...parts: readonly string[]): string {
  const digest = createHash('sha256')
  digest.update(kind)
  for (const part of parts) {
    digest.update('\0')
    digest.update(part)
  }
  return `${kind}_${digest.digest('hex')}`
}

export function expectedOpaqueId(value: unknown, kind: 'repo' | 'worktree'): string {
  const id = requiredString(value, `input.expected.${kind}Id`, 80)
  if (!new RegExp(`^${kind}_[0-9a-f]{64}$`, 'u').test(id)) {
    fail('invalid-input', `input.expected.${kind}Id is malformed`)
  }
  return id
}

export function parsePreviewInput(value: PreviewCreateInput): PreviewCreateInput {
  assertRecord(value, 'input')
  // startRef is OPTIONAL: the allowed set + required subset are checked inline.
  {
    const allowed = new Set(['sourceWorkspaceId', 'basename', 'branch', 'startRef'])
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) fail('invalid-input', `input contains unsupported field '${key}'`)
    }
    for (const key of ['sourceWorkspaceId', 'basename', 'branch']) {
      if (!(key in value)) fail('invalid-input', `input.${key} is required`)
    }
  }
  const sourceWorkspaceId = requiredString(value.sourceWorkspaceId, 'sourceWorkspaceId', 256)
  const basename = safeBasename(value.basename)
  assertRecord(value.branch, 'input.branch')
  assertExactKeys(value.branch, ['kind', 'name'], 'input.branch')
  if (value.branch.kind !== 'existing' && value.branch.kind !== 'new') {
    fail('invalid-input', "input.branch.kind must be 'existing' or 'new'")
  }
  const name = safeBranchName(value.branch.name)
  return {
    sourceWorkspaceId,
    basename,
    branch: { kind: value.branch.kind, name },
    // Same validation as the branch name: a control character or leading dash must never reach argv.
    ...(value.startRef === undefined ? {} : { startRef: safeBranchName(value.startRef, 'input.startRef') }),
  }
}

/** The on-demand branch query carries one capability anchor and nothing else. */
export function parseBranchesInput(value: BranchesInput): BranchesInput {
  assertRecord(value, 'input')
  assertExactKeys(value, ['sourceWorkspaceId'], 'input')
  return { sourceWorkspaceId: requiredString(value.sourceWorkspaceId, 'sourceWorkspaceId', 256) }
}

export function parseCreateInput(value: CreateInput): CreateInput {
  assertRecord(value, 'input')
  assertExactKeys(value, ['previewToken', 'operationId'], 'input')
  return { previewToken: previewToken(value.previewToken), operationId: operationId(value.operationId) }
}

export function parseRemoveInput(value: RemoveInput): RemoveInput {
  assertRecord(value, 'input')
  // deleteBranch / discardChanges are OPTIONAL: allowed set + required subset checked inline.
  {
    const allowed = new Set(['operationId', 'workspaceId', 'path', 'expected', 'deleteBranch', 'discardChanges'])
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) fail('invalid-input', `input contains unsupported field '${key}'`)
    }
    for (const key of ['operationId', 'expected']) {
      if (!(key in value)) fail('invalid-input', `input.${key} is required`)
    }
  }
  assertRecord(value.expected, 'input.expected')
  assertExactKeys(value.expected, ['repoId', 'worktreeId', 'branch', 'head'], 'input.expected')
  const head = requiredString(value.expected.head, 'input.expected.head', 128)
  if (!/^[0-9a-fA-F]{40,64}$/u.test(head)) fail('invalid-input', 'input.expected.head is not an object id')
  return {
    operationId: operationId(value.operationId),
    workspaceId: value.workspaceId === undefined ? undefined : requiredString(value.workspaceId, 'workspaceId', 256),
    expected: {
      repoId: expectedOpaqueId(value.expected.repoId, 'repo'),
      worktreeId: expectedOpaqueId(value.expected.worktreeId, 'worktree'),
      branch: value.expected.branch === null ? null : safeBranchName(value.expected.branch, 'input.expected.branch'),
      head: head.toLowerCase(),
    },
    deleteBranch:
      value.deleteBranch === undefined ? undefined : safeBranchName(value.deleteBranch, 'input.deleteBranch'),
    discardChanges:
      value.discardChanges === undefined
        ? undefined
        : typeof value.discardChanges === 'boolean'
          ? value.discardChanges
          : fail('invalid-input', 'input.discardChanges must be a boolean'),
    path:
      value.path === undefined
        ? undefined
        : value.workspaceId !== undefined
          ? fail('invalid-input', 'input.path and input.workspaceId are mutually exclusive')
          : absoluteExpectedPath(value.path, 'input.path'),
  }
}

export function sameArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export function sameMembership(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  return sameArray([...left].sort(), [...right].sort())
}

/**
 * Defense in depth for the injected/default runner boundary: any new Git capability must
 * be reviewed and added as an exact grammar here. Network verbs, arbitrary config, shell
 * fragments and caller-shaped flags cannot pass through accidentally.
 */
export function assertSafeGitArgv(args: readonly string[]): void {
  const [verb, ...rest] = args
  const allStrings = args.every(arg => typeof arg === 'string' && !arg.includes('\0'))
  if (!allStrings) fail('unsafe-git-argv', 'Git argv contains a non-string or NUL')

  const exact = (...expected: string[]) => sameArray(rest, expected)
  // The `--git-dir` probe distinguishes a submodule (its own git dir IS its common dir)
  // from a linked worktree (a per-worktree gitdir under the shared common dir).
  if (
    verb === 'rev-parse' &&
    (exact('--show-toplevel') ||
      exact('--path-format=absolute', '--git-common-dir') ||
      exact('--path-format=absolute', '--git-dir'))
  )
    return
  if (verb === 'check-ref-format' && rest.length === 2 && rest[0] === '--branch' && !rest[1]!.startsWith('-')) return
  if (
    verb === 'show-ref' &&
    rest.length === 3 &&
    rest[0] === '--hash' &&
    rest[1] === '--verify' &&
    rest[2]!.startsWith('refs/heads/') &&
    !rest[2]!.slice('refs/heads/'.length).startsWith('-')
  )
    return
  // Branch enumeration for the create dialog: a fixed flag only, no user input.
  if (verb === 'show-ref' && exact('--heads')) return
  // Optional branch deletion after removal: fixed flags + a validated local branch name.
  if (
    verb === 'branch' &&
    rest.length === 2 &&
    rest[0] === '-D' &&
    !rest[1]!.startsWith('-') &&
    !rest[1]!.startsWith('/')
  )
    return
  if (verb === 'status' && exact('--porcelain=v1', '-z', '--untracked-files=normal')) return
  // Status with the branch header: local-ref upstream/ahead/behind facts (no network).
  if (verb === 'status' && exact('--porcelain=v1', '-z', '--branch', '--untracked-files=normal')) return
  if (verb === 'worktree' && exact('list', '--porcelain', '-z')) return
  // Newline-delimited --porcelain fallback (Git < 2.47, which predates `-z`).
  if (verb === 'worktree' && exact('list', '--porcelain')) return
  // Two-step checkout, parity with the forge worktree service: `add --no-checkout`
  // writes only the admin record, then the filter-enumerating reset below populates
  // the worktree with every configured clean/smudge/process driver disabled.
  if (
    verb === 'worktree' &&
    rest.length === 5 &&
    rest[0] === 'add' &&
    rest[1] === '--no-checkout' &&
    rest[2] === '--' &&
    isAbsolute(rest[3]!) &&
    !rest[4]!.startsWith('-')
  )
    return
  if (
    verb === 'worktree' &&
    rest.length === 7 &&
    rest[0] === 'add' &&
    rest[1] === '--no-checkout' &&
    rest[2] === '-b' &&
    !rest[3]!.startsWith('-') &&
    rest[4] === '--' &&
    isAbsolute(rest[5]!) &&
    /^[0-9a-fA-F]{40,64}$/u.test(rest[6]!)
  )
    return
  if (verb === 'worktree' && rest.length === 3 && rest[0] === 'remove' && rest[1] === '--' && isAbsolute(rest[2]!))
    return
  // Explicit discard: `worktree remove --force` is authorized only by the
  // `discardChanges` flag - this fixed grammar is the last line of defense.
  if (
    verb === 'worktree' &&
    rest.length === 4 &&
    rest[0] === 'remove' &&
    rest[1] === '--force' &&
    rest[2] === '--' &&
    isAbsolute(rest[3]!)
  )
    return
  // Read-only filter-driver enumeration inside the fresh checkout (forge parity).
  if (verb === 'config' && exact('--null', '--name-only', '--get-regexp', '^filter\\.')) return
  // Populate the --no-checkout worktree from its own HEAD: fixed flags only. `HEAD` is
  // deliberate (an existing branch must never be rewound by a pinned older id); the filter
  // overrides travel through GIT_CONFIG_* env, never through argv.
  if (
    verb === 'reset' &&
    rest.length === 3 &&
    rest[0] === '--hard' &&
    rest[1] === '--no-recurse-submodules' &&
    rest[2] === 'HEAD'
  )
    return

  fail('unsafe-git-argv', `Git command '${verb ?? '<empty>'}' is outside the worktree allowlist`)
}

/** Structural view of the host's working-directory service: `get` reads the committed
 *  directory without I/O (the same source the sandbox boundary reads). */
export interface WorkingDirectoryReader {
  get(session: object): string
  /** Hosts predating execution-host selection only expose the local directory. */
  host?(session: object): { readonly id: string; readonly cwd: string } | undefined
}

/** A local working-directory change clears a non-local execution host and an
 *  entered record prevents switching back. Never do either on such a Session. */
export function assertLocalWorktreeSession(source: WorkingDirectoryReader, session: object): void {
  if (source.host?.(session) !== undefined) {
    throw new GitWorktreeError('execution-host-selected', 'select local execution before entering a worktree', {
      retryable: false,
    })
  }
}

/**
 * Read one Session's committed working directory through the host service that owns it.
 * @param source - the service read from the host context, or undefined when the plugin is
 *  not mounted.
 * @param session - the live session record.
 * @returns the committed absolute directory, or undefined when the service, the value or a
 *  non-string value is absent. A throwing read collapses to undefined so the immutable
 *  header cwd stays authoritative instead of darkening the whole source.
 */
export function readWorkingDirectory(source: WorkingDirectoryReader | undefined, session: object): string | undefined {
  if (source === undefined) return undefined
  try {
    const value = source.get(session)
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch (error) {
    void error
    return undefined
  }
}

/**
 * Pick one session's effective working directory: the committed directory the
 * host working-directory service reports when it is a non-empty string, otherwise the
 * immutable header directory.
 * @param committed - the service value read through the optional host surface.
 * @param headerCwd - the immutable `session.header.cwd`; any string passes through so the
 *  core still classifies a malformed value (relative/empty) as drift and refuses fail-closed.
 * @returns the effective directory, or undefined when neither value is a string.
 */
export function pickEffectiveCwd(committed: unknown, headerCwd: unknown): string | undefined {
  if (typeof committed === 'string' && committed !== '') return committed
  return typeof headerCwd === 'string' ? headerCwd : undefined
}
