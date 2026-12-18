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

/** Host, instance id and transport shown in the remote-login trust confirmation. */
export function remoteLoginTarget(server: Pick<BridgeServerRow, 'host' | 'id' | 'label' | 'transport'>): string {
  return `${server.host ?? server.label} · ${server.id} · ${server.transport === 'ssh' ? 'SSH' : 'HTTPS'}`
}

interface Pending {
  account: Account
  nonce?: string
  candidate?: string
  attempt?: string
  verifying?: boolean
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
  const verifyOwnership = (nonce: string) =>
    management<{ owned?: unknown }>('/api/remote-login', {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { 'x-chamber-instance': id, 'x-chamber-source': proof, 'x-chamber-login': 'verify:' + nonce },
    })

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
    if (!item || !attempt) return
    if (item.attempt !== undefined) {
      if (!current() || item.attempt !== attempt.id) return reset()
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
      return
    }
    if (item.candidate === undefined) return
    if (!current()) return reset()
    if (item.candidate !== attempt.id) {
      if (inProgress(attempt)) {
        item.candidate = undefined
        publish('busy')
      }
      return
    }
    if (!inProgress(attempt)) {
      // dsh publishes success before ending the HTTP callback. Let the one-shot
      // listener finish that response instead of aborting it from the stream.
      if (attempt.phase === 'succeeded') item.nonce = undefined
      return reset(false)
    }
    if (attempt.phase !== 'waiting-browser' || item.verifying === true) return
    if (!attempt.authorizeUrl || !officialAuthorizeUrl(attempt.authorizeUrl)) {
      reset()
      publish('failed')
      return
    }
    item.verifying = true
    void verifyAttempt(item, attempt)
  }

  async function verifyAttempt(item: Pending, attempt: Attempt): Promise<void> {
    const nonce = item.nonce
    if (nonce === undefined) return failCandidate(item, 'failed')
    try {
      const { owned } = await verifyOwnership(nonce)
      if (pending !== item) return
      if (!current()) return reset()
      item.verifying = false
      if (owned !== true) {
        item.candidate = undefined
        publish('busy')
        return
      }
      if (!attempt.authorizeUrl || !officialAuthorizeUrl(attempt.authorizeUrl)) return failCandidate(item, 'failed')
      item.attempt = attempt.id
      item.opened = true
      publish()
      item.account.show(true)
      item.account.open(attempt.authorizeUrl)
    } catch (error) {
      if (pending !== item) return
      item.verifying = false
      const status = (error as { status?: number } | null)?.status
      failCandidate(item, status === 501 || status === 403 ? 'unsupported' : status === 409 ? 'busy' : 'failed')
    }
  }

  function failCandidate(item: Pending, state: Prompt): void {
    item.candidate = undefined
    item.verifying = false
    publish(state)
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
      if (pending !== item) return
      // startSignIn creates a new attempt in the initializing phase and only that
      // response can be ours; a waiting/exchanging/committing answer joined an
      // existing attempt and must never be adopted or canceled here.
      if (!attempt?.id || attempt.phase !== 'initializing') {
        reset()
        return publish(inProgress(attempt) ? 'busy' : 'failed')
      }
      item.candidate = attempt.id
      if (!current()) return reset()
      const latest = account.latest()
      if (latest !== undefined && latest !== null && inProgress(latest) && latest.id !== item.candidate) {
        reset()
        return publish('busy')
      }
      if (latest?.id === item.candidate) observe(latest)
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
