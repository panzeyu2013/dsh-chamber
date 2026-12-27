import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsConnectionsKey } from '../locales.ts'
import type { PluginDiagnostic, ServerBootGap } from './plugin-diagnostic.ts'
export interface ConnectionsSectionInjected {
  /** Bound translate over the section's own dictionary namespace. */
  t: (key: SettingsConnectionsKey) => string
}
export type { PluginDiagnostic } from './plugin-diagnostic.ts'

export type ConnectionsSectionProps = PropsRuntime<'settings.section'> &
  PropsLocale<'dsh-chamber.settings.connections'> &
  InjectFace<ConnectionsSectionInjected> & {
    /** Per-instance diagnostics keyed by source id ('local' | '<kind>-<id>'); optional outside the chamber shell. */
    pluginDiagnostics?: Readonly<Record<string, PluginDiagnostic | undefined>>
    /** Per-instance settled-boot gaps keyed EXACTLY like `pluginDiagnostics`. A
     *  separate fact from the plugin diagnostic: the graph channel may answer `ok`
     *  while the page's own surfaces never registered. Absent outside the chamber shell. */
    bootGaps?: Readonly<Record<string, ServerBootGap | undefined>>
    /** Self-heal recheck for CHANNEL-class diagnostics: the host owns the shared
     *  plugin-diagnostic store, so the write-back comes from the host — this section
     *  only asks. Absent outside the chamber shell. */
    onRecheckDiagnostic?: (sourceId: string) => void
  }
