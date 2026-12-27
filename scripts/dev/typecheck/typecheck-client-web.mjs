#!/usr/bin/env node
/** The web kernel checks its sources and tests in one client program. */
import { join } from 'node:path'
import { ROOT, runTypecheckProgram } from './typecheck-sdk-copy.mjs'

const ownedRoot = join(ROOT, 'packages', 'dsh-client-web')
if (
  !runTypecheckProgram({
    config: join(ownedRoot, 'tsconfig.json'),
    ownedRoot,
    label: 'typecheck:client-web',
    requireResolvedImports: true,
  })
)
  process.exit(1)
