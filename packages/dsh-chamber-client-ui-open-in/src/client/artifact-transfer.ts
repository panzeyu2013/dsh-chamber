import type { ArtifactBridge } from './artifact-bridge.ts'
import type { BeginFileAction } from './file-action.ts'

export type TransferPhase = 'idle' | 'pending' | 'ready' | 'saving' | 'dragging'

interface Transfer {
  owner: AbortController
  bytes: Promise<Blob>
  request?: string
  handle?: string
}

/** The pointer and keyboard share one read for this occurrence. A click
 * takes over the read, but not a native drag handle. Only the current owner
 * can send bytes, announce the result or change the button's state. */
export function createArtifactTransfer(
  begin: BeginFileAction,
  read: (signal: AbortSignal) => Promise<Blob>,
  bridge: ArtifactBridge,
  name: string,
  render: (phase: TransferPhase) => void,
  report: (result: 'dragError' | 'saved' | 'saveError' | 'preparing') => void,
) {
  let current: Transfer | undefined
  let phase: TransferPhase = 'idle'
  let attempted = false
  const update = (next: TransferPhase) => {
    phase = next
    render(next)
  }
  function discardDrag(job: Transfer) {
    if (job.handle !== undefined) void bridge.dragRelease(job.handle).catch(() => {})
    else if (job.request !== undefined) void bridge.dragCancel(job.request).catch(() => {})
    delete job.request
    delete job.handle
  }
  function acquire(): Transfer | undefined {
    if (current) return
    const owner = begin()
    if (!owner) return
    const bytes = Promise.resolve().then(() => {
      owner.signal.throwIfAborted()
      return read(owner.signal)
    })
    const job: Transfer = { owner, bytes }
    current = job
    owner.signal.addEventListener(
      'abort',
      () => {
        if (current !== job) return
        current = undefined
        attempted = false
        discardDrag(job)
        update('idle')
      },
      { once: true },
    )
    return job
  }
  async function prepare() {
    const job = acquire()
    if (!job) return
    update('pending')
    try {
      const blob = await job.bytes
      if (current !== job || phase !== 'pending') return
      job.request = crypto.randomUUID()
      const isCurrent = () => current === job && phase === 'pending'
      const handle = await bridge.dragPrepare({ request: job.request, blob, name }, isCurrent)
      if (!isCurrent()) {
        await bridge.dragRelease(handle)
        return
      }
      job.handle = handle
      update('ready')
    } catch {
      if (current !== job || phase !== 'pending') return
      if (attempted) report('dragError')
      job.owner.abort()
    }
  }
  async function save() {
    if (phase === 'saving' || phase === 'dragging') return
    const job = current ?? acquire()
    if (!job) return
    update('saving')
    discardDrag(job)
    try {
      const blob = await job.bytes
      job.owner.signal.throwIfAborted()
      const result = await bridge.save({ blob, name, mode: 'saveAs' })
      if (current === job && result.status === 'saved') report('saved')
    } catch {
      if (current === job) report('saveError')
    } finally {
      job.owner.abort()
    }
  }
  async function start() {
    if (phase === 'saving' || phase === 'dragging') return
    const job = current
    if (!job?.handle) {
      attempted = true
      void prepare()
      report('preparing')
      return
    }
    const handle = job.handle
    // Native dragStart owns this handle through settlement, even across blur.
    delete job.handle
    delete job.request
    update('dragging')
    try {
      if (!(await bridge.dragStart(handle)) && current === job) report('dragError')
    } catch {
      if (current === job) report('dragError')
    } finally {
      job.owner.abort()
      await bridge.dragRelease(handle).catch(() => {})
    }
  }
  return {
    prepare,
    save,
    start,
    leave() {
      if (phase === 'pending' || phase === 'ready') current?.owner.abort()
    },
    dispose() {
      current?.owner.abort()
    },
  }
}
