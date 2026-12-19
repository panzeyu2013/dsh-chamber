/**
 * The desktop main-process facade over the control-plane package (cross-package
 * protocol single-sourcing).
 *
 * Packaged builds cannot import workspace packages from node_modules (raw TS cannot be
 * type-stripped at runtime), so build-control-plane.mjs compiles them into
 * <pkg>/dist/control-plane/ and the packaged app loads THAT; dev and pure-node tests run
 * the workspace source through the pnpm symlink. The packaged-runtime gate deliberately
 * uses process metadata (Electron sets `process.versions.electron` /
 * `process.defaultApp`) instead of importing `electron`.
 */

import path from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** The packaged-build compiled entry; a packaged app without it is a broken build,
 * failed with an explicit artifact error before the dynamic import. */
const pkgDir = path.dirname(fileURLToPath(import.meta.url))
const CONTROL_PLANE_ENTRY = path.join(pkgDir, 'dist', 'control-plane', 'index.js')
const controlPlaneEntrySpecifier = './dist/control-plane/index.js'

export function isPackagedElectronRuntime(runtime: { electronVersion?: string; defaultApp?: boolean }): boolean {
  return (
    typeof runtime.electronVersion === 'string' && runtime.electronVersion.length > 0 && runtime.defaultApp !== true
  )
}

/** Assembled-sidecar marker: the Swift Supervisor spawns `<sidecar>/sidecar.js` with
 * DSH_CHAMBER_SIDECAR_COMPILED=1, where the bare workspace specifier is unresolvable
 * and the compiled artifact sits at `<sidecar>/dist/control-plane/index.js`. Explicit
 * and env-driven — never guessed from process shape, never set by the Electron shell. */
export function isPackagedSidecarRuntime(runtime: NodeJS.ProcessEnv = process.env): boolean {
  return runtime.DSH_CHAMBER_SIDECAR_COMPILED === '1'
}

const runtimeProcess = process as NodeJS.Process & { defaultApp?: boolean }
export const isPackaged =
  isPackagedElectronRuntime({
    electronVersion: process.versions.electron,
    defaultApp: runtimeProcess.defaultApp,
  }) || isPackagedSidecarRuntime()

if (isPackaged && !existsSync(CONTROL_PLANE_ENTRY)) {
  throw new Error(
    `missing packaged control-plane artifact: ${CONTROL_PLANE_ENTRY} (run pnpm --filter @dsh-chamber/desktop run build:control-plane before packaging)`,
  )
}

/** The resolved control-plane module: compiled artifact when packaged, workspace source
 * otherwise. Top-level await blocks every importer on the resolution before its own
 * body runs, so the re-exports below are safe to use at runtime. */
const controlPlaneModule: typeof import('@dsh-chamber/control-plane') = await (isPackaged
  ? import(controlPlaneEntrySpecifier)
  : import('@dsh-chamber/control-plane'))

export const createControlPlane = controlPlaneModule.createControlPlane
export const HTML_PREVIEW_PATH = controlPlaneModule.HTML_PREVIEW_PATH
/** Desktop login-shell read (design 02 §3.1 sibling): shared by both flavor entries. */
export const startLoginShellEnvironment = controlPlaneModule.startLoginShellEnvironment
export const createLoginShellHostEnv = controlPlaneModule.createLoginShellHostEnv
export const call = controlPlaneModule.call
export const isDshPortBaseValid = controlPlaneModule.isDshPortBaseValid

// State-root writer lease: the desktop main and the Swift sidecar take the <userData>
// host-root lease through this facade; the packaged sidecar control plane takes
// <userData>/state from the same module — one lease contract, no desktop-local copy.
export const acquireStateRootLease = controlPlaneModule.acquireStateRootLease
export const getHeldStateRootLease = controlPlaneModule.getHeldStateRootLease
export const releaseHeldStateRootLease = controlPlaneModule.releaseHeldStateRootLease
export const StateRootLeaseError = controlPlaneModule.StateRootLeaseError
/** Type face of the same class (a facade `const` re-export is value-only). */
export type StateRootLeaseError = InstanceType<typeof controlPlaneModule.StateRootLeaseError>

// RPC wire envelope primitives (rpc-envelope.ts) — consumed by ssh-provider.
export const buildClientRequest = controlPlaneModule.buildClientRequest
export const parseServerResponse = controlPlaneModule.parseServerResponse
export const postClientRequest = controlPlaneModule.postClientRequest
export const mintRpcId = controlPlaneModule.mintRpcId

// Host-identity chain single source: the zero-dependency wire leaf, re-exported
// through the control-plane entry so the packaged main process reads the values
// inlined in dist/control-plane/index.js instead of resolving the TS-only wire
// workspace package at runtime. No identity method/order value is owned here.
export const buildHostIdentityProbePayload = controlPlaneModule.buildHostIdentityProbePayload
export const buildLegacyHostProbePayload = controlPlaneModule.buildLegacyHostProbePayload
export const HOST_IDENTITY_ARMS = controlPlaneModule.HOST_IDENTITY_ARMS
export const HOST_IDENTITY_COMPATIBLE_ARMS = controlPlaneModule.HOST_IDENTITY_COMPATIBLE_ARMS
export const HOST_IDENTITY_FIXED_ARMS = controlPlaneModule.HOST_IDENTITY_FIXED_ARMS
export const HOST_IDENTITY_METHOD = controlPlaneModule.HOST_IDENTITY_METHOD
export const HOST_IDENTITY_METHODS = controlPlaneModule.HOST_IDENTITY_METHODS
export const HOST_IDENTITY_PROBE_ROLE = controlPlaneModule.HOST_IDENTITY_PROBE_ROLE
export const HOST_LEGACY_PROBE_MAX_RESPONSE_BYTES = controlPlaneModule.HOST_LEGACY_PROBE_MAX_RESPONSE_BYTES
export const HOST_PROBE_MAX_RESPONSE_BYTES = controlPlaneModule.HOST_PROBE_MAX_RESPONSE_BYTES
export const hostIdentityArm = controlPlaneModule.hostIdentityArm
export const hostIdentityArmForMethod = controlPlaneModule.hostIdentityArmForMethod
export const hostIdentityArmMethod = controlPlaneModule.hostIdentityArmMethod
export const hostIdentityArmValue = controlPlaneModule.hostIdentityArmValue
export const isCompatibleHostIdentityArm = controlPlaneModule.isCompatibleHostIdentityArm
export const isFixedSizeHostIdentityMethod = controlPlaneModule.isFixedSizeHostIdentityMethod
export const isHostIdentityMethod = controlPlaneModule.isHostIdentityMethod
export const isLegacyHostProbeValue = controlPlaneModule.isLegacyHostProbeValue
export const LEGACY_HOST_IDENTITY_METHOD = controlPlaneModule.LEGACY_HOST_IDENTITY_METHOD
export const LEGACY_HOST_PROBE_METHOD = controlPlaneModule.LEGACY_HOST_PROBE_METHOD

// Local task-protection runtime leaf (shared with the Swift sidecar): the
// packaged main process consumes these through the compiled control-plane entry.
export const isLocalShutdownComplete = controlPlaneModule.isLocalShutdownComplete
export const isLocalTaskFacts = controlPlaneModule.isLocalTaskFacts
export const isLocalTaskLockAction = controlPlaneModule.isLocalTaskLockAction
export const isLocalTaskRequest = controlPlaneModule.isLocalTaskRequest
export const LOCAL_HOST_SHUTDOWN_TIMEOUT_MS = controlPlaneModule.LOCAL_HOST_SHUTDOWN_TIMEOUT_MS
export const LOCAL_TASK_DRAIN_TIMEOUT_MS = controlPlaneModule.LOCAL_TASK_DRAIN_TIMEOUT_MS
export const LOCAL_TASK_LOCK_LEASE_MS = controlPlaneModule.LOCAL_TASK_LOCK_LEASE_MS
export const LOCAL_TASK_PROTECTION = controlPlaneModule.LOCAL_TASK_PROTECTION

// Cordis loader insert primitives (cordis-inserts.ts) — consumed by plugin-sync.
export const renderCordisInserts = controlPlaneModule.renderCordisInserts
export const hasExactInsert = controlPlaneModule.hasExactInsert
export const insertConflict = controlPlaneModule.insertConflict

// Chamber host-package insert facts (host-graph-seed.ts, re-exported by the control-plane
// index) — plugin-sync derives its package-name/insert-id constants from these, so the local
// seed, the remote seed writer and control-plane own seed can never drift.
export const HOST_GRAPH_INSERT = controlPlaneModule.HOST_GRAPH_INSERT
export const HOST_GIT_WORKTREE_INSERT = controlPlaneModule.HOST_GIT_WORKTREE_INSERT
export const HOST_ARCHIVE_CLEANUP_INSERT = controlPlaneModule.HOST_ARCHIVE_CLEANUP_INSERT
export const HOST_OPEN_IN_INSERT = controlPlaneModule.HOST_OPEN_IN_INSERT
// The authoritative chamber host-package registry (name + insert id + liveness probe):
// every desktop chamber row/probe derives from it, never a parallel list.
export const CHAMBER_HOST_PACKAGES = controlPlaneModule.CHAMBER_HOST_PACKAGES
// The seeded file set + the local `--patch` overlay filename (host-graph-seed.ts single
// source) — consumed by plugin-sync (remote seed writer/probes/overlay) and gateway-plugin-sync.
export const HOST_PACKAGE_SEED_FILES = controlPlaneModule.HOST_PACKAGE_SEED_FILES
export const HOST_GRAPH_PATCH_FILENAME = controlPlaneModule.HOST_GRAPH_PATCH_FILENAME

// Plugin-manifest read algorithm + materialize ruler + x-wildcard semantic gate (wire
// plugin-manifest.ts is the single source) — consumed by plugin-sync manifest reads,
// masking, materialize resolution and the version-value classifier. Through THIS facade
// the packaged app reads the definitions inlined in dist/control-plane/index.js instead
// of a bare wire specifier.
export const hasXWildcard = controlPlaneModule.hasXWildcard
export const isMaterializedValue = controlPlaneModule.isMaterializedValue
export const parsePluginManifest = controlPlaneModule.parsePluginManifest
export const readManifestVersion = controlPlaneModule.readManifestVersion
// Plugin spec/name whitelist family (plugin-spec.ts, shared by the desktop main and the
// gateway executor) — consumed by ssh-provider and plugin-sync; reserved-name judgement
// lives in protected-plugins.ts.
export const MAX_PLUGIN_SPEC_CHARS = controlPlaneModule.MAX_PLUGIN_SPEC_CHARS
export const PLUGIN_NAME_PATTERN = controlPlaneModule.PLUGIN_NAME_PATTERN
export const PLUGIN_SPEC_PATTERN = controlPlaneModule.PLUGIN_SPEC_PATTERN
export const RUN_STDOUT_MAX_BYTES = controlPlaneModule.RUN_STDOUT_MAX_BYTES
export const WRITE_FILE_MAX_BYTES = controlPlaneModule.WRITE_FILE_MAX_BYTES

// Protected-plugin READ face (protected-plugins.ts): P = B₀ ∪ S ∪ F derivation and the
// read-face row projection, same single source as the whitelist family. No user plugin
// write face exists here (C layering ruling), so no mutation-decision
// re-export lives here.
export const derivePluginRows = controlPlaneModule.derivePluginRows
export const deriveProtectedSet = controlPlaneModule.deriveProtectedSet
export const PLUGIN_MATERIALIZED_VALUE_MASK = controlPlaneModule.PLUGIN_MATERIALIZED_VALUE_MASK
export const readInstalledVersion = controlPlaneModule.readInstalledVersion
export const resolveRuntimeFamily = controlPlaneModule.resolveRuntimeFamily

// Owner-private file primitives (private-file.ts): the single 0600 atomic-replace /
// no-follow read mechanism for credential mirrors, settings store, undo journal and ledger.
export const ensurePrivateDirectoryNoFollow = controlPlaneModule.ensurePrivateDirectoryNoFollow
export const atomicWritePrivateFileNoFollow = controlPlaneModule.atomicWritePrivateFileNoFollow
export const atomicWritePrivateFileNoFollowAsync = controlPlaneModule.atomicWritePrivateFileNoFollowAsync
export const readPrivateFileNoFollow = controlPlaneModule.readPrivateFileNoFollow
export const createPrivateFileExclusiveNoFollow = controlPlaneModule.createPrivateFileExclusiveNoFollow
export const removePrivateFileNoFollow = controlPlaneModule.removePrivateFileNoFollow
export const syncPrivateDirectoryNoFollow = controlPlaneModule.syncPrivateDirectoryNoFollow
export const runReaper = controlPlaneModule.runReaper

// Owner-only audit-trail core (audit-trail.ts): the shared serializer + hardened
// append/rotate behind the desktop audit log and the gateway audit.
export const appendAuditTrailLine = controlPlaneModule.appendAuditTrailLine
export const appendAuditTrailLineAsync = controlPlaneModule.appendAuditTrailLineAsync
export const serializeAuditEvent = controlPlaneModule.serializeAuditEvent
export const AUDIT_TRAIL_MAX_BYTES = controlPlaneModule.AUDIT_TRAIL_MAX_BYTES

// Gateway wire-protocol credential/session facts + SPKI pin helpers (the cross-shape single
// source, imported by the gateway server too, so client and server cannot drift on cookie
// name/TTL/bounds/caps) — consumed by gateway-session and gateway-provider.
export const GATEWAY_PASSWORD_MAX_CHARS = controlPlaneModule.GATEWAY_PASSWORD_MAX_CHARS
export const GATEWAY_PASSWORD_MIN_CHARS = controlPlaneModule.GATEWAY_PASSWORD_MIN_CHARS
export const GATEWAY_SESSION_COOKIE_NAME = controlPlaneModule.GATEWAY_SESSION_COOKIE_NAME
export const GATEWAY_SESSION_COOKIE_VALUE_MAX_CHARS = controlPlaneModule.GATEWAY_SESSION_COOKIE_VALUE_MAX_CHARS
export const GATEWAY_SESSION_TTL_SECONDS = controlPlaneModule.GATEWAY_SESSION_TTL_SECONDS
export const GATEWAY_TOKEN_MAX_CHARS = controlPlaneModule.GATEWAY_TOKEN_MAX_CHARS
export const GATEWAY_TOKEN_MIN_CHARS = controlPlaneModule.GATEWAY_TOKEN_MIN_CHARS
export const GATEWAY_TOKEN_VISIBLE_ASCII_PATTERN = controlPlaneModule.GATEWAY_TOKEN_VISIBLE_ASCII_PATTERN
export const SPKI_PIN_PATTERN = controlPlaneModule.SPKI_PIN_PATTERN
export const SPKI_PIN_MISMATCH_CODE = controlPlaneModule.SPKI_PIN_MISMATCH_CODE
export const spkiPinOfPeerCertificate = controlPlaneModule.spkiPinOfPeerCertificate
export const attachSpkiPinVerifier = controlPlaneModule.attachSpkiPinVerifier

// Types ride the same single source; type-only exports are erased at build time, so the re-export costs nothing at runtime.
export type {
  AuditTrailEvent,
  ChamberHostPackageDescriptor,
  ClientRequestEnvelope,
  CordisInsert,
  DerivePluginRowsInput,
  FamilyVersions,
  HostPackageInsert,
  HostPackageSeedFile,
  HostIdentityArm,
  HostIdentityArmRole,
  HostIdentityFixedArmRole,
  HostIdentityGeneration,
  HostIdentityProbeRole,
  InsertConflictKind,
  ParsedInsertRow,
  PluginManifestFault,
  PluginManifestModel,
  PluginManifestParseResult,
  PluginRow,
  PluginRowRole,
  ProtectedDerivation,
  ProtectedFacts,
  ProtectedSet,
  ProtectedSource,
  RawUnaryOutcome,
  RuntimeFamilyResolution,
  ServerResponseEnvelope,
  ServerResponseParse,
  SessionStateCapability,
  SessionStateCapabilityKind,
  SessionStateCompletedAtSource,
  SessionStateDegradationCode,
  SessionStateDelta,
  SessionStateDescriptor,
  SessionStateFeature,
  SessionStateHostInfo,
  SessionStateHostState,
  SessionStateMode,
  SessionStatePendingKind,
  SessionStateProbeFailureReason,
  SessionStateProbeOutcome,
  SessionStateRow,
  SessionStateSnapshot,
  SessionTurnEnd,
  SessionTurnEndCause,
  SessionTurnEndDisposition,
  SessionTurnEndKind,
  LocalShutdownComplete,
  LocalTaskAction,
  LocalTaskFacts,
  LocalTaskRequest,
  StateRootLease,
  StateRootLeaseFlavor,
  StateRootLeaseScope,
} from '@dsh-chamber/control-plane'
