// Loopback TCP link for disposable test sources. Rates apply to socket bytes.
import { createConnection, createServer } from 'node:net'

const [destinationPort, listenPort, delayMs, downKiBps, upKiBps] = process.argv.slice(2).map(Number)
if (process.argv.length !== 7 || ![destinationPort, listenPort, delayMs, downKiBps, upKiBps]
  .every(value => Number.isSafeInteger(value) && value >= 0)
  || destinationPort === 0 || destinationPort > 65535 || listenPort > 65535
  || delayMs > 2_147_483_647) {
  console.error('usage: node shape-link.mjs <destination-port> <listen-port> <one-way-ms> <down-KiB/s> <up-KiB/s>')
  process.exit(2)
}

if (destinationPort === listenPort) {
  console.error('the proxy listen port must differ from the destination port')
  process.exit(2)
}

function relay(sender, receiver, bytesPerMs) {
  if (delayMs === 0 && bytesPerMs === 0) {
    sender.pipe(receiver)
    return () => sender.unpipe(receiver)
  }
  const queue = []
  let queuedBytes = 0
  let nextSendAt = 0
  let ended = false
  let waitingForDrain = false
  let stopped = false
  let timer

  function flush() {
    if (stopped || waitingForDrain || timer !== undefined) return
    while (queue.length > 0) {
      const { chunk, dueAt } = queue[0]
      const now = performance.now()
      const waitMs = Math.max(dueAt, nextSendAt) - now
      if (waitMs > 0) {
        timer = setTimeout(() => {
          timer = undefined
          flush()
        }, waitMs)
        return
      }
      queue.shift()
      queuedBytes -= chunk.length
      nextSendAt = bytesPerMs > 0 ? now + chunk.length / bytesPerMs : now
      waitingForDrain = !receiver.write(chunk)
      if (!ended && queuedBytes < 96 * 1024 && sender.isPaused()) sender.resume()
      if (waitingForDrain) return
    }
    if (ended) receiver.end()
  }

  sender.on('data', buffer => {
    const dueAt = performance.now() + delayMs
    const chunkBytes = bytesPerMs > 0 ? 4096 : buffer.length
    for (let offset = 0; offset < buffer.length; offset += chunkBytes) {
      queue.push({ dueAt, chunk: buffer.subarray(offset, offset + chunkBytes) })
    }
    queuedBytes += buffer.length
    if (queuedBytes >= 128 * 1024) sender.pause()
    flush()
  })
  sender.once('end', () => {
    ended = true
    flush()
  })
  receiver.on('drain', () => {
    waitingForDrain = false
    flush()
  })
  return () => {
    stopped = true
    clearTimeout(timer)
    queue.length = 0
  }
}

const server = createServer({ allowHalfOpen: true }, client => {
  const upstream = createConnection({ host: '127.0.0.1', port: destinationPort, allowHalfOpen: true })
  client.setNoDelay(true)
  upstream.setNoDelay(true)
  const stopUp = relay(client, upstream, upKiBps * 1024 / 1000)
  const stopDown = relay(upstream, client, downKiBps * 1024 / 1000)
  function abort() {
    stopUp()
    stopDown()
    client.destroy()
    upstream.destroy()
  }
  for (const socket of [client, upstream]) {
    socket.once('error', abort)
    socket.once('close', () => {
      // The opposite socket can still be delivering the queued tail after a clean FIN.
      if (!socket.readableEnded || !socket.writableFinished) abort()
    })
  }
})

server.listen(listenPort, '127.0.0.1', () => {
  const port = server.address().port
  if (port === destinationPort) {
    console.error('the proxy listen port must differ from the destination port')
    server.close()
    process.exitCode = 2
    return
  }
  console.log(JSON.stringify({
    port, destinationPort, addedRttMs: delayMs * 2, downKiBps, upKiBps,
  }))
})
