/**
 * The page's single framework supply row (0.2.3-alpha.4 M05-B′, design 09 §3.2).
 *
 * Upstream alpha.4 retired React/ReactDOM/TanStack Virtual from the web shell seed and
 * answers those module ids from the `immediately` row `@deepseek-ai/dsh-client-ui-react`
 * through the module system's `provides` protocol. The chamber page cannot adopt that
 * host row: each instance's host graph emits its own copy, and a second provider of an
 * already-provided id makes `assertMayProvide` reject the registration (N-ctx boot-fatal).
 * The chamber composite therefore provides the SAME five ids from its own `immediately`
 * boot row (`@dsh-chamber/app`, the only row of the page's boot manifest):
 *
 *   - one page-level identity: every consumer (composite, shell, host-graph bundles)
 *     receives these exact bundled module instances, so hooks/context never split;
 *   - the host graph's `ui-react` row stays covered/skipped (see chamber-covered.ts);
 *   - the shell seed (`packages/dsh-client-web/src/seed.ts`) carries no React word.
 *
 * `PROVIDED_PLATFORM_MODULES` in dsh-client-web's platform.ts and the vendored
 * `ui-react` package's `provides` map are the contract locks; a renderer test pins all
 * three sides so a pin that changes the provided set fails there, not at boot.
 */
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as ReactVirtual from '@tanstack/react-virtual'

/**
 * Provided module id → its exports factory. The module system calls a factory at most
 * once per registration, on the first request for that id, and answers with the exports.
 * The factories ignore the injected `require`: these namespaces are fully bundled and
 * the identity IS the shell-static module instance.
 */
export const PLATFORM_PROVIDES = {
  'react': () => React,
  'react/jsx-runtime': () => ReactJsxRuntime,
  'react-dom': () => ReactDom,
  'react-dom/client': () => ReactDomClient,
  '@tanstack/react-virtual': () => ReactVirtual,
} as const
