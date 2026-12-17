import type { request } from '@dsh-chamber/dsh-chamber-client-core'
import type { BridgeServerRow } from './bridge-servers.ts'

/** UI eligibility is advisory. The desktop independently verifies the actual registration. */
export function remoteLoginAvailable(
  row: BridgeServerRow | undefined,
  proof: string | undefined,
): row is BridgeServerRow {
  return (
    row !== undefined &&
    row.connected &&
    row.kind !== 'local' &&
    row.linkUp !== false &&
    (row.linkState == null || row.linkState === 'healthy') &&
    proof !== undefined &&
    row.sourceFingerprint === proof &&
    (row.transport === 'ssh' || (row.transport === 'http' && row.insecureHttp === false))
  )
}

interface Attempt {
  id: string
  phase: string
  authorizeUrl?: string
}

interface Account {
  latest(): Attempt | null | undefined
  request(origin: string): Promise<Attempt | null | undefined>
  open(url: string): void
  show(visible: boolean): void
  cancel(id: string): Promise<void>
}

type Prompt = 'confirm' | 'connecting' | 'busy' | 'unsupported' | 'failed'
type Listener = () => void
const inProgress = (attempt?: Attempt | null) =>
  attempt != null && ['initializing', 'waiting-browser', 'exchanging', 'committing'].includes(attempt.phase)

export function officialAuthorizeUrl(value?: string): boolean {
  if (!value) return false
  try {
    const url = new URL(value)
    return (
      url.origin === 'https://platform.deepseek.com' &&
      url.pathname === '/dsh/authorize' &&
      !url.username &&
      !url.password &&
      !url.hash
    )
  } catch {
    return false
  }
}

interface Pending {
  account: Account
  nonce?: string
  initializing?: string
  attempt?: string
  opened?: boolean
}

/** Private to one boot context. No account view or login permission is shared across sources. */
export function createRemoteLogin(id: string, proof: string, current: () => boolean, management: typeof request) {
  let pending: Pending | undefined
  let prompt: Prompt | undefined
  const listeners = new Set<Listener>()
  const publish = (value?: Prompt) => {
    prompt = value
    for (const listener of listeners) listener()
  }

  const post = (action: string) =>
    management<{ origin: string; nonce: string }>('/api/remote-login', {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { 'x-chamber-instance': id, 'x-chamber-source': proof, 'x-chamber-login': action },
    })
  const release = (nonce: string) => {
    void post(nonce).catch(() => {})
  }

  // Only cancel a host attempt created by this client. Revocation and timeouts
  // independently revoke the listener even when the renderer has disappeared.
  function reset(cancel = true): void {
    const previous = pending
    pending = undefined
    publish()
    if (!previous) return
    if (previous.nonce) release(previous.nonce)
    if (cancel && previous.attempt) {
      previous.account.show(false)
      void previous.account.cancel(previous.attempt).catch(() => {})
    }
  }

  function observe(attempt?: Attempt | null): void {
    const item = pending
    if (!item?.attempt) {
      // A fast host can already be waiting by the time startSignIn returns.
      if (item?.nonce && attempt?.phase === 'initializing') item.initializing = attempt.id
      return
    }
    if (!current() || item.attempt !== attempt?.id) return reset()
    if (!inProgress(attempt)) {
      // dsh publishes success before ending the HTTP callback. Let the one-shot
      // listener finish that response instead of aborting it from the stream.
      if (attempt.phase === 'succeeded') item.nonce = undefined
      return reset(false)
    }
    if (attempt.phase !== 'waiting-browser' || item.opened) return
    if (!attempt.authorizeUrl || !officialAuthorizeUrl(attempt.authorizeUrl)) {
      reset()
      publish('failed')
      return
    }
    item.opened = true
    item.account.open(attempt.authorizeUrl)
  }

  async function confirm(): Promise<void> {
    const item = pending
    if (!item || prompt !== 'confirm') return
    if (!current()) return reset()
    const { account } = item
    publish('connecting')
    try {
      const { origin, nonce } = await post('begin')
      if (
        typeof nonce !== 'string' ||
        typeof origin !== 'string' ||
        !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(origin) ||
        new URL(origin).origin !== origin
      )
        throw new Error('invalid callback')
      if (pending !== item) return release(nonce)
      item.nonce = nonce
      if (!current()) return reset()
      if (inProgress(account.latest())) {
        reset()
        return publish('busy')
      }
      const attempt = await account.request(origin)
      // Require evidence of initialization during our request. The host can
      // return another browser's waiting attempt instead of starting a new one.
      const started =
        attempt?.phase === 'initializing' || (attempt?.phase === 'waiting-browser' && item.initializing === attempt.id)
      if (pending !== item) {
        if (attempt?.id && started) void account.cancel(attempt.id).catch(() => {})
        return
      }
      if (!attempt?.id || !started) {
        reset()
        return publish(inProgress(attempt) ? 'busy' : 'failed')
      }
      item.attempt = attempt.id
      if (!current()) return reset()
      publish()
      account.show(true)
      const latest = account.latest()
      if (latest?.id === item.attempt || inProgress(latest)) observe(latest)
      if (attempt.phase === 'waiting-browser' && latest?.phase === 'initializing') observe(attempt)
    } catch (error) {
      if (pending === item) {
        reset()
        const status = (error as { status?: number } | null)?.status
        publish(status === 501 || status === 403 ? 'unsupported' : status === 409 ? 'busy' : 'failed')
      }
    }
  }

  return {
    subscribe(listener: Listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => prompt,
    start(account: Account) {
      if (!current() || listeners.size === 0 || pending) return
      account.show(false)
      if (inProgress(account.latest())) return publish('busy')
      pending = { account }
      publish('confirm')
    },
    observe,
    confirm,
    reset,
    owns: (attemptId: string) => pending?.attempt !== undefined && pending.attempt === attemptId,
    officialAuthorizeUrl,
  }
}

export type RemoteLogin = ReturnType<typeof createRemoteLogin>
