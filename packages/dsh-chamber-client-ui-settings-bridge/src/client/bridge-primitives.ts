/**
 * Leaf primitives shared by the bridge render modules: the assembly error, the anchor tag
 * union and the layout-neutral anchor style. Dependency-free on purpose so the outlet and
 * the factory module can both import them without forming an import cycle.
 */

/** Bridge assembly failure (mirror of the official SlotAssemblyError): miswired surfaces must fail loud, not degrade. */
export class BridgeAssemblyError extends Error {}

/**
 * Bridge ownership failure (mirror of the official SlotOwnershipError): a render request
 * outside the declared surface (a recursive Factory occurrence, a slot outside the
 * declaration). Contained by the addressable crash face like upstream, unlike an assembly
 * error which rethrows to the host seam.
 */
export class BridgeOwnershipError extends Error {}

/** Anchor element tag: the official span/div choice — an inline slot uses the span anchor. */
export type SlotAnchorTag = 'div' | 'span'

/**
 * Anchor style shared by every outlet / row / factory wrapper: `display:contents` keeps
 * the wrapper out of layout (grid/flex parents see the child's own box), so the anchor is
 * purely addressable surface. Module constant so wrappers never diff their style prop.
 */
export const ANCHOR_STYLE = { display: 'contents' } as const
