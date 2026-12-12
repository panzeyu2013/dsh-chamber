/**
 * Chamber ui-layout fork dsh seam. Loose vendor faces: the repo-level union in
 * types/vendor-modules.d.ts.
 *
 * Two extensionless deep-source faces are declared here because this fork's
 * wiring modules are type-checked inside the renderer's transformed-vendor
 * program, whose `rewriteRelativeImportExtensions` rejects an absolute `.ts`
 * specifier (TS2877). The specifier form used there is
 * `<vendor package>/client/<file>` (the renderer's source resolution maps it
 * to `src/client/<file>.ts`); these declarations alias the repo-level faces, so
 * the signatures stay single-sourced in types/vendor-modules.d.ts.
 */
/// <reference path="../../../types/vendor-modules.d.ts" />

declare module '@deepseek-ai/dsh-client-ui-layout/client/columns' {
  export * from '@deepseek-ai/dsh-client-ui-layout/src/client/columns.ts'
}

declare module '@deepseek-ai/dsh-client-ui-layout/client/theme-presenter' {
  export * from '@deepseek-ai/dsh-client-ui-layout/src/client/theme-presenter.ts'
}
