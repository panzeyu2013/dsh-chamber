/**
 * One SettingsShell's picker occurrences. The chosen source renders its own
 * Factory tree, including the directory browser. Passing renderFactorySlot
 * across shells would make useHost() read the wrong instance.
 */
export const WORKSPACE_PICKER_FACTORY = 'workspace.picker'

interface Occurrence {
  id: string
  target: HTMLElement
  input: object
}

export function createWorkspacePickerSeat() {
  const listeners = new Set<() => void>()
  let current: readonly Occurrence[] = []
  const publish = (next: readonly Occurrence[]) => {
    current = next
    for (const listener of listeners) listener()
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    snapshot: () => current,
    mount(occurrence: Occurrence) {
      publish([...current.filter(item => item.target !== occurrence.target), occurrence])
      return () => {
        if (current.includes(occurrence)) publish(current.filter(item => item !== occurrence))
      }
    },
  }
}

export type WorkspacePickerSeat = ReturnType<typeof createWorkspacePickerSeat>
