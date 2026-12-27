import { readFileSync } from 'node:fs'

export function readRuntimeSectionSource() {
  return [
    'DshRuntimeSection.tsx',
    'RuntimeFields.tsx',
    'use-gateway-runtime-requests.ts',
    'use-gateway-runtime-actions.ts',
    'GatewayRuntimeSection.tsx',
    'LocalRuntimeSection.tsx',
    'use-local-runtime-actions.ts'
  ].map(name => readFileSync(new URL(`../../src/client/${name}`, import.meta.url), 'utf8')).join('\n')
}
