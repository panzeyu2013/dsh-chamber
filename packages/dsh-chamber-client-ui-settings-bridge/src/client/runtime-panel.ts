import type { RuntimeTranslate } from './runtime-display.ts'

/**
 * One armed destructive-action confirmation. WHY in-app: native chrome cannot ride
 * the panel's `--dsw-alias-*` tokens or its dismiss/focus discipline, it is
 * document-global (several shells mount at once), and the gateway shape has no native
 * dialog. A cancel performs nothing: the request is dropped before its runner is called.
 */
export interface RuntimeConfirmRequest {
  title: string
  /** Supporting sentence — verbatim server copy. */
  description: string
  confirmLabel: string
  pendingLabel: string
  /**
   * Re-validation of the armed action, consulted immediately before the runner would
   * launch: it reads the LIVE facts of its action (./runtime-confirm-guards.ts), never
   * the render snapshot the request was armed in, so an action whose gates closed while
   * the dialog was open is dropped and reported. Required for every arm site.
   */
  stillValid: () => boolean
  /** The confirmed action; it owns its own failure reporting and never runs before the user confirms. */
  run: () => Promise<void>
}

export interface GatewayRuntimeProps {
  t: RuntimeTranslate
  chamberInstanceId: string
  expectedFingerprint?: string
  restarting: boolean
  onRestartDsh: () => void
  restartNote: string | null
  actionError: string | null
  setActionError: (error: string | null) => void
  askConfirm: (request: RuntimeConfirmRequest) => void
}
