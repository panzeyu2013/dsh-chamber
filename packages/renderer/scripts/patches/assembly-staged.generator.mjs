/**
 * Seam edits for the staged-window implementation, generated from the single-source
 * assembly-staged.inject.txt text (see that file for why the implementation is a region file
 * rather than an imported module). Each entry pairs one pinned upstream seam anchor with the
 * region body from the inject file: a missing/duplicated anchor is still a C9 drift, and a
 * replace can only change by editing the inject source.
 *
 * Fixture/lockstep: vendor-patches.test.mjs imports STAGED_INJECT_SOURCE and asserts every
 * generated replace is exactly a region of it (the test reads the inject source instead of
 * carrying a copied copy of the patched text).
 */
import { readFileSync } from 'node:fs'

const INJECT_URL = new URL('./assembly-staged.inject.txt', import.meta.url)
export const STAGED_INJECT_SOURCE = readFileSync(INJECT_URL, 'utf8')

/**
 * Extract one //#region block; the region layout's trailing newline is stripped.
 * @param {string} id - region id (edit-N).
 * @returns {string} the exact replacement text.
 */
export function injectRegion(id) {
  const begin = '//#region ' + id + '\n'
  // Include the trailing newline so edit-1 cannot prefix-match edit-10..edit-15.
  const end = '//#endregion ' + id + '\n'
  const start = STAGED_INJECT_SOURCE.indexOf(begin)
  const stop = STAGED_INJECT_SOURCE.indexOf(end)
  if (start < 0 || stop <= start) throw new Error('assembly-staged.inject.txt: missing region ' + id)
  const body = STAGED_INJECT_SOURCE.slice(start + begin.length, stop)
  return body.endsWith('\n') ? body.slice(0, -1) : body
}

/** The pinned upstream seam anchors, in the same positional order as the regions. */
const ANCHORS = [
  '    private readonly retained: ObservableSnapshot<boolean>,',
  '      this.retainedConversation(owner),',
  'class BoundConversation implements ConversationBinding {',
  '    if (changed) this.snapshot.set(this.currentSnapshot())\n    this.openTurn.set(this.assembler.openTurn())',
  '      activeTargets: this.assembler.activityTargets(),\n      inheritedHistoryFolded: this.inheritedHidden,\n    }',
  '  private folded = false',
  '    this.disposeFeed = this.feed.subscribe(() => {\n      if (this.following) this.accept(this.feed.getSnapshot())\n    })\n    this.foldWindow()',
  '  private foldWindow(): void {',
  '  private accept(window: SessionEventWindow): void {\n    if (!this.folded) {\n      this.foldWindow()',
  '      this.replace(window)',
  '    const window = this.cut(this.feed.getSnapshot())\n    this.folded = false\n    this.cancelFrame()\n    this.publishing(() => {\n      this.assembler.rebuildRegistry(window.entries, window.hasMore)\n      this.revision = window.revision\n      this.folded = true\n      return this.assembler.flush()\n    })\n  }',
  '  private replace(window: SessionEventWindow): void {\n    const visible = this.cut(window)\n    this.revision = window.revision\n    this.publish(this.assembler.replaceWindow(visible.entries, visible.hasMore))\n  }',
  '      this.disposeFeed()\n      this.disposeFeed = () => {}\n      this.folded = false',
  '  dispose(): void {\n    this.following = false',
  "      case 'settle-assistant':\n        this.publish(this.assembler.settleAssistant(\n          window.change.attemptId,\n          window.change.entry,\n        ))\n        return",
  "      case 'prepend':\n        this.publish(this.assembler.prepend(window.change.entries, window.hasMore))\n        return",
]

export const STAGED_HISTORY_EDITS = Object.freeze(
  ANCHORS.map((expect, index) =>
    Object.freeze({
      expect,
      replace: injectRegion('edit-' + String(index)),
    }),
  ),
)
