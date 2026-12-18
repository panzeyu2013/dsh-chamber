/** Pure availability gates for the settings launcher and remote-login prompt (design 15). */

export interface LauncherGateFacts {
  readonly slots: boolean
  readonly face: boolean
  readonly local: boolean
  readonly remoteReady: boolean
}

export function launcherGateAvailable(facts: LauncherGateFacts): boolean {
  return facts.slots && facts.face && (facts.local || facts.remoteReady)
}

export function remoteLoginPromptVisible(remoteReady: boolean, onboardingInActiveView: boolean): boolean {
  return remoteReady && onboardingInActiveView
}
