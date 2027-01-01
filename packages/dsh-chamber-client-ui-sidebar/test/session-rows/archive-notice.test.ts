/**
 * 来源级普通警示模型（design 06 §3.4）：3s TTL（上游 Toast 默认 hold）与断连裁剪
 * （TTL 内重连不得弹回）；hook 的计时与 shell 接线由源码锁承重。模型承载归档行
 * 不可打开、SessionId 复制反馈与 alpha.4 批量归档四态；上游 archived / stoppedAndArchived
 * 两态的就地提示条仍不在此面（design 06 §3.4 的 Rejected alternatives）。
 * 本包测试跑在 plain node 下，模型保持无 React 依赖。
 * Run directly: node test/session-rows/archive-notice.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  noticeLifetime, noticeLocaleKey, retainConnectedNoticeSources, SOURCE_NOTICE_LOCALE_KEYS, SOURCE_NOTICE_TTL_MS,
} from '../../src/client/sidebar-notices-model.ts'

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const HOOK = read('../../src/client/sidebar-root-notices.ts')
const ROOT = read('../../src/client/SidebarRoot.tsx')
const LOCALES = read('../../src/client/locales.ts')

test('the plain warning holds for the upstream Toast default 3s', () => {
  assert.equal(SOURCE_NOTICE_TTL_MS, 3_000)
  assert.equal(noticeLifetime('deletionDeleted'), 3_000)
  assert.equal(noticeLifetime('deletionBusy'), 6_000)
  assert.equal(noticeLifetime('deletionFailed'), 6_000)
})

test('every notice kind maps to its expected key present in the sidebar dictionaries', () => {
  const expected = {
    deletionBusy: 'toast.deletionBusy',
    deletionChanged: 'toast.deletionChanged',
    deletionDeleted: 'toast.deletionDeleted',
    deletionFailed: 'toast.deletionFailed',
    deletionUnknown: 'toast.deletionUnknown',
    archivedNotOpenable: 'toast.archivedNotOpenable',
    sessionIdCopied: 'toast.sessionIdCopied',
    sessionIdCopyFailed: 'toast.sessionIdCopyFailed',
    workspaceSessionsArchived: 'toast.workspaceSessionsArchived',
    workspaceSessionsActive: 'toast.workspaceSessionsActive',
    workspaceSessionsArchiveFailed: 'toast.workspaceSessionsArchiveFailed',
    workspaceSessionsArchiveUnknown: 'toast.workspaceSessionsArchiveUnknown',
  } as const
  assert.deepEqual({ ...SOURCE_NOTICE_LOCALE_KEYS }, expected)
  for (const [kind, key] of Object.entries(expected)) {
    assert.equal(noticeLocaleKey(kind as keyof typeof expected), key)
    assert.ok(LOCALES.includes("'" + key + "':"), kind + ' maps to a dictionary key')
  }
})

test('a disconnected source drops its notice (identity-preserving when nothing drops)', () => {
  const notices = { local: 'archivedNotOpenable' as const, 'ssh-a': 'archivedNotOpenable' as const }
  assert.equal(retainConnectedNoticeSources(notices, new Set(['local', 'ssh-a'])), notices,
    'nothing dropped keeps the same reference (no setState churn)')
  const pruned = retainConnectedNoticeSources(notices, new Set(['local']))
  assert.deepEqual(Object.keys(pruned), ['local'])
  assert.deepEqual(retainConnectedNoticeSources({}, new Set()), {})
})

test('the hook consumes the model and the shell feeds it the live sources (source lock)', () => {
  assert.ok(HOOK.includes('noticeLifetime(kind)'), 'the upstream hold drives the timer')
  assert.ok(HOOK.includes('retainConnectedNoticeSources(prev, connected)'), 'the disconnect prune is wired')
  assert.ok(ROOT.includes('useSidebarNotices(servers)'), 'the shell passes the live sources')
})
