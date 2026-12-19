import { OPEN_IN_APP_LABEL_KEY } from '../locales.ts'
import type { OpenInViewEntry } from '../shared/open-in-view-model.ts'
import type { Translate } from '../shared/coordinator.ts'

/** Platform-appropriate wording for the "file manager" family. */
function finderLabel(t: Translate, platform: string | null): string {
  if (platform === 'darwin') return t('titleFinder')
  if (platform === 'win32') return t('titleExplorer')
  return t('titleFileManager')
}

/** Per-entry title for both tooltip/aria-label and menu row: the absorbed
 *  official label table, then our family wording, then the raw id. */
export function appLabel(entry: OpenInViewEntry, t: Translate, platform: string | null): string {
  const labelKey = OPEN_IN_APP_LABEL_KEY[entry.id]
  if (labelKey !== undefined) return t(labelKey)
  if (entry.displayKind === 'file-manager') return finderLabel(t, platform)
  if (entry.displayKind === 'vscode') return t('titleVscode')
  return t('titleGeneric', { app: entry.id })
}
