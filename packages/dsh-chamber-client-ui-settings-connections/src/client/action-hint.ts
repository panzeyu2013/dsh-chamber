/**
 * User-action hint selection for a terminal connection failure.
 *
 * The desktop projects `userActionKind` alongside `requiresUserAction` to discriminate the
 * terminal failure class (transport/credential-level vs instance-level probe failure). The card
 * must never tell the user to fix SSH credentials when the tunnel itself was fine and the remote
 * dsh instance is the problem.
 *
 * Selection order (per spec.kind / spec.transport):
 * - `userActionKind === 'hostkey'` → hostKeyActionHint (P0-3: the repair surface is the
 *   fingerprint trust panel, never a password/URL hint — checked first so a gateway-over-ssh
 *   host-key failure does not tell the user to re-enter a token);
 * - SSH transport failure class 'auth' → SSH credential hint for either target;
 * - kind 'gateway'   → gatewayAuthActionHint (URL/credentials are the repair surface — covers
 *   instance-level 401/403 too);
 * - transport 'http' → directActionHint (URL / reachability / dsh web profile);
 * - transport 'ssh'  → `userActionKind === 'instance-auth'` ? browserAuthAttachHint (the remote
 *   dsh is behind its browser-auth gate — HTTP 401 — so the SSH attach cannot fetch the launch
 *   token; deploy/attach a Gateway) : an endpoint-class evidence of a previous-generation host
 *   ? generationActionHint : `userActionKind === 'endpoint'` ? endpointActionHint (SSH is fine —
 *   an old/incompatible dsh or a non-dsh port) : authActionHint (auth class or unknown).
 * Returns null when no hint applies (requiresUserAction false, or a non-terminal phase).
 */

import type { SshInstanceSpec, SshStatusProjection, SshPhase } from '../global.d.ts'
import type { SettingsConnectionsKey } from '../locales.ts'

/**
 * The card phases on which a terminal user-action hint is shown. `connecting`
 * is included because a provider-declared retryable terminal verdict re-probes
 * in that phase while deliberately keeping requiresUserAction true: the repair
 * hint must not blink off for the duration of the background attempt.
 */
export function isUserActionPhase(phase: SshPhase | undefined): boolean {
  return phase === 'error' || phase === 'degraded' || phase === 'connecting'
}

/**
 * The locale key of the repair-direction hint for one remote host card, or null when no hint
 * should render. Pure — unit-tested independently of the React card.
 */
export function actionHintKey(
  spec: Pick<SshInstanceSpec, 'kind' | 'transport'>,
  status: SshStatusProjection | undefined,
  phase: SshPhase | undefined,
  sshPasswordSupported = true,
): SettingsConnectionsKey | null {
  if (status?.requiresUserAction !== true) return null
  if (!isUserActionPhase(phase)) return null
  if (status.userActionKind === 'hostkey') return 'hostKeyActionHint'
  if (status.userActionKind === 'environment') return 'environmentActionHint'
  const sshAuthHint = sshPasswordSupported ? 'authActionHint' : 'sshKeyActionHint'
  if (spec.transport === 'ssh' && status.userActionKind === 'auth') return sshAuthHint
  if (spec.kind === 'gateway') return 'gatewayAuthActionHint'
  if (spec.transport === 'http') return 'directActionHint'
  // dsh over SSH: the class discriminator decides the repair surface. An instance-auth failure
  // is the remote dsh browser-auth gate (401) — the fix is to deploy/attach a Gateway; an
  // endpoint-class failure means the tunnel worked (version/non-dsh). Never an SSH auth hint.
  if (status.userActionKind === 'instance-auth') return 'browserAuthAttachHint'
  // A previous-generation host is a generation mismatch only while the class stays 'endpoint';
  // a stale arm on another class must never overrule that class's repair hint.
  if (status.userActionKind === 'endpoint' && status.hostArm === 'previous') return 'generationActionHint'
  return status.userActionKind === 'endpoint' ? 'endpointActionHint' : sshAuthHint
}
