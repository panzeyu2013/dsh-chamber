/**
 * `--live` acceptance: read-only probes against a RUNNING dsh-chamber.
 *
 * Works against the packaged app (no CDP, no dev instance) and against a dev
 * control plane: it only issues GET/HEAD and performs raw HTTP upgrade handshakes.
 * It never POSTs/PATCHes/DELETEs, so it is safe on a
 * live install with real sessions.
 */
import { request as httpRequest } from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  browserFrameCspVerdict, createRecorder, deriveSourceIds, hasSecurityHeaders,
  isHonestError, isInstanceIndex, isShellIndex, isWriterQuiescent, leakedFileContent, parseBaseHref,
  previewFrameSourceFromShell,
  parseInstanceAssets, parsePluginLoaderUrls, parseShellAssets, renderMarkdown, resolveDeclaredUrl,
  safeJson, summarizeNetFailures, writerEvidence,
} from './checks.mjs'

/** Raw request target (fetch normalizes; the origin-form fence must see the raw one). */
function rawRequest(origin, target, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(origin)
    const request = httpRequest({ host: url.hostname, port: url.port, path: target, method, headers }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }))
    })
    request.on('error', reject)
    request.end()
  })
}

/**
 * Raw WebSocket upgrade: the acceptance question is the HTTP answer (403 fence /
 * 101 accepted), not a working socket — so a raw handshake needs no WS client and
 * can carry a hostile Origin header, which the standard WebSocket constructor
 * cannot.
 */
function probeUpgrade(origin, target, originHeader) {
  return new Promise(resolve => {
    const url = new URL(origin)
    // A well-formed 16-byte key: a malformed one is answered 502 by the upstream
    // leg, which would look like a proxy failure instead of the fence under test.
    const key = randomBytes(16).toString('base64')
    const request = httpRequest({
      host: url.hostname,
      port: url.port,
      path: target,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': key,
        ...(originHeader === undefined ? {} : { origin: originHeader }),
      },
    })
    const done = outcome => { try { request.destroy() } catch { /* already gone */ } resolve(outcome) }
    request.on('upgrade', response => done({ status: 101, body: '' }))
    request.on('response', response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.on('end', () => done({ status: response.statusCode, body: body.slice(0, 200) }))
    })
    request.on('error', error => done({ status: 0, body: String(error?.message ?? error) }))
    request.end()
  })
}

/** Desktop connection registry path per platform (Electron userData convention). */
export function registryPath(env = process.env, home = homedir()) {
  const appDir = '@dsh-chamber/desktop'
  if (process.platform === 'darwin') return path.join(home, 'Library/Application Support', appDir, 'ssh-instances.json')
  if (process.platform === 'win32') return path.join(env.APPDATA ?? path.join(home, 'AppData/Roaming'), appDir, 'ssh-instances.json')
  return path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), appDir, 'ssh-instances.json')
}

/** Read ONLY ids/kinds from the registry — credentials and hosts never enter a report. */
export function configuredSourceIds(file = registryPath()) {
  if (!existsSync(file)) return []
  try { return deriveSourceIds(JSON.parse(readFileSync(file, 'utf8'))) } catch { return [] }
}

/**
 * The registry file one `--live` run reads: an explicit `--registry` wins,
 * otherwise the platform's Electron userData convention. The override exists
 * because `--plane` may point at an instance whose registry is NOT that file
 * (the toolbox's own `--dev` instance, a packaged payload under test): the MX
 * sweep would then report the registry's sources as unavailable on a plane that
 * never had them. Exported and pure so the rule is a lockable unit
 * (probe.test.mjs) rather than a claim in the CLI help.
 * @param {{ registryFile?: string, env?: NodeJS.ProcessEnv, home?: string }} [input] - resolution inputs.
 * @returns {string} the registry file to read.
 */
export function resolveRegistryFile({ registryFile, env = process.env, home = homedir() } = {}) {
  return typeof registryFile === 'string' && registryFile !== '' ? registryFile : registryPath(env, home)
}

async function get(origin, target, init) {
  const response = await fetch(`${origin}${target}`, { redirect: 'manual', ...init })
  const body = await response.text()
  return { status: response.status, headers: Object.fromEntries(response.headers), body }
}

/**
 * Headers that mark a GET as a document navigation. The control-plane SPA
 * fallback (design 04 §5) only answers unknown paths with the shell HTML for
 * document navigations — `Sec-Fetch-Dest` document/iframe/frame/embed/object,
 * or `Accept` containing text/html when that header is absent. A plain
 * fetch() sends the Accept wildcard (and no Sec-Fetch-Dest), so the deep-path
 * probe must opt in explicitly or it reads the 404 JSON meant for
 * non-navigation callers (SH-5's old failure mode).
 */
export const SHELL_DOCUMENT_HEADERS = Object.freeze({ accept: 'text/html' })

/**
 * Run every live probe.
 * @param opts.planeOrigin control-plane origin (default http://127.0.0.1:17500)
 * @param opts.instanceOrigin the managed dsh instance port (optional, for the credential fence)
 * @param opts.sourceIds remote source ids; defaults to the desktop registry
 * @param opts.registryFile registry file to read when sourceIds is absent (default: the Electron
 *   userData convention — pass the probed instance's own file when --plane is not that instance)
 * @param opts.outDir artifact directory (default .tmp/gui-acceptance)
 * @param opts.requireEmbed (`--require-embed`) is accepted for CLI compatibility only. The
 *   `--live` probe's single embed-related leg is SH-7, and v3 SH-7 always decides PASS/FAIL
 *   (short `frame-src blob:` PASS, any extended source set FAIL) — there is no INFO verdict
 *   left for the flag to relabel (design 28 §5「CSP」v3).
 */
export async function runLiveAcceptance({
  planeOrigin = 'http://127.0.0.1:17500',
  instanceOrigin = 'http://127.0.0.1:17510',
  sourceIds,
  registryFile,
  outDir = '.tmp/gui-acceptance',
  localInstanceId = 'local',
  requireEmbed = false,
} = {}) {
  const rec = createRecorder()
  mkdirSync(outDir, { recursive: true })
  const artifacts = path.join(outDir, 'artifacts')
  mkdirSync(artifacts, { recursive: true })

  // ------------------------------------------------------------------ control plane
  const health = await get(planeOrigin, '/health')
  const healthJson = safeJson(health.body)
  rec.add('CP-1', 'GET /health 存活探针', health.status === 200 && healthJson !== null,
    `status=${health.status} body=${health.body.slice(0, 160)}`)
  const ready = healthJson?.dsh?.status === 'ready'

  const head = await rawRequest(planeOrigin, '/health', { method: 'HEAD' })
  rec.add('CP-2', 'HEAD /health（HEAD 孪生）', head.status === 200, `status=${head.status}`)

  const connections = await get(planeOrigin, '/api/connections')
  const row = safeJson(connections.body)?.connection
  rec.add('CP-3', 'GET /api/connections → 本地连接行', connections.status === 200 && row !== undefined,
    `status=${connections.status} row=${JSON.stringify(row)}`)

  const writers = await get(planeOrigin, '/api/connections/local/writers')
  if (writers.status === 404) {
    // A packaged build without this route legitimately
    // answers 404 — record the fact instead of failing that build.
    rec.add('CP-4', '写者静默诊断路由（该构建无此路由）', null, `status=404 body=${writers.body.slice(0, 120)}`)
  } else {
    rec.add('CP-4', '写者静默诊断：无未证实写者', writers.status === 200 && isWriterQuiescent(writers.body),
      `status=${writers.status} ${writerEvidence(writers.body)}`)
  }

  const logs = await get(planeOrigin, '/api/host/logs?limit=5')
  const entries = safeJson(logs.body)
  const logRows = Array.isArray(entries) ? entries : entries?.entries ?? entries?.lines
  const logsOk = logs.status === 200 && Array.isArray(logRows) && logRows.length > 0
  if (ready) {
    rec.add('CP-5', 'GET /api/host/logs 可读', logsOk, `status=${logs.status} entries=${Array.isArray(logRows) ? logRows.length : 'n/a'}`)
  } else {
    rec.add('CP-5', 'GET /api/host/logs 可读（实例未就绪，跳过）', null,
      `status=${logs.status} body=${logs.body.slice(0, 120)}`)
  }

  const hostile = await get(planeOrigin, '/api/connections', { headers: { origin: 'https://evil.example' } })
  rec.add('CP-7', '敌意 Origin 被拒（403 origin_forbidden）',
    hostile.status === 403 && hostile.body.includes('origin_forbidden'), `status=${hostile.status} body=${hostile.body.slice(0, 120)}`)

  const ownOrigin = await get(planeOrigin, '/api/connections', { headers: { origin: planeOrigin } })
  rec.add('CP-8', '自身 Origin 放行', ownOrigin.status === 200, `status=${ownOrigin.status}`)

  const badTarget = await rawRequest(planeOrigin, '//etc/passwd')
  rec.add('CP-9', '非 origin-form 目标被拒', badTarget.status === 400 && !leakedFileContent(badTarget.body),
    `status=${badTarget.status} body=${badTarget.body.slice(0, 120)}`)

  const backslash = await rawRequest(planeOrigin, '/api/connections\\..\\etc')
  rec.add('CP-10', '反斜杠目标被拒', backslash.status === 400 || backslash.status === 404, `status=${backslash.status}`)

  // ------------------------------------------------------------------ static shell
  const shell = await get(planeOrigin, '/')
  const shellAssets = parseShellAssets(shell.body)
  rec.add('SH-1', '壳 index.html 服务', isShellIndex(shell.status, shell.body), `status=${shell.status} bytes=${shell.body.length} assets=${shellAssets.length}`)
  rec.add('SH-2', '壳安全响应头（design 04 §4.3）', hasSecurityHeaders(shell.headers),
    `csp=${(shell.headers['content-security-policy'] ?? '').slice(0, 70)}… xfo=${shell.headers['x-frame-options']}`)

  const shellAssetResults = []
  for (const asset of shellAssets) {
    const probe = await get(planeOrigin, asset)
    shellAssetResults.push(`${asset}→${probe.status}`)
  }
  rec.add('SH-3', '壳声明资源全部 200', shellAssetResults.length > 0 && shellAssetResults.every(item => item.endsWith('→200')),
    shellAssetResults.join(' '))

  const missing = await get(planeOrigin, `/assets/missing-${Date.now()}.js`)
  rec.add('SH-4', '缺失资源 404 JSON', missing.status === 404 && missing.body.includes('not_found'), `status=${missing.status}`)

  const deepPath = await get(planeOrigin, '/settings/connections', { headers: SHELL_DOCUMENT_HEADERS })
  rec.add('SH-5', '深路径回落壳（SPA）', isShellIndex(deepPath.status, deepPath.body), `status=${deepPath.status} bytes=${deepPath.body.length}`)

  const traversalEncoded = await rawRequest(planeOrigin, '/assets/%2e%2e%2f%2e%2e%2fetc%2fpasswd')
  const traversalRaw = await rawRequest(planeOrigin, '/assets/../../../../etc/passwd')
  rec.add('SH-6', '静态路径穿越围栏',
    !leakedFileContent(traversalEncoded.body) && !leakedFileContent(traversalRaw.body),
    `encoded=${traversalEncoded.status} raw=${traversalRaw.status}`)

  // v3 CSP contract (design 28 §5「CSP」, design 09 §4): base frame-src is
  // `blob:`. A shell that advertises the fixed HTML preview carrier (the meta
  // injected into its document) must append exactly THIS request origin's
  // preview URL. The expected path is the wire constant; the meta is only the
  // carrier-enabled marker and its path must equal that constant. The plane
  // origin is the Host this probe used, so a bind-host-derived source (the
  // packaged localhost/127 regression) turns SH-7 red here. SH-2 only checks
  // default-src 'self', so a widening/narrowing would not turn it red — this
  // leg is why SH-7 exists. SH-7 is decided (PASS/FAIL), so --require-embed (a
  // no-op for --live in v3) is not applied here.
  const preview = previewFrameSourceFromShell(shell.body, planeOrigin)
  const frameContract = browserFrameCspVerdict(shell.headers['content-security-policy'], preview.expectedPreviewUrl, preview.metaPath)
  rec.add('SH-7', '壳 CSP frame-src 合同（blob: 或 blob:+本页 origin 精确预览源）', frameContract.ok, frameContract.evidence)

  // ---------------------------------------------------------------- instance proxy
  // Every /api/i/* and /api/host/logs probe needs a READY managed instance: while
  // it is starting (or stopped) the control plane answers 503 by design
  // (design 18 §3.4 quarantine), which is an environment fact, not an acceptance
  // failure. Control-plane and static-shell checks above are unaffected.
  if (!ready) {
    rec.add('IP-0', '实例就绪前提（其余实例面检查转为 INFO）', null,
      `dsh.status=${healthJson?.dsh?.status ?? 'unknown'}（design 18 §3.4 隔离期 503 属预期）`)
  }
  const instanceCheck = (id, title, ok, evidence) => {
    if (ready) return rec.add(id, title, ok, evidence)
    return rec.add(id, `${title}（实例未就绪，跳过）`, null, evidence)
  }

  const base = `/api/i/${localInstanceId}`
  const instance = await get(planeOrigin, `${base}/`)
  writeFileSync(path.join(artifacts, `${localInstanceId}.html`), instance.body)
  instanceCheck('IP-1', '实例反代根返回 dsh 前端', isInstanceIndex(instance.status, instance.body),
    `status=${instance.status} bytes=${instance.body.length}`)

  // Declared urls resolve the way the browser resolves them: the instance page's own
  // <base href> against the document url, then each url against that base. The
  // pinned base is "./", so a document-relative declaration stays under the instance
  // prefix while a root-absolute one goes to the origin root — concatenating the
  // prefix onto both would probe the relative resource for either form.
  const documentUrl = `${planeOrigin}${base}/`
  const baseHref = parseBaseHref(instance.body)
  const resolveDeclared = url => resolveDeclaredUrl(url, { documentUrl, baseHref })

  const instanceAssets = parseInstanceAssets(instance.body).slice(0, 4)
  const instanceAssetResults = []
  for (const asset of instanceAssets) {
    const target = resolveDeclared(asset)
    const probe = target === null ? { status: 'unresolved' } : await get(planeOrigin, target)
    instanceAssetResults.push(`${asset}→${probe.status}`)
  }
  instanceCheck('IP-2', '实例资源经 /api/i/<id> 反代', instanceAssets.length > 0 && instanceAssetResults.every(item => item.endsWith('→200')),
    instanceAssetResults.join(' ') || '（实例文档未取得，无声明资源可探）')

  const pluginUrls = parsePluginLoaderUrls(instance.body).slice(0, 3)
  const pluginResults = []
  for (const url of pluginUrls) {
    const target = resolveDeclared(url)
    if (target === null) {
      pluginResults.push(`unresolved ${url.slice(0, 60)}…`)
      continue
    }
    const probe = await get(planeOrigin, target)
    pluginResults.push(`${probe.status} ${target.slice(0, 60)}…(${probe.body.length}B)`)
  }
  instanceCheck('IP-3', '多入口插件包按声明 URL 可取（含 rev）',
    pluginUrls.length > 0 && pluginResults.every(item => item.startsWith('200')), pluginResults.join(' | ') || '（无声明插件 URL）')

  const unknown = await get(planeOrigin, `/api/i/nonexistent-${Date.now()}/`)
  rec.add('IP-4', '未知实例诚实报错', isHonestError(unknown.status, unknown.body, 'instance_not_found'),
    `status=${unknown.status} body=${unknown.body.slice(0, 140)}`)

  const proxyTraversal = await rawRequest(planeOrigin, `${base}/%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd`)
  rec.add('IP-5', '实例代理路径穿越围栏', !leakedFileContent(proxyTraversal.body), `status=${proxyTraversal.status}`)

  const hostileUpgrade = await probeUpgrade(planeOrigin, `${base}/api/remote.mux`, 'https://evil.example')
  rec.add('IP-6', '升级请求敌意 Origin 被拒', hostileUpgrade.status === 403, JSON.stringify(hostileUpgrade).slice(0, 200))

  const ownUpgrade = await probeUpgrade(planeOrigin, `${base}/api/remote.mux`, planeOrigin)
  instanceCheck('IP-7', '升级请求自身 Origin 被接受（101）', ownUpgrade.status === 101, `status=${ownUpgrade.status}`)

  // ------------------------------------------------------------------ remote sources
  const sources = sourceIds ?? configuredSourceIds(resolveRegistryFile({ registryFile }))
  rec.add('MX-1', '桌面注册表中的来源（只读 id/kind）', null,
    sources.length === 0 ? '未读到注册表（可用 --sources 显式给出）' : `count=${sources.length} ids=${sources.join(',')}`)

  if (sources.length > 0) {
    const ready = []
    const unavailable = []
    for (const sourceId of sources) {
      const probe = await get(planeOrigin, `/api/i/${sourceId}/`)
      if (isInstanceIndex(probe.status, probe.body)) {
        const asset = parseInstanceAssets(probe.body)[0]
        const assetTarget = asset === undefined ? null : resolveDeclaredUrl(asset, {
          documentUrl: `${planeOrigin}/api/i/${sourceId}/`,
          baseHref: parseBaseHref(probe.body),
        })
        if (asset === undefined) ready.push(`${sourceId}(asset=n/a)`)
        else if (assetTarget === null) ready.push(`${sourceId}(asset=unresolved)`)
        else ready.push(`${sourceId}(asset=${(await get(planeOrigin, assetTarget)).status})`)
      } else {
        unavailable.push(`${sourceId}:${probe.status}${probe.body.includes('instance_unavailable') ? '(instance_unavailable)' : ''}`)
      }
    }
    rec.add('MX-2', '每个来源经同源前缀返回自己的前端', ready.length > 0 && ready.length + unavailable.length === sources.length,
      `ready=${ready.length} unavailable=${unavailable.length} :: ${[...ready, ...unavailable].join(' | ').slice(0, 700)}`)
  }

  // ------------------------------------------------------------- instance credential fence
  if (instanceOrigin !== '' && instanceOrigin !== planeOrigin) {
    const direct = await get(instanceOrigin, '/')
    rec.add('IN-1', '实例端口无凭据直连被拒（401）', direct.status === 401, `status=${direct.status} body=${direct.body.slice(0, 100)}`)
  }

  // ------------------------------------------------------------------------- report
  const results = rec.results
  const counts = { passed: rec.passed, failed: rec.failed }
  const report = renderMarkdown({
    title: 'GUI 验收（--live：运行中应用只读探测）',
    meta: { 控制面: planeOrigin, 本地实例: instanceOrigin, 时间: new Date().toISOString() },
    results,
  })
  const reportPath = path.join(outDir, 'gui-live-report.md')
  writeFileSync(reportPath, report)
  writeFileSync(path.join(outDir, 'gui-live-report.json'), JSON.stringify({ meta: { planeOrigin, instanceOrigin, sources }, results }, null, 2))
  console.log(`\n=== --live: ${counts.passed} pass / ${counts.failed} fail / ${results.length} checks ===\nreport: ${reportPath}`)
  return { results, reportPath, passed: counts.passed, failed: counts.failed }
}

export { summarizeNetFailures }
