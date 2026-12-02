export function parseShortcutEnvelope(raw: string):
  | { document: { schemaVersion: 1 | 2; profiles: Record<string, unknown> } }
  | { issue: 'json' | 'object' | 'future' | 'version' | 'profiles' }
