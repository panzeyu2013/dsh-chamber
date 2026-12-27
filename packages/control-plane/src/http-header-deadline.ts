import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'

/** Each socket has one owner until close, protocol upgrade, or server teardown.
 * A pipelined response must never arm a timer for the upgraded protocol. */
export function trackHeaderDeadlines(server: Server, deadlineMs: number) {
  type Connection = { active: number; timer?: ReturnType<typeof setTimeout> | undefined }
  const connections = new Map<Socket, Connection>()
  function release(socket: Socket) {
    const state = connections.get(socket)
    if (!state) return
    connections.delete(socket)
    clearTimeout(state.timer)
  }
  function arm(socket: Socket, state: Connection) {
    if (socket.destroyed || state.active || connections.get(socket) !== state) return
    state.timer = setTimeout(() => {
      release(socket)
      if (!socket.destroyed) socket.destroy()
    }, deadlineMs)
    state.timer.unref?.()
  }
  function onConnection(socket: Socket) {
    const state: Connection = { active: 0 }
    connections.set(socket, state)
    socket.once('close', () => release(socket))
    arm(socket, state)
  }
  function trackRequest(req: IncomingMessage, res: ServerResponse) {
    const socket = req.socket
    const state = connections.get(socket)
    if (!state) return
    clearTimeout(state.timer)
    state.timer = undefined
    state.active++
    const finish = () => {
      res.off('close', onClose)
      state.active--
      arm(socket, state)
    }
    const onClose = () => {
      res.off('finish', finish)
      state.active--
    }
    // An earlier listener may already have sent a synchronous response.
    if (res.writableEnded) finish()
    else {
      res.once('finish', finish)
      res.once('close', onClose)
    }
  }
  const onUpgrade = (_req: IncomingMessage, socket: import('node:stream').Duplex) => release(socket as Socket)
  server.on('connection', onConnection)
  server.on('request', trackRequest)
  server.on('checkContinue', trackRequest)
  server.on('upgrade', onUpgrade)
  return () => {
    server.off('connection', onConnection)
    server.off('request', trackRequest)
    server.off('checkContinue', trackRequest)
    server.off('upgrade', onUpgrade)
    for (const socket of connections.keys()) release(socket)
  }
}
