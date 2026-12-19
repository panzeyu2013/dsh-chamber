/** A drawer below the panel never owns its close action. Match the upstream
 * modal stack's document order, including dialogs without a registered layer. */
export function nestedModalOwnsEscape(openModals: Iterable<unknown>, ownPanel: unknown): boolean {
  let foreground: unknown
  for (const node of openModals) foreground = node
  return foreground !== undefined && foreground !== ownPanel
}
