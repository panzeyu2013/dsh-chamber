import { adaptFrameForwardingBridge } from '../../../vendor/harness-packages/@deepseek-ai/dsh-frame-forwarding/src/client/wire.ts'

type Channels = ReturnType<typeof adaptFrameForwardingBridge>
type ChannelEvent = Parameters<Channels['apply']>[0]
type FrameStream = AsyncIterable<{ accept(): void; value: ChannelEvent }> & { dispose(): void }

export interface TextureRemote {
  frameForwarding: Parameters<typeof adaptFrameForwardingBridge>[1] & { events(signal: AbortSignal): unknown }
  $stream(options: { name: string; open(signal: AbortSignal): unknown; ended(): Error }): FrameStream
}

// Use the pinned client's snapshot, sequence and late-attachment handling.
// IOSurface leases go straight to Swift, so no JS VideoFrame enters this route.
export function textureChannels(remote: TextureRemote) {
  const frames = remote.frameForwarding
  const channels = adaptFrameForwardingBridge({ onFrame: () => () => {} }, frames)
  const events = remote.$stream({
    name: 'Frame-forwarding channel events',
    open: signal => frames.events(signal),
    ended: () => new Error('Frame-forwarding channel events ended.'),
  })
  let closed = false
  void (async () => {
    for await (const frame of events) {
      if (closed) return
      frame.accept()
      channels.apply(frame.value)
    }
    if (!closed) channels.fail('Frame-forwarding channel events ended.')
  })().catch((error: unknown) => {
    if (!closed) channels.fail(error instanceof Error ? error.message : String(error))
  })
  return {
    channels,
    dispose() {
      closed = true
      events.dispose()
      channels.dispose()
    },
  }
}
