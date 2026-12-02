/** Validate the preference envelope before the sidecar stores the raw document. */
export function parseShortcutEnvelope(raw) {
  let document
  try {
    document = JSON.parse(raw)
  } catch {
    return { issue: 'json' }
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return { issue: 'object' }
  const version = document.schemaVersion
  if (typeof version === 'number' && version > 2) return { issue: 'future' }
  if (version !== 1 && version !== 2) return { issue: 'version' }
  const profiles = document.profiles
  if (profiles === null || typeof profiles !== 'object' || Array.isArray(profiles)) return { issue: 'profiles' }
  return { document }
}
