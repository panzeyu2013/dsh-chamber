import { createConnection, createServer } from 'node:net'
import type { Server, Socket } from 'node:net'

/** A sidecar-owned Browser port. OpenSSH only sees the private upstream socket. */
export interface BrowserForwardListener {
  readonly port: number
  activate(socketPath: string): void
  suspend(): void
  close(): void
}

const PREFIX_TIMEOUT_MS = 5_000
const MAX_PREFIX_BYTES = 64 * 1024

/**
 * The alias names resolve to the same two loopback addresses. Route HTTP using
 * its first Host header and TLS using ClientHello SNI before relaying any bytes.
 * In particular, a browser request to another alias on this port must stop
 * here. Keep the original stream for WebSocket upgrades and end-to-end TLS.
 */
function httpAuthority(bytes: Buffer, previousBytes: number, expected: string): boolean | undefined {
  const end = bytes.indexOf('\r\n\r\n', Math.max(previousBytes - 3, 0))
  if (end === -1) return undefined
  const [request, ...headers] = bytes.toString('latin1', 0, end).split('\r\n')
  if (!/^\S+ (?:\/\S*|\*) HTTP\/1\.[01]$/u.test(request)) return false
  const host = headers.filter(line => /^host:/iu.test(line))
  return host.length === 1 && host[0].slice(5).trim().toLowerCase() === expected
}

function clientHelloHasServerName(hello: Buffer, host: string): boolean {
  // Skip legacy_version, random, session_id, cipher_suites, and compression.
  if (hello.length < 35) return false
  let offset = 35 + hello[34]
  if (offset + 2 > hello.length) return false
  offset += 2 + hello.readUInt16BE(offset)
  if (offset + 1 > hello.length) return false
  offset += 1 + hello[offset]
  if (offset + 2 > hello.length) return false
  const end = offset + 2 + hello.readUInt16BE(offset)
  if (end !== hello.length) return false
  for (offset += 2; offset + 4 <= end;) {
    const kind = hello.readUInt16BE(offset)
    const size = hello.readUInt16BE(offset + 2)
    offset += 4
    if (offset + size > end) return false
    if (kind === 0) {
      // Accept the single host_name entry sent by browsers.
      return (
        size >= 5 &&
        hello.readUInt16BE(offset) === size - 2 &&
        hello[offset + 2] === 0 &&
        hello.readUInt16BE(offset + 3) === size - 5 &&
        hello.toString('latin1', offset + 5, offset + size).toLowerCase() === host
      )
    }
    offset += size
  }
  return false
}

function tlsAuthority(bytes: Buffer, host: string): boolean | undefined {
  const records: Buffer[] = []
  let length = 0
  let helloLength: number | undefined
  for (let offset = 0; offset + 5 <= bytes.length;) {
    if (bytes[offset] !== 22 || bytes[offset + 1] !== 3) return false
    const size = bytes.readUInt16BE(offset + 3)
    if (size === 0 || size > 16_384) return false
    const end = offset + 5 + size
    if (end > bytes.length) return undefined
    records.push(bytes.subarray(offset + 5, end))
    length += size
    offset = end
    if (helloLength === undefined && length >= 4) {
      const header = records[0].length >= 4 ? records[0] : Buffer.concat(records, length)
      if (header[0] !== 1) return false
      helloLength = 4 + header.readUIntBE(1, 3)
      if (helloLength > MAX_PREFIX_BYTES) return false
    }
    if (helloLength !== undefined && length >= helloLength) {
      return clientHelloHasServerName(Buffer.concat(records, length).subarray(4, helloLength), host)
    }
  }
  return undefined
}

function acceptForwardClient(
  client: Socket,
  socketPath: string,
  host: string,
  port: number,
  clients: Set<Socket>,
): void {
  clients.add(client)
  let upstream: Socket | null = null
  const timeout = setTimeout(() => client.destroy(), PREFIX_TIMEOUT_MS)
  timeout.unref()
  client.on('error', () => client.destroy())
  client.once('close', () => {
    clearTimeout(timeout)
    clients.delete(client)
    upstream?.destroy()
  })
  let prefix = Buffer.alloc(0)
  const onData = (chunk: Buffer): void => {
    const head = Buffer.concat([prefix, chunk])
    const sample = head.subarray(0, MAX_PREFIX_BYTES)
    const allowed =
      sample[0] === 22 ? tlsAuthority(sample, host) : httpAuthority(sample, prefix.length, host + ':' + String(port))
    if (allowed === undefined && head.length < MAX_PREFIX_BYTES) {
      prefix = head
      return
    }
    if (!allowed) {
      client.destroy()
      return
    }
    client.pause()
    client.off('data', onData)
    clearTimeout(timeout)
    const peer = createConnection({ path: socketPath, allowHalfOpen: true })
    upstream = peer
    peer.on('error', () => client.destroy())
    peer.once('close', () => client.end())
    peer.once('connect', () => {
      if (client.destroyed) {
        peer.destroy()
        return
      }
      peer.write(head)
      client.pipe(peer).pipe(client)
      client.resume()
    })
  }
  client.on('data', onData)
  client.resume()
}

async function listen(server: Server, host: string, port: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host, port, ipv6Only: host === '::1', exclusive: true }, () => {
      server.off('error', reject)
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('Browser forward did not bind a TCP port'))
        return
      }
      resolve(address.port)
    })
  })
}

/** Bind both loopback families before the URL can be published. */
export async function reserveBrowserForwardListener(
  host: string,
  requestedPort: number,
): Promise<BrowserForwardListener | null> {
  let port = 0
  let socketPath: string | null = null
  let closed = false
  const clients = new Set<Socket>()
  const accept = (client: Socket): void => {
    if (socketPath === null) client.destroy()
    else acceptForwardClient(client, socketPath, host, port, clients)
  }
  const v4 = createServer({ pauseOnConnect: true, allowHalfOpen: true }, accept)
  const v6 = createServer({ pauseOnConnect: true, allowHalfOpen: true }, accept)
  const suspend = (): void => {
    socketPath = null
    for (const client of clients) client.destroy()
  }
  const close = (): void => {
    closed = true
    suspend()
    if (v4.listening) v4.close()
    if (v6.listening) v6.close()
  }
  try {
    port = await listen(v4, '127.0.0.1', requestedPort)
    await listen(v6, '::1', port)
  } catch (error) {
    close()
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return null
    throw error
  }
  return {
    port,
    activate: path => {
      if (!closed) socketPath = path
    },
    suspend,
    close,
  }
}

export function probeBrowserForwardSocket(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ path: socketPath })
    const finish = (ready: boolean): void => {
      socket.destroy()
      resolve(ready)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(200, () => finish(false))
  })
}
