import { randomUUID } from 'node:crypto'

/** Short enough for Darwin sockaddr_un, unique to one supervised launch. */
export function browserForwardSocketPath(): string {
  return '/tmp/dsh-br-' + randomUUID().replaceAll('-', '') + '/ssh.sock'
}

/**
 * Run in a dedicated process group with a pipe from the sidecar as stdin.
 * EOF also arrives after SIGKILL. The helper owns the directory from creation
 * to exit and signals only its own group, with no PID lookup or crash ledger.
 * Run using the sidecar's Node binary, without a shell or an extra bundle file.
 */
export const BROWSER_FORWARD_SUPERVISOR = `'use strict'
const { spawn } = require('node:child_process')
const { mkdirSync, rmSync } = require('node:fs')
const [dir, ...args] = process.argv.slice(1)
let stopping = false
let killTimer
let ownsDirectory = false
function clean() {
  if (!ownsDirectory) return
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}
function stop() {
  if (stopping) return
  stopping = true
  killTimer = setTimeout(() => {
    clean()
    process.kill(-process.pid, 'SIGKILL')
  }, 1000)
  process.kill(-process.pid, 'SIGTERM')
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
process.stdin.once('end', stop)
process.stdin.once('error', stop)
process.stdin.resume()
try {
  mkdirSync(dir, { mode: 0o700 })
  ownsDirectory = true
  const ssh = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'inherit'] })
  ssh.once('error', () => finish(1))
  ssh.once('exit', code => finish(code ?? 1))
} catch {
  finish(1)
}
function finish(code) {
  clearTimeout(killTimer)
  clean()
  process.exit(code)
}
`
