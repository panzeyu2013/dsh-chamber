import React from 'react'
import { cancelSessionNavigation } from '@dsh-chamber/dsh-chamber-client-core/open-intent'
import { disposeAllShells } from './shell.ts'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx'
import { frameText, readDocumentLocale } from './locales.ts'

interface ErrorBoundaryState {
  error: Error | null
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[renderer] component error:', error, info)
    // 崩溃屏替换 children = 所有视图卸载，但 AppWebEntry ctx 不随之消失：必须在此 dispose 全部
    // shell（entries 清空），重试后的重 boot 才不会覆盖未销毁的旧 ctx（无僵尸不变量）。
    cancelSessionNavigation()
    disposeAllShells()
  }

  render(): React.ReactNode {
    if (this.state.error) {
      // A class component cannot own a hook, so it reads the locale via the module reader.
      const locale = readDocumentLocale()
      return (
        <div className="fatal">
          <div className="fatal-title">{frameText(locale, 'error.ui.title')}</div>
          <div className="fatal-message">{String(this.state.error?.message || this.state.error)}</div>
          {/* The official Button atom; the chamber's `.btn` chrome is not used. */}
          <Button
            variant="outline"
            onClick={() => {
              this.setState({ error: null })
            }}
          >
            {frameText(locale, 'action.retry')}
          </Button>
        </div>
      )
    }
    return this.props.children
  }
}
