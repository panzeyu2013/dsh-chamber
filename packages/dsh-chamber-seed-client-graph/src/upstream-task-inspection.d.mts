import type { Context } from '@deepseek-ai/cordis'
import type { LocalTaskFacts } from '@dsh-chamber/dsh-chamber-wire/local-task-protection'

export function installDesktopQuitInspection(ctx: Context): () => Promise<LocalTaskFacts>
export function installDesktopUpdateTaskControl(ctx: Context): (action: 'inspect' | 'lock' | 'unlock') => Promise<'session' | 'background' | null>
