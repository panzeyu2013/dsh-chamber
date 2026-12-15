/**
 * The shared window drag-region contract (the upstream `dsh-client-web` mirror):
 * Electron hands the page's `-webkit-app-region` boxes to the native window,
 * which hit-tests them by geometry in DOM order, ignoring stacking and overflow
 * clipping. The Electron runtime inherits the property; base.css resets it on
 * each element so only explicit owners contribute boxes. Authored `none`
 * computes to `no-drag`, while `initial` computes to `none` and contributes no
 * box. Blink collects visible layout boxes with computed `drag` or `no-drag`
 * values: `drag` adds geometry and `no-drag` removes it.
 * A point is draggable when the last collected box containing it is `drag`.
 *
 * The module is the executable statement of that rule. Production CSS authors
 * the boxes; tests and the browser coverage scenario both decide points through
 * this module so a claim about coverage has one meaning. In this repository the
 * shipping shells do not drive app-region hit-testing through it: the macOS
 * Swift shell turns presses on `data-window-drag` rows into native dragging
 * (`ShellWindowDrag.swift`), and Windows Electron uses its own titlebar drag
 * surface (`[data-windows-titlebar]` + AppFrame). The Darwin `base.css` rules
 * and the marks below remain the pinned upstream / Swift lockstep shape.
 */

/**
 * One collected app-region box, in DOM order.
 *
 * Coordinates are viewport CSS pixels, the space `getBoundingClientRect`
 * reports, so collection and composition never rescale.
 */
export interface RegionRect {
  /** Left edge, viewport CSS pixels. */
  readonly x: number
  /** Top edge, viewport CSS pixels. */
  readonly y: number
  /** Box width in CSS pixels. */
  readonly width: number
  /** Box height in CSS pixels. */
  readonly height: number
  /** Whether this box declares `drag` (true) or `no-drag` (false). */
  readonly draggable: boolean
}

/**
 * The attribute a chrome row puts on the element that owns its window drag.
 * ui-web `base.css` turns the mark into the one darwin app-region rule (the
 * pinned upstream shape), and the macOS Swift shell's `ShellWindowDrag.swift`
 * reads the same mark to turn presses on the row into native window dragging.
 * Windows Electron does not read it: its drag surface is its own titlebar
 * (`[data-windows-titlebar]` / AppFrame).
 */
export const DRAG_MARK = 'data-window-drag'

/**
 * The attribute the watcher sets for one frame to pulse the window's drag rects
 * (electron#32341). While it is set, ui-web `base.css` subtracts the marked
 * box; the row marks inside it still declare drag and win in document order, so
 * the mark's only effect is that app-region values changed. Kept as the pinned
 * upstream / Swift lockstep constant; the shipping shells do not run the watcher
 * (the macOS Swift shell drags via `ShellWindowDrag.swift`, Windows Electron via
 * its own titlebar).
 */
export const RECALL_MARK = 'data-window-drag-recall'

/**
 * The interactive-element selector that subtracts controls inside marked drag
 * rows or explicit controls scopes. Interactive viewports without nested drag
 * rows own their whole box instead of their clipped controls. ui-web `base.css`
 * scopes this on darwin; this constant is the source that sheet, its contract
 * spec and the macOS Swift `ShellWindowDrag.swift` script compare against.
 */
export const INTERACTIVE_SELECTOR = [
  'button', 'a', 'input', 'select', 'textarea', 'summary', "[contenteditable='true']", '[tabindex]',
  "[role='dialog']", "[role='alertdialog']", "[role='menu']", "[role='listbox']", "[role='tooltip']",
  "[role='button']", "[role='link']", "[role='tab']", "[role='menuitem']", "[role='menuitemcheckbox']",
  "[role='menuitemradio']", "[role='option']", "[role='checkbox']", "[role='radio']", "[role='switch']",
  "[role='slider']", "[role='combobox']", "[role='textbox']",
].join(', ')

/**
 * Whether a box contains a viewport point. Edges belong to the box, matching
 * the half-open rectangles the window hit test uses.
 * @param rect - the collected box.
 * @param x - viewport x in CSS pixels.
 * @param y - viewport y in CSS pixels.
 * @returns true when the point lies inside the box.
 */
export function containsPoint(rect: RegionRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height
}

/**
 * Decide whether the window would drag when pressed at a point.
 * @param regions - collected boxes in DOM order.
 * @param x - viewport x in CSS pixels.
 * @param y - viewport y in CSS pixels.
 * @returns true when the last box containing the point is a drag box; false
 * when it is a no-drag box or no box contains the point.
 */
export function isDraggableAt(regions: readonly RegionRect[], x: number, y: number): boolean {
  let draggable = false
  for (const region of regions) {
    if (containsPoint(region, x, y)) draggable = region.draggable
  }
  return draggable
}
