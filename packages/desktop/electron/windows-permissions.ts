/**
 * Windows Electron microphone permission policy (design 23 §4 / design 25
 * ShellMicrophonePermission; upstream apps/desktop/src/microphone-permissions.ts).
 *
 * Only the primary window's trusted shell main frame may request audio capture.
 * Every other permission retains Electron's defaults (upstream microphone-permissions.ts:
 * check returns true and request calls callback(true)); no chamber deny-by-default path.
 * No darwin branch: macOS Electron support is removed.
 */
import { isTrustedRendererUrl } from '../renderer-trust.ts'

/** Request-handler facts for one Electron permission request. */
export interface MicrophoneRequestFacts {
  readonly permission: string
  /** webContents === current main window's webContents. */
  readonly isPrimaryContents: boolean
  readonly isMainFrame: boolean
  readonly requestingUrl: string
  /** Optional security origin carried by MediaAccessPermissionRequest. */
  readonly securityOrigin?: string
  readonly mediaTypes?: readonly string[]
  /** Current control-plane origin (shell document origin). */
  readonly controlPlaneOrigin: string
}

/** Check-handler facts for one Electron permission check (permissions.query). */
export interface MicrophoneCheckFacts {
  readonly permission: string
  readonly isPrimaryContents: boolean
  readonly isMainFrame: boolean
  readonly requestingOrigin: string
  readonly mediaType?: string
  readonly requestingUrl?: string
  readonly controlPlaneOrigin: string
}

function expectedOrigin(controlPlaneOrigin: string): string | null {
  try {
    return new URL(controlPlaneOrigin).origin
  } catch {
    return null
  }
}

function isTrustedOrigin(origin: string, controlPlaneOrigin: string): boolean {
  const expected = expectedOrigin(controlPlaneOrigin)
  if (expected === null) return false
  try {
    const parsed = new URL(origin)
    return parsed.username === '' && parsed.password === '' && parsed.origin === expected
  } catch {
    return false
  }
}

/** Upstream microphone-permissions.ts `contents != null && contents === primary()` guard:
 *  a missing requesting webContents must never match a missing/undefined primary window. */
export function isPrimaryMicrophoneContents(contents: unknown, primary: unknown): boolean {
  return contents != null && primary != null && contents === primary
}

/** Request handler: only primary shell main frame, trusted shell root document, audio-only. */
export function allowsMicrophoneRequest(facts: MicrophoneRequestFacts): boolean {
  if (facts.permission !== 'media') return true
  if (!facts.isPrimaryContents || !facts.isMainFrame) return false
  if (facts.mediaTypes === undefined || facts.mediaTypes.length !== 1 || facts.mediaTypes[0] !== 'audio') return false
  if (!isTrustedRendererUrl(facts.requestingUrl, facts.controlPlaneOrigin)) return false
  if (facts.securityOrigin !== undefined && !isTrustedOrigin(facts.securityOrigin, facts.controlPlaneOrigin))
    return false
  return true
}

/** Check handler: must mirror the request posture for permissions.query. */
export function allowsMicrophoneCheck(facts: MicrophoneCheckFacts): boolean {
  if (facts.permission !== 'media') return true
  if (!facts.isPrimaryContents || !facts.isMainFrame) return false
  if (facts.mediaType !== 'audio') return false
  if (!isTrustedOrigin(facts.requestingOrigin, facts.controlPlaneOrigin)) return false
  if (facts.requestingUrl !== undefined && !isTrustedRendererUrl(facts.requestingUrl, facts.controlPlaneOrigin))
    return false
  return true
}
