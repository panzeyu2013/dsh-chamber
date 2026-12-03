import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createRemoteForwardService } from '../../remote-forward-service.ts'
import type { ShellIpcCtx } from '../../shell-ipc-ctx.ts'
import type { TransportInstanceSpec } from '../../transport-provider.ts'

export const fingerprint = 'browser-fixture-fingerprint'
export const sourceIds = ['dsh-first', 'gateway-second'] as const

const specs: TransportInstanceSpec[] = [
  {
    id: 'first', label: 'First', host: 'first.fixture.invalid', kind: 'dsh',
    transport: 'ssh', user: null, sshPort: null, remotePort: 17520,
    remoteDshHome: null, serviceName: null, insecureHttp: false,
  },
  {
    id: 'second', label: 'Second', host: 'second.fixture.invalid', kind: 'gateway',
    transport: 'ssh', user: null, sshPort: null, remotePort: 17521,
    remoteDshHome: null, serviceName: null, insecureHttp: false,
  },
]

export function makeBrowserFixture(directory: string) {
  const memory = () => {
    let value: string | null = null
    return { read: async () => value, write: async (text: string) => { value = text } }
  }
  const ctx = {
    deps: {
      ctx: {
        hostFacts: { flavor: 'swift' },
        localDshHome: join(directory, 'state', 'dsh-home'),
        transportManager: { listInstances: () => specs },
      },
      edges: { showMessage: async () => 0, openExternal: async () => {} },
    },
    matchesNotificationSource: (id: string, proof: string) =>
      sourceIds.some(source => source === id) && proof === fingerprint,
  } as unknown as ShellIpcCtx
  let namespace = 0
  return createRemoteForwardService(ctx, {
    storage: { namespace: memory(), ledger: memory() },
    reapOnStart: false,
    mintNamespace: () => namespace++,
    spawnWindowMs: 0,
    probeIntervalMs: 15,
    probeTimeoutMs: 5000,
    authLease: () => ({
      env: {
        PATH: [directory, dirname(process.execPath), process.env.PATH ?? ''].join(':'),
        BROWSER_FORWARD_FIXTURE: directory,
      },
      release: () => {},
    }),
  })
}

/** A synthetic SSH child with the real private Unix listener life cycle. */
export async function writeSshFixture(directory: string): Promise<void> {
  await writeFile(join(directory, 'ssh'), `#!/usr/bin/env node
const { existsSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const args = process.argv.slice(2)
const [socketPath, targetHost, targetPort] = args[args.indexOf('-L') + 1].split(':')
const host = args.at(-1)
const dir = process.env.BROWSER_FORWARD_FIXTURE
if (targetHost !== '127.0.0.1' || !socketPath.startsWith('/tmp/dsh-br-')) process.exit(1)
if (existsSync(join(dir, 'ignore-term'))) process.on('SIGTERM', () => {})
writeFileSync(join(dir, host + '.json'), JSON.stringify({ pid: process.pid, socketPath }))
const server = createServer((req, res) => res.end(host + ':' + targetPort + req.url))
const waiting = setInterval(() => {
  if (existsSync(join(dir, 'hold-ssh'))) return
  clearInterval(waiting)
  server.listen(socketPath)
}, 10)
`, { mode: 0o700 })
}

export async function readSshFixture(directory: string, host: string): Promise<{ pid: number; socketPath: string }> {
  return JSON.parse(await readFile(join(directory, host + '.json'), 'utf8'))
}

if (process.argv[2] === '--run-browser-fixture') {
  const directory = process.argv[3]
  const port = Number(process.argv[4])
  const service = makeBrowserFixture(directory)
  const result = await service.request({ sourceId: sourceIds[0], sourceFingerprint: fingerprint, port })
  process.send?.(result)
}
