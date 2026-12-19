/**
 * Windows first hide-to-tray notice (D-06 / upstream apps/desktop/src/background-notice.ts).
 * Pure tests: injectable dialog/focus/copy/marker IO; no Electron runtime is needed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { shellStrings } from '../../shell-locale.ts'
import { DesktopBackgroundNotice } from '../../background-notice.ts'
import type {
  BackgroundNoticeCopy,
  BackgroundNoticeDialogOptions,
  BackgroundNoticeDialogResult,
  BackgroundNoticeMarkerIo,
} from '../../background-notice.ts'

const POSIX = process.platform !== 'win32'

async function settle(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
}

function makeNotice(
  input: {
    readonly copy?: BackgroundNoticeCopy
    readonly show?: (options: BackgroundNoticeDialogOptions) => Promise<BackgroundNoticeDialogResult>
    readonly markerIo?: BackgroundNoticeMarkerIo
    readonly markerPath?: string
    readonly focus?: () => void
  } = {},
) {
  const options: BackgroundNoticeDialogOptions[] = []
  const warnings: Array<{ readonly message: string; readonly error: unknown }> = []
  let focusCalls = 0
  let hideCalls = 0
  const notice = new DesktopBackgroundNotice({
    markerPath: input.markerPath ?? '/tmp/dsh-background-close-confirmed',
    copy: () => input.copy ?? shellStrings('zh-CN'),
    show: async dialog => {
      options.push(dialog)
      return await (input.show ?? (async () => ({ response: 0 })))(dialog)
    },
    focus: () => {
      focusCalls += 1
      input.focus?.()
    },
    ...(input.markerIo === undefined ? {} : { markerIo: input.markerIo }),
    warn: (message, error) => {
      warnings.push({ message, error })
    },
  })
  return {
    notice,
    options,
    warnings,
    focusCount: () => focusCalls,
    hide: (): void => {
      hideCalls += 1
    },
    hideCount: () => hideCalls,
  }
}

test('copy: localized background-notice title/body/confirm use upstream semantics and existing cancel copy', () => {
  const zh = shellStrings('zh-CN')
  const en = shellStrings('en')
  assert.deepEqual(
    [zh.backgroundNoticeTitle, zh.backgroundNoticeBody, zh.backgroundNoticeConfirm, zh.cancelButton],
    ['dsh-chamber 仍在后台运行', '正在运行的任务不会中断，可在系统托盘中重新打开窗口', '确认', '取消'],
  )
  assert.deepEqual(
    [en.backgroundNoticeTitle, en.backgroundNoticeBody, en.backgroundNoticeConfirm, en.cancelButton],
    [
      'dsh-chamber is still running in the background',
      'Running tasks will continue. You can reopen the window from the system tray.',
      'Confirm',
      'Cancel',
    ],
  )
  assert.equal(shellStrings('zh-Hans-CN').backgroundNoticeConfirm, '确认')
  assert.equal(shellStrings('fr-FR').backgroundNoticeConfirm, 'Confirmer')
})

test('first close: confirm writes marker 0600, creates parent 0700, hides; later closes hide without prompt', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-background-notice-'))
  try {
    const markerPath = path.join(dir, 'desktop-state', 'background-close-confirmed')
    const copy = shellStrings('zh-CN')
    const h = makeNotice({ markerPath })
    h.notice.close(h.hide)
    await settle()
    assert.equal(h.hideCount(), 1)
    assert.equal(h.options.length, 1)
    assert.deepEqual(h.options[0], {
      type: 'info',
      title: copy.backgroundNoticeTitle,
      message: copy.backgroundNoticeBody,
      buttons: [copy.backgroundNoticeConfirm, copy.cancelButton],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    })
    assert.equal(existsSync(markerPath), true)
    assert.equal(readFileSync(markerPath, 'utf8'), '')
    if (POSIX) {
      assert.equal(statSync(markerPath).mode & 0o777, 0o600)
      assert.equal(statSync(path.dirname(markerPath)).mode & 0o777, 0o700)
    }
    // Same-session acknowledgement: a later close hides synchronously without a second dialog.
    h.notice.close(h.hide)
    assert.equal(h.hideCount(), 2)
    assert.equal(h.options.length, 1)
    // A fresh process sees the marker and hides without prompting.
    const markerIo: BackgroundNoticeMarkerIo = {
      exists: path => existsSync(path),
      write: path => {
        throw new Error('unexpected write: ' + path)
      },
    }
    const fresh = makeNotice({ markerPath, markerIo })
    fresh.notice.close(fresh.hide)
    assert.equal(fresh.hideCount(), 1)
    assert.equal(fresh.options.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('marker already exists: first close hides directly without showing or writing', () => {
  let existsCalls = 0
  let writeCalls = 0
  const h = makeNotice({
    markerIo: {
      exists: () => {
        existsCalls += 1
        return true
      },
      write: () => {
        writeCalls += 1
      },
    },
  })
  h.notice.close(h.hide)
  assert.equal(h.hideCount(), 1)
  assert.equal(existsCalls, 1)
  assert.equal(writeCalls, 0)
  assert.equal(h.options.length, 0)
})

test('cancel (1) and Esc/close (-1): keep window visible, no marker, next close prompts again', async () => {
  for (const response of [1, -1]) {
    let writeCalls = 0
    const h = makeNotice({
      show: async () => ({ response }),
      markerIo: {
        exists: () => false,
        write: () => {
          writeCalls += 1
        },
      },
    })
    h.notice.close(h.hide)
    await settle()
    assert.equal(h.hideCount(), 0, 'response ' + String(response) + ' must not hide')
    assert.equal(writeCalls, 0, 'response ' + String(response) + ' must not write the marker')
    assert.equal(h.options.length, 1)
    // A later close must show the dialog again because nothing was acknowledged.
    h.notice.close(h.hide)
    await settle()
    assert.equal(h.options.length, 2)
    assert.equal(h.hideCount(), 0)
  }
  // Explicit cancel once, then confirm on the retry.
  let call = 0
  const retry = makeNotice({
    copy: shellStrings('en'),
    show: async () => ({ response: call++ === 0 ? 1 : 0 }),
    markerIo: { exists: () => false, write: () => {} },
  })
  retry.notice.close(retry.hide)
  await settle()
  assert.equal(retry.hideCount(), 0)
  retry.notice.close(retry.hide)
  await settle()
  assert.equal(retry.hideCount(), 1)
  assert.equal(retry.options.length, 2)
  assert.equal(retry.options[1]?.message, shellStrings('en').backgroundNoticeBody)
  assert.deepEqual(retry.options[1]?.buttons, [
    shellStrings('en').backgroundNoticeConfirm,
    shellStrings('en').cancelButton,
  ])
})

test('pending close requests coalesce and focus instead of opening a second dialog', async () => {
  let resolveShow!: (value: BackgroundNoticeDialogResult) => void
  let writeCalls = 0
  const h = makeNotice({
    show: () =>
      new Promise<BackgroundNoticeDialogResult>(resolve => {
        resolveShow = resolve
      }),
    markerIo: {
      exists: () => false,
      write: () => {
        writeCalls += 1
      },
    },
  })
  h.notice.close(h.hide)
  assert.equal(h.options.length, 1)
  h.notice.close(h.hide)
  h.notice.close(h.hide)
  assert.equal(h.focusCount(), 2)
  assert.equal(h.options.length, 1)
  assert.equal(h.hideCount(), 0)
  resolveShow({ response: 0 })
  await settle()
  assert.equal(h.hideCount(), 1)
  assert.equal(writeCalls, 1)
  assert.equal(h.focusCount(), 2)
})

test('dialog rejection or synchronous throw: no hide, no marker, warning, later close retries', async () => {
  let attempts = 0
  let writeCalls = 0
  const rejecting = makeNotice({
    show: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('dialog rejected')
      return { response: 0 }
    },
    markerIo: {
      exists: () => false,
      write: () => {
        writeCalls += 1
      },
    },
  })
  rejecting.notice.close(rejecting.hide)
  await settle()
  assert.equal(rejecting.hideCount(), 0)
  assert.equal(writeCalls, 0)
  assert.equal(rejecting.warnings.length, 1)
  assert.equal(rejecting.warnings[0]?.message.includes('首次托盘隐藏确认提示框失败'), true)
  rejecting.notice.close(rejecting.hide)
  await settle()
  assert.equal(rejecting.hideCount(), 1)
  assert.equal(writeCalls, 1)
  assert.equal(rejecting.options.length, 2)

  let syncAttempts = 0
  let syncWrites = 0
  const throwing = makeNotice({
    // The injected show seam is allowed to throw synchronously as well.
    show: (() => {
      syncAttempts += 1
      throw new Error('dialog unavailable')
    }) as unknown as (options: BackgroundNoticeDialogOptions) => Promise<BackgroundNoticeDialogResult>,
    markerIo: {
      exists: () => false,
      write: () => {
        syncWrites += 1
      },
    },
  })
  throwing.notice.close(throwing.hide)
  await settle()
  assert.equal(syncAttempts, 1)
  assert.equal(throwing.hideCount(), 0)
  assert.equal(throwing.warnings.length, 1)
  assert.equal(syncWrites, 0)
})

test('dispose ignores a late dialog response and further closes', async () => {
  let resolveShow!: (value: BackgroundNoticeDialogResult) => void
  let writeCalls = 0
  const h = makeNotice({
    show: () =>
      new Promise<BackgroundNoticeDialogResult>(resolve => {
        resolveShow = resolve
      }),
    markerIo: {
      exists: () => false,
      write: () => {
        writeCalls += 1
      },
    },
  })
  h.notice.close(h.hide)
  h.notice.dispose()
  resolveShow({ response: 0 })
  await settle()
  assert.equal(h.hideCount(), 0, 'late confirm after dispose must not hide')
  assert.equal(writeCalls, 0, 'late confirm after dispose must not write the marker')
  const optionsBefore = h.options.length
  h.notice.close(h.hide)
  assert.equal(h.hideCount(), 0)
  assert.equal(h.options.length, optionsBefore)
  assert.equal(h.focusCount(), 0)
})

test('marker write failure only warns and still hides; same-session acknowledgement suppresses retry', async () => {
  const error = new Error('disk full')
  let writeCalls = 0
  const h = makeNotice({
    markerIo: {
      exists: () => false,
      write: () => {
        writeCalls += 1
        throw error
      },
    },
  })
  h.notice.close(h.hide)
  await settle()
  assert.equal(h.hideCount(), 1)
  assert.equal(writeCalls, 1)
  assert.equal(h.warnings.length, 1)
  assert.equal(h.warnings[0]?.message.includes('无法记录首次托盘隐藏确认标记'), true)
  assert.equal(h.warnings[0]?.error, error)
  h.notice.close(h.hide)
  assert.equal(h.hideCount(), 2)
  assert.equal(writeCalls, 1)
  assert.equal(h.options.length, 1)
})

test('unreadable marker falls back to prompting instead of blocking close', async () => {
  let writeCalls = 0
  const h = makeNotice({
    markerIo: {
      exists: () => {
        throw new Error('EACCES')
      },
      write: () => {
        writeCalls += 1
      },
    },
  })
  h.notice.close(h.hide)
  await settle()
  assert.equal(h.options.length, 1)
  assert.equal(h.hideCount(), 1)
  assert.equal(writeCalls, 1)
  assert.equal(h.warnings[0]?.message.includes('无法读取首次托盘隐藏确认标记'), true)
})

test('focus failure while pending is warned but does not break the pending dialog', async () => {
  let resolveShow!: (value: BackgroundNoticeDialogResult) => void
  const h = makeNotice({
    show: () =>
      new Promise<BackgroundNoticeDialogResult>(resolve => {
        resolveShow = resolve
      }),
    focus: () => {
      throw new Error('focus unavailable')
    },
    markerIo: { exists: () => false, write: () => {} },
  })
  h.notice.close(h.hide)
  h.notice.close(h.hide)
  assert.equal(h.warnings.length, 1)
  assert.equal(h.warnings[0]?.message.includes('聚焦首次托盘隐藏确认提示框失败'), true)
  resolveShow({ response: 0 })
  await settle()
  assert.equal(h.hideCount(), 1)
})
