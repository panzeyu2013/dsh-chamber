/**
 * node:test for the alpha.4 http-bridge bodyless GET/HEAD fix (design 14 §D4).
 *
 * alpha.4 changed `bridge()` so a streaming route only attaches a WHATWG
 * request body when the method is neither GET nor HEAD: `new Request(url,
 * { ..., body: Readable.toWeb(req) })` throws for GET/HEAD, so a file/stream
 * download route answered with 500 instead of the response. The regression is
 * observable at the bridge seam, so these cases exercise the real bridge over
 * fake node:http request/response objects: every method must reach the route
 * with `body === null`, and HEAD must produce no response body.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { bridge } from '../../src/http-bridge.ts'

/** One node:http request face: bodyless readable plus the url/method/headers bridge reads. */
function fakeRequest(method: string): never {
  const request = Readable.from([]) as unknown as Record<string, unknown> & Readable
  request.url = '/api/file/stream'
  request.method = method
  request.headers = {}
  return request as never
}

/** One node:http response face: writeHead/write/end + the close/drain emitter bridge listens on. */
function fakeResponse(chunks: Buffer[]): { readonly response: never; readonly writableEnded: () => boolean } {
  const emitter = new EventEmitter() as EventEmitter & Record<string, unknown>
  emitter.writableEnded = false
  emitter.destroyed = false
  emitter.writeHead = function writeHead(): EventEmitter { return this as unknown as EventEmitter }
  emitter.write = function write(chunk: Uint8Array): boolean {
    chunks.push(Buffer.from(chunk))
    return true
  }
  emitter.end = function end(): EventEmitter {
    this.writableEnded = true
    return this as unknown as EventEmitter
  }
  return { response: emitter as never, writableEnded: () => emitter.writableEnded === true }
}

for (const method of ['GET', 'HEAD', 'get']) {
  test(`http-bridge: ${method} on a streaming route reaches the handler bodyless`, async () => {
    const upper = method.toUpperCase()
    const chunks: Buffer[] = []
    const { response, writableEnded } = fakeResponse(chunks)
    await bridge(fakeRequest(method), response, {
      requestBodyMode: () => 'streaming' as const,
      fetch: async (request: Request): Promise<Response> => {
        assert.equal(request.method, upper, `${method} must keep its HTTP method`);
        assert.equal(request.body, null, `${method} must reach the route without a request body`);
        assert.equal(request.headers.get('content-length'), null);
        return new Response(upper === 'HEAD' ? null : 'ok')
      },
    } as never, {} as never)
    assert.equal(writableEnded(), true, 'the bridge ends the response')
    if (upper === 'HEAD') assert.deepEqual(chunks, [], 'HEAD must not write a response body')
    else assert.equal(Buffer.concat(chunks).toString(), 'ok', 'GET keeps its response body')
  })
}
