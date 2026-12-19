/**
 * Shared per-entry base-path source snippets for the build-time vendor patch scripts.
 *
 * The single source is `../src/chamber-base-path-snippet.ts` (the module the runtime
 * patch table imports); this wrapper exposes the same generators to the `.mjs` build
 * scripts and their tests under Node type stripping, so neither layer keeps a second
 * copy of the base-path spelling.
 */
export {
  chamberAbsoluteBase,
  chamberBasePathLookup,
  chamberFileApiBase,
  normalizeChamberBasePath,
} from '../src/chamber-base-path-snippet.ts'
