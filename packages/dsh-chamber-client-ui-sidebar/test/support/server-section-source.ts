// Keep the structural and negative checks across all per-source rendering seams.
const serverSectionSources = [
  '../../src/client/use-server-section.ts',
  '../../src/client/workspace-group-model.ts',
  '../../src/client/WorkspaceHeader.tsx',
  '../../src/client/WorkspaceGroup.tsx',
  '../../src/client/ServerSection.tsx',
]

export function readServerSection(read: (relative:string) => string): string {
  return serverSectionSources.map(read).join('\n')
}
