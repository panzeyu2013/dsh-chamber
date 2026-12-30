/**
 * alpha.1 session-status consumer lock (design 06 §4.1; the "unread/failed UI" line):
 * the side panel's inject/read face, the page-level reading seat, the page-level unary
 * mark, the failure PRESENTATION overlay, the drag payload, and the E-decision default
 * for the two trailing holes.
 *
 * Each arm pins a SILENT failure mode:
 * 1. INJECT/FACE — the associated service key `uiSession:sessionStatus` is only resolvable
 *    when that exact name is injected (cordis throws on an un-injected associated get), and the
 *    producer must read the alpha.1 fields (`completionFailed`, `readingReady`, `mark`)
 *    without the old inline cast. Missing either = the whole sidebar shell fails to mount.
 * 2. SEAT — a row is rendered by every shell, but a mark is per-instance: the seat's
 *    readiness must gate the menu, and teardown must retire it (or a remount inherits a
 *    stale readiness).
 * 3. MARK — the wire action direction and the Host clamp (read = MAX_SAFE_INTEGER, the
 *    Host clamps to its completedTurn) and the page-level endpoint.
 * 4. FAILED — the official `completionFailed` bit is the SEVENTH
 *    `projectRuntimeFacts` argument and writes a sparse typed row field; the red-dot /
 *    failed-label presentation reads it, and the design 14 §D4 red line holds (the
 *    notification edge never reads the failure bit).
 * 5. DRAG — the row carries `application/x-dsh-session`, the exact MIME the covered
 *    ui-subagent drop zone reads (pinned against the vendor source).
 * 6. The alpha.1 trailing holes stay declared upstream (vendor pin lock below); the
 *    E-decision arm lives in n-ctx-ack.test.ts.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { failedFactOf } from '../../src/client/session-fact-failed.ts'
import { publishReadingSeat, readingReadyOf, readingSeatOf, subscribeReadingSeats } from '../../src/client/reading-seat.ts'
import { SESSION_STATUS_MARK_ENDPOINT, sessionStatusMarkAction } from '../../src/client/session-status-marks.ts'

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8')
const INDEX = stripComments(read('../../src/client/index.ts'))
const ROWS = stripComments(read('../../src/client/ServerSectionRows.tsx'))
const STATE = stripComments(read('../../src/client/server-section-session-state.tsx'))
const FACE = stripComments(read('../../src/client/session-status-face.ts'))
const LOCALES = read('../../src/client/locales.ts')
const VENDOR_SIDEBAR = fileURLToPath(new URL(
  '../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-sidebar/src/client/', import.meta.url))
const VENDOR_SESSION_STATUS = fileURLToPath(new URL(
  '../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-session-status/src/', import.meta.url))
const MISSING = !existsSync(VENDOR_SIDEBAR + 'contract/slots.ts') || !existsSync(VENDOR_SESSION_STATUS + 'client/status.ts')
const OPT_OUT = process.env.DSH_CHAMBER_VENDOR_ABSENT === 'skip'

const seeIt = (name: string, body: () => void): void => {
  test(name, { skip: MISSING && OPT_OUT ? 'vendor tree absent; explicit DSH_CHAMBER_VENDOR_ABSENT=skip' : false }, () => {
    if (MISSING) {
      assert.fail('vendor/harness-packages is not materialized; this lock must stay loud '
        + '(explicit DSH_CHAMBER_VENDOR_ABSENT=skip is the only skip)')
    }
    body()
  })
}

test('the shell injects the associated session-status service and reads it through the face (no cast)', () => {
  assert.match(INDEX, /export const inject = \[[\s\S]*?'uiSession:sessionStatus',[\s\S]*?\]/u,
    'the associated service key must be injected with the colon form — an un-injected associated get throws in cordis')
  assert.match(INDEX, /'uiSession', 'uiSession:sessionStatus',/u, 'the parent service stays injected beside the associated one')
  assert.match(INDEX, /const sessionStatus: SessionStatusFace = ctx\.uiSession\.sessionStatus/u,
    'the producer reads the associated member through the documented `ctx.uiSession.sessionStatus` property access (no inline cast)')
  assert.match(INDEX, /completionFailed === true/u, 'the producer reads the alpha.1 failure bit')
  assert.match(INDEX, /completionUnread === true/u, 'the completion bit stays the runtime channel source')
  assert.match(INDEX,
    /projectRuntimeFacts\(\s*snapshot, subagentRunning, pendingBySession, runIds, statusRunning,\s*readStatusCompleted\(\), readStatusFailed\(\),\s*\)/u,
    'the official failed bit is the SEVENTH projection argument (formal contract, no overlay cast)')
})

seeIt('the face mirrors the pinned vendor status service', () => {
  const status = readFileSync(VENDOR_SESSION_STATUS + 'client/status.ts', 'utf8')
  for (const field of ['completionUnread', 'completionFailed']) {
    assert.ok(status.includes('readonly ' + field + ':') || status.includes(field + ':'), 'vendor status row has ' + field)
    assert.ok(FACE.includes(field), 'the chamber face documents ' + field)
  }
  assert.match(status, /readonly readingReady: HostObservable<boolean>/u, 'vendor exposes readingReady')
  assert.match(FACE, /readonly readingReady/u, 'the face carries readingReady (the seat gates on it)')
  assert.match(status, /async mark\(sessionId: SessionId, unread: boolean\): Promise<void>/u, 'vendor mark signature')
  assert.match(FACE, /mark\(sessionId: string, unread: boolean\): Promise<void>/u, 'the face carries the same mark shape')
  const vendorIndex = readFileSync(VENDOR_SESSION_STATUS + 'client/index.ts', 'utf8')
  assert.match(vendorIndex, /export const inject = \[.*'uiSession'.*\]/u, 'vendor declares the parent uiSession dependency')
})

test('the reading seat publishes readiness per source and retires on teardown', () => {
  assert.equal(readingReadyOf('nope'), false, 'an unmounted source has no ready seat (menu stays disabled)')
  const retire = publishReadingSeat('src-a', { ready: false })
  assert.equal(readingSeatOf('src-a')?.ready, false)
  assert.equal(readingReadyOf('src-a'), false)
  let notifications = 0
  const off = subscribeReadingSeats(() => { notifications += 1 })
  const retireReady = publishReadingSeat('src-a', { ready: true })
  retire() // the stale publication must NOT retire the newer one
  assert.equal(readingReadyOf('src-a'), true, 'a later publish wins; the retired earlier seat is a no-op')
  assert.ok(notifications >= 1)
  retireReady()
  off()
  assert.equal(readingSeatOf('src-a'), undefined, 'teardown retires the seat')
  assert.equal(readingReadyOf('src-a'), false)
  assert.match(INDEX, /publishReadingSeat\(chamberInstanceId/u, 'the shell publishes its seat')
  assert.match(INDEX, /readingSeatRetire\(\)/u, 'the effect teardown retires the seat')
  assert.match(INDEX, /sessionStatus\.readingReady\.subscribe\(publishSeat\)/u, 'readiness flips re-publish')
})

test('the mark action is the upstream direction with the Host clamp', () => {
  assert.equal(SESSION_STATUS_MARK_ENDPOINT, 'sessionStatus/mark')
  assert.deepEqual(sessionStatusMarkAction(true), { type: 'unread' }, 'unread keeps readTurn and arms manualUnread')
  assert.deepEqual(sessionStatusMarkAction(false), { type: 'read', throughTurn: Number.MAX_SAFE_INTEGER },
    'read uses the clamp: the Host takes min(throughTurn, completedTurn)')
  const source = stripComments(read('../../src/client/session-status-marks.ts'))
  assert.match(source, /callUnary\(/u, 'the page-level unary carrier is the transport (a row may be rendered by a foreign shell)')
  assert.match(source, /\{\s*mutation: true,?\s*\}/u, 'a mark is a write: a lost answer is an unknown mutation, never a safe retry')
})

test('the row menu offers the upstream mark item, gated by the source seat and the unread direction', () => {
  assert.match(ROWS, /id: 'mark',/u, 'the upstream read-state menu id')
  assert.match(ROWS, /label: t\(unread \? 'menu\.markRead' : 'menu\.markUnread'\)/u, 'the label flips with the row bit')
  assert.match(ROWS, /disabled: !readingReady/u, 'reading not ready disables the verb (upstream parity)')
  assert.match(ROWS, /const readingReady = readingReadyOf\(menuServer\.id\)/u)
  assert.match(ROWS, /if \(!archived\)\s+actions\.push\(\{\s*id: 'mark'/u,
    'archived rows offer no reading mark (their reminders are suppressed)')
  assert.match(ROWS, /onMarkSessionRead\(menuServer, menuSession\.id, !unread\)/u,
    'the action carries the DESIRED state (upstream markSession(id, !unread))')
  // 方向读**原始合并位**，绝不读呈现态：运行中的未读行行尾显示运行环（running 压 completed），
  // 但菜单必须仍提供「标为已读」——否则用户无法从菜单清掉那一条未读。
  assert.match(ROWS, /const unread = menuServer\.runtime\?\.sessions\[menuSession\.id\]\?\.completed === true/u,
    'the menu direction reads the raw merged completion bit')
  assert.match(LOCALES, /'menu\.markRead': '标为已读'/u)
  assert.match(LOCALES, /'menu\.markUnread': '标为未读'/u)
  assert.match(LOCALES, /'menu\.markRead': 'Mark as read'/u)
})

test('the failed completion is presentation-only: red dot, failed label, machine attribute', () => {
  assert.match(LOCALES, /'status\.failed': '失败'/u)
  assert.match(LOCALES, /'status\.failed': 'Failed'/u)
  assert.match(STATE, /case 'completed':\s+return t\(failed \? 'status\.failed' : 'status\.completed'\)/u,
    'a presented completion flips its label to Failed')
  assert.match(STATE, /case 'completed':\s+return <span className=\{failed \? cc\.stateFailed : cc\.stateCompleted\}/u,
    'the same slot swaps the dot colour')
  assert.match(STATE, /marker\.state === 'completed' && failedFactOf\(facts\)/u,
    'only an actually PRESENTED completion turns red (pending/subagents/goal gates win)')
  assert.match(ROWS, /data-chamber-session-failed=/u, 'the row exposes the failure fact to machines')
  const css = read('../../src/client/sidebar-chamber.module.css')
  assert.match(css, /\.stateFailed \{[\s\S]{0,160}--dsw-alias-state-error-primary/u,
    'the failed dot uses the error tone, not the completed brand blue')
})

test('failedFactOf is a normal typed field read (no cast) over the client-core row type', () => {
  assert.equal(failedFactOf({ failed: true }), true, 'the sparse true bit presents')
  assert.equal(failedFactOf({ failed: undefined }), false, 'absent = no such fact')
  assert.equal(failedFactOf(undefined), false, 'a row absent from the report takes no fact')
  const source = read('../../src/client/session-fact-failed.ts')
  assert.match(source, /row\?\.failed === true/u, 'the read is the typed row field')
})

test('the notification edge never reads the failure bit (design 14 §D4 red line)', () => {
  const observation = readFileSync(new URL(
    '../../../../packages/renderer/src/completion-observation.ts', import.meta.url), 'utf8')
  assert.equal(/completionFailed|failedFactOf|failed\?:/u.test(observation), false,
    'the notification edge classifies turn/end kinds only; the failure bit is presentation')
})

test('a sidebar session drag also writes the covered drop-zone MIME', () => {
  const drag = read('../../src/client/sidebar-drag.ts')
  assert.match(ROWS, /beginSidebarDrag\(\s*event,\s+\{\s*kind: 'session'/u,
    'session rows use the session drag path')
  assert.match(drag, /setData\('application\/x-dsh-session', drag\.sessionId\)/u,
    'the row carries the shared session-drag type (upstream Rows.tsx contract)')
  assert.match(drag, /transfer\.effectAllowed = drag\.kind === 'session' && drag\.referenceAllowed \? 'copyMove' : 'move'/u,
    'only a source-verified reference is available for copy')
  seeIt('the covered drop zone still reads this exact MIME', () => {
    const drop = readFileSync(fileURLToPath(new URL(
      '../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-subagent/src/client/sidebar-chat/SessionDropZone.tsx',
      import.meta.url,
    )), 'utf8')
    assert.match(drop, /SESSION_DRAG_TYPE: SessionDragType = 'application\/x-dsh-session'/u,
      'the ui-subagent overlay reads application/x-dsh-session; renaming our payload would silently kill the drop')
    const reference = read('../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-reference/src/client/session-drop.ts')
    assert.match(reference, /SESSION_DRAG_TYPE: SessionDragType = 'application\/x-dsh-session'/u)
    assert.match(reference, /sessionId === dragged/u, 'the composer excludes self-references')
    assert.match(reference, /!drops\.editable\(composerId\) \|\| !input\.canInsertReferences\(\)/u,
      'the upstream handler rechecks the input at drop time')
  })
})

seeIt('the optional sidebar entries and document preview are owned by their upstream plugins', () => {
  const upstream = (path: string) => stripComments(read('../../../../vendor/harness-packages/@deepseek-ai/' + path))
  const im = upstream('dsh-client-ui-im-connector/src/client/mount.ts')
  assert.match(im, /PANEL_ID = 'im-bots'/u)
  assert.match(im, /name: 'main', key: PANEL_ID/u)
  assert.match(im, /name: 'sidebar\.panellist', id: PANEL_ID/u)
  const review = upstream('dsh-experimental-client-ui-forge/src/client/review-page/review-mount.ts')
  assert.match(review, /name: 'sidebar\.right\.pane\.tab', key: REVIEW_ID/u)
  assert.match(review, /name: 'sidebar\.right\.pane\.tab\.title', key: REVIEW_ID/u)
  const sidechat = upstream('dsh-client-ui-sidechat/src/client/mount.ts')
  assert.match(sidechat, /name: 'sidebar\.right\.tab\.guide\.entry'/u)
  const workspace = upstream('dsh-client-ui-workspace/src/client/index.ts')
  assert.match(workspace, /'sidebar\.workspaces\.header\.action': \{ kind: 'list', scope: 'root' \}/u)
  const remote = upstream('dsh-client-ui-exec-host/src/client/mount.ts')
  assert.match(remote, /ACTION_ID = 'exec-host\.add'/u)
  assert.match(remote, /name: 'sidebar\.workspaces\.header\.action', id: ACTION_ID/u)
  const worktree = upstream('dsh-client-ui-worktree/src/client/mount.ts')
  assert.match(worktree, /name: 'sidebar\.session\.row\.hover', id: 'worktree-ui\.row'/u)
  assert.match(stripComments(read('../../src/client/SessionHover.tsx')), /renderSessionSeat\('sidebar\.session\.row\.hover', \{ sessionId: session\.id \}\)/u)

  const preview = 'dsh-client-ui-sidebar-documentpreview/src/'
  for (const [kind, slot] of [
    ['pdf', 'sidebar.right.tab.document.action'],
    ['office', 'sidebar.right.tab.document.office.pdf.action'],
  ]) {
    const registrations = upstream(preview + 'client/' + kind + '/index.ts')
    const notice = registrations.split('ctx.slots.register(').find(block => block.includes("name: '" + slot + "'"))
    assert.match(notice ?? '', /\}, PdfPageNoticeAction\)/u, kind + ' keeps the failed-page notice')
  }
  const notice = upstream(preview + 'client/pdf/PageNotice.tsx')
  assert.match(notice, /state\.byTab\[tab\.id\]\?\.failedPages/u)
  assert.match(notice, /failedPages\.length === 0\) return null/u)
  assert.match(upstream(preview + 'index.ts'), /newFilePreview: z\.boolean\(\)\.default\(false\)/u,
    'the config field stays accepted for profile compatibility')
  assert.ok(!existsSync(fileURLToPath(new URL(
    '../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/source/index.ts',
    import.meta.url))), 'the legacy client/source body is removed (newFilePreview no longer selects a body)')
  const body = upstream(preview + 'client/code/CodeBody.tsx')
  assert.match(body, /renderFactorySlot\('code\.viewer'/u, 'code previews always delegate to the code.viewer factory')
  assert.match(upstream(preview + 'client/TextPreview.tsx'), /definition\.id === CODE_BODY_ID/u,
    'ordinary text uses the same code viewer as source files')
  assert.match(body, /const fallback = <p role="alert".*props\.t\('failed'\)/u)
  assert.match(body, /if \(failed\) return fallback/u, 'a load failure is visible')
  assert.match(body, /onLoadFailure,\s*\}, \{ fallback \}\)/u, 'an absent viewer uses the same failure notice')
  assert.doesNotMatch(body, /newFilePreview/u, 'the code body no longer reads the retired newFilePreview switch')
})

seeIt('the trailing factory and pin store match the pinned sidebar', () => {
  const vendorContract = readFileSync(VENDOR_SIDEBAR + 'contract/slots.ts', 'utf8')
  assert.match(vendorContract, /'sidebar\.panel\.trailing': \{/u, 'pinned factory hole (vendor)')
  assert.match(vendorContract, /'sidebar\.panellist\.trailing':/u, 'pinned inline list hole (vendor)')
  assert.match(vendorContract, /SidebarPanelTrailingOwnerProps/u, 'pinned owner props type (vendor)')
  for (const file of ['PanelIcon.tsx', 'panel-pins.ts']) {
    assert.equal(readFileSync(new URL('../../src/client/' + file, import.meta.url), 'utf8'),
      readFileSync(VENDOR_SIDEBAR + file, 'utf8'), file + ' follows its upstream copy')
  }
})
