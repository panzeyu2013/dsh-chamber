import React from 'react'
import { createRoot } from 'react-dom/client'
import { installSessionSearch } from './session-search.ts'
import App from './App.tsx'
import { frameText, readDocumentLocale } from './locales.ts'
import { installPageLanguageOwner } from './page-language.ts'
import { installSvgResourceScope } from '@dsh-chamber/dsh-chamber-client-core/svg-resource-scope'
import { installPhaseAttribute } from './phase-attribute.ts'
import { installRootTakeoverWatch } from './root-takeover-watch.ts'
import { installPageChannelEventSourceAudit, startPageScheduleProbe } from '@dsh-chamber/dsh-chamber-client-core'
import { recordIncident } from './incident.ts'
// Share these module ids with ui-theme's own static imports. CSS @import in
// styles.css would inline a second copy of the same rules into the page entry.
import '@deepseek-ai/dsh-client-ui-theme/styles/base.css'
import '@deepseek-ai/dsh-client-ui-theme/styles/design-platform.css'
import '@deepseek-ai/dsh-client-ui-theme/styles/scrollbar.css'
import '@deepseek-ai/dsh-client-ui-theme/styles/gradient-shadow-text.css'
import '@deepseek-ai/dsh-client-ui-theme/styles/shiki.css'
import { isShellVisible, subscribeShellVisibility } from './shell-visibility.ts'
import './styles.css'

// The static first-frame skeleton (index.html) carries the served markup's own default-language
// copy; this rewrites it from the frame's typed dictionary BEFORE React mounts, so the skeleton
// never labels itself with a language the frame would not use. A cold load is a no-op (no shell
// has rewritten <html lang> yet).
const bootHint = document.querySelector('[data-chamber-boot-hint]')
if (bootHint !== null) bootHint.textContent = frameText(readDocumentLocale(), 'boot.starting')

// `<html lang>` is document-global but every mounted shell writes it unconditionally, so the
// page-language owner takes it over BEFORE any shell boots; from then on only the on-screen
// source's settled language may change it (page-language.ts).
installPageLanguageOwner()
installSessionSearch()

// SVG resource ids (`url(#id)`) resolve DOCUMENT-wide and upstream icon components hard-code
// theirs, so N shells in one document define the same id per mounted copy and a hidden/pending
// shell can drop painted icons. The scoper makes every <svg> self-contained BEFORE any boot.
// 锚定赋值形式是故意的：esbuild 不改点号属性名，压缩产物里因此留下
// globalThis.__chamberSvgScopeInstalled=<压缩后标识符>()，守卫可在压缩产物上证明入口调用了
// 安装；裸调用会被改名，使产物守卫恒红；负控：把右侧换成非调用（如 = null）标记即消失。
;(globalThis as unknown as { __chamberSvgScopeInstalled?: unknown }).__chamberSvgScopeInstalled =
  installSvgResourceScope()

// The page's own scheduling record (design 14 §D4): every liveness deadline asks it
// whether the page was actually being scheduled before booking a source fact. Installed
// BEFORE any shell boots so the first facts-channel attempt is already covered. The
// anchored assignment mirrors the SVG scope line above: esbuild keeps the property
// name, so a gate can prove the entry called the installer on minified output.
;(globalThis as unknown as { __chamberPageScheduleInstalled?: unknown }).__chamberPageScheduleInstalled =
  startPageScheduleProbe({ current: isShellVisible, subscribe: subscribeShellVisibility })

// I-1（页面只有一条长连接）：安装 EventSource 审计——页面自建 EventSource 会被记账与告警。
// 锚定赋值同上：esbuild 保留点号属性名，产物守卫可在压缩输出上证明入口装了 I-1 的运行时告警。
;(globalThis as unknown as { __chamberPageChannelAuditInstalled?: unknown }).__chamberPageChannelAuditInstalled =
  installPageChannelEventSourceAudit()

// One foreign `shell.overlay` seat can zero + inert `#root` and cover the whole
// window (the desktop-only account family did exactly this: design 09 §3.5 ③).
// alpha.3 loads that row with its overlay gated off by the build-time vendor patch;
// this is the page-level net for the explicit recovery mode and any future
// carrier-gated family — report the episode and release the hold.
// 前台相位门 → CSS 动画暂停（design 14 §D1）。只标记拥有动画的元素，
// 切回窗口时只恢复这些元素的样式。入口赋值由 phase-attribute.test.ts 锁住。
;(globalThis as unknown as { __chamberPhaseAttributeInstalled?: unknown }).__chamberPhaseAttributeInstalled =
  installPhaseAttribute(document)

installRootTakeoverWatch({
  report: facts => {
    console.error(
      `[shell] page root taken over: #root opacity=${facts.opacity} inert=${facts.inert} ` +
        `held ${facts.heldMs}ms (${
          facts.released
            ? `released, attempt ${facts.releaseAttempt}`
            : facts.releaseFailed
              ? `release write rejected, attempt ${facts.releaseAttempt}`
              : 'report only: the release budget is spent'
        })`,
    )
    recordIncident({
      source: 'renderer',
      kind: 'root-takeover',
      symptom: 'root-zeroed',
      // The action names what actually happened: a rejected style write is its own
      // action, the post-budget episode is plainly reported, and a release that did
      // not occur is never recorded as one.
      action: facts.released ? 'released' : facts.releaseFailed ? 'release-failed' : 'reported',
      detail:
        `opacity=${facts.opacity} inert=${facts.inert} heldMs=${facts.heldMs} ` +
        `trigger=${facts.trigger} release=${facts.releaseAttempt}`,
      at: Date.now(),
    })
  },
})

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
