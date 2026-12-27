import { useEffect } from 'react'
import { reconcilePrewarmQueue } from '../baseline-harvest.ts'

export interface PrewarmQueueInputs {
  drainPrewarm: () => void
  prewarmEligible: ReadonlySet<string>
  prewarmQueueRef: { current: string[] }
  intentPriorityRef: { current: Set<string> }
}

export function usePrewarmQueue(inputs: PrewarmQueueInputs): void {
  const { drainPrewarm, prewarmEligible, prewarmQueueRef, intentPriorityRef } = inputs
  useEffect(() => {
    // The plan includes activation changes even when the mounted set stays the same.
    prewarmQueueRef.current = reconcilePrewarmQueue(prewarmQueueRef.current, prewarmEligible)
    for (const id of intentPriorityRef.current) {
      if (!prewarmEligible.has(id)) intentPriorityRef.current.delete(id)
    }
    drainPrewarm()
  }, [drainPrewarm, prewarmEligible, intentPriorityRef, prewarmQueueRef])
}
