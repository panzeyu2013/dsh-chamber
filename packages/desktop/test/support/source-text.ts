import { readFileSync } from 'node:fs'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

/** Keep explanatory comments from satisfying a wiring assertion. */
export function readSource(file: string | URL): string {
  return stripComments(readFileSync(file, 'utf8'))
}
