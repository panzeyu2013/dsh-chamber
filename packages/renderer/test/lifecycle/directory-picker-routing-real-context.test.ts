/**
 * M05 contract against the REAL Cordis Context + vendored SlotRegistry (design 09 §3.5).
 *
 * `directory-picker-routing.ts` registers one unified Factory plus three hole occupants on
 * the calling fiber. The source-text test in `directory-picker-routing.test.ts` pins the
 * vendor contract; this file executes the lifecycle behaviour the N-ctx boot depends on:
 * a hole declared AFTER the routing is registered still gets its occupant (late injection),
 * collapsing that declaration withdraws the occupant, redeclaring re-runs the injection,
 * and two per-instance roots keep independent ledgers and teardowns.
 *
 * The vendored SlotRegistry / Cordis sources are source-only and not erasable, so the
 * manifest entry runs this file with `--experimental-transform-types` plus the
 * test-cordis-src + test-slots registrations (see scripts/dev/test-loaders/).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DIRECTORY_FLOW_HOLE_IDS,
  missingDirectoryPickerHoles,
  registerDirectoryPickerRouting,
  type DirectoryPickerSurface,
} from '../../src/directory-picker-routing.ts'

/** Vendored SlotRegistry source by runtime URL: not compiled into the root TS program
 *  (its bare imports are only loader-mapped under node:test). */
const VENDOR_SLOT_REGISTRY = new URL(
  '../../../../vendor/harness-checkout/packages/client/ui-renderer/src/client/registry.ts',
  import.meta.url,
).href

interface SlotEntry { readonly component?: unknown }
interface SlotsFace {
  entries(slot: string): SlotEntry[]
  register(options: object, component: unknown): unknown
  registerFactory(options: object, component: unknown): unknown
  inject(slot: string, callback: () => unknown): unknown
}
interface ChildContext extends TestContext { readonly slots: SlotsFace }
interface TestContext {
  get(name: 'slots'): SlotsFace
  plugin(options: { name: string; inject: string[]; apply(ctx: ChildContext): void }): FiberFace
  fiber: FiberFace
}
interface FiberFace {
  /** Cordis settle promise: resolves once the current load/unload transition finished. */
  await(): Promise<unknown>
  dispose(): Promise<void>
}

const { Context } = await import('@deepseek-ai/cordis') as unknown as { Context: new () => TestContext }
const { SlotRegistry } = await import(VENDOR_SLOT_REGISTRY) as unknown as {
  SlotRegistry: new (ctx: TestContext) => unknown
}

const HOLES_CHILDREN = Object.fromEntries(
  DIRECTORY_FLOW_HOLE_IDS.map(hole => [hole, { kind: 'single', scope: 'root' }]),
)

interface RoutingInstance {
  readonly ctx: TestContext
  readonly slots: SlotsFace
  readonly routing: FiberFace
  declare(): void
  parent(): FiberFace | undefined
}

/** One per-instance composition root: routing first, hole declaration later (the boot order). */
function createInstance(surface: DirectoryPickerSurface, flow: unknown, outlet: unknown): RoutingInstance {
  const ctx = new Context()
  new SlotRegistry(ctx)
  const slots = ctx.get('slots')
  const routing = ctx.plugin({
    name: 'routing-' + surface,
    inject: ['slots'],
    apply(child) { registerDirectoryPickerRouting(child, surface, { flow, outlet }) },
  })
  let parent: FiberFace | undefined
  return {
    ctx,
    slots,
    routing,
    declare() {
      parent = ctx.plugin({
        name: 'workspace-' + surface,
        inject: ['slots'],
        apply(child) { child.slots.register({ name: 'root', children: HOLES_CHILDREN }, () => null) },
      })
    },
    parent: () => parent,
  }
}

/**
 * Wait until the slot ledger shows the expected routing state. Cordis applies fibers on a
 * later microtask boundary, so the test polls the observable ledger instead of sleeping a
 * fixed time and racing the framework.
 * @param condition - the ledger fact to observe.
 * @param description - failure description when the deadline passes.
 */
async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('timed out waiting for ' + description)
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
}

test('real Cordis: a late hole declaration fires the routing occupants, collapse withdraws them, redeclare reruns', async () => {
  const inst = createInstance('directory.browser.web', 'flow', 'outlet')
  try {
    await inst.routing.await()
    assert.deepEqual(missingDirectoryPickerHoles({ slots: inst.slots }), [...DIRECTORY_FLOW_HOLE_IDS],
      'before the declaration every hole is missing')
    inst.declare()
    await waitFor(
      () => DIRECTORY_FLOW_HOLE_IDS.every(hole => inst.slots.entries(hole).length === 1),
      'the late declaration to occupy every hole',
    )
    for (const hole of DIRECTORY_FLOW_HOLE_IDS) {
      assert.equal(inst.slots.entries(hole).length, 1, hole + ' must receive exactly one late occupant')
    }
    const firstOccupant = inst.slots.entries(DIRECTORY_FLOW_HOLE_IDS[0]!)[0]
    assert.ok(firstOccupant !== undefined, 'the first hole resolves an occupant entry')
    await inst.parent()!.dispose()
    await waitFor(
      () => missingDirectoryPickerHoles({ slots: inst.slots }).length === DIRECTORY_FLOW_HOLE_IDS.length,
      'a collapsed declaration to withdraw its occupants',
    )
    assert.deepEqual(missingDirectoryPickerHoles({ slots: inst.slots }), [...DIRECTORY_FLOW_HOLE_IDS],
      'a collapsed declaration must withdraw its occupants')
    inst.declare()
    await waitFor(
      () => {
        const entry = inst.slots.entries(DIRECTORY_FLOW_HOLE_IDS[0]!)[0]
        return entry !== undefined && entry !== firstOccupant
      },
      'the redeclaration to rerun the injection',
    )
    const redeclared = inst.slots.entries(DIRECTORY_FLOW_HOLE_IDS[0]!)[0]
    assert.ok(redeclared !== undefined, 'the redeclaration resolves a new occupant entry')
    assert.notEqual(redeclared, firstOccupant, 'a redeclaration reruns the injection (new registration identity)')
  } finally {
    await inst.routing.dispose()
    await inst.ctx.fiber.dispose()
  }
})

test('real Cordis: two roots keep independent routing ledgers and teardown', async () => {
  const a = createInstance('directory.browser.web', 'a-flow', 'a-outlet')
  const b = createInstance('directory.browser.web', 'b-flow', 'b-outlet')
  try {
    await Promise.all([a.routing.await(), b.routing.await()])
    a.declare()
    b.declare()
    await waitFor(
      () => a.slots.entries(DIRECTORY_FLOW_HOLE_IDS[0]!)[0]?.component === 'a-outlet'
        && b.slots.entries(DIRECTORY_FLOW_HOLE_IDS[0]!)[0]?.component === 'b-outlet',
      'both roots to occupy their own holes',
    )
    assert.equal(a.slots.entries(DIRECTORY_FLOW_HOLE_IDS[0]!)[0]?.component, 'a-outlet')
    assert.equal(b.slots.entries(DIRECTORY_FLOW_HOLE_IDS[0]!)[0]?.component, 'b-outlet',
      'each root keeps its own occupant component')
    await a.ctx.fiber.dispose()
    await waitFor(
      () => missingDirectoryPickerHoles({ slots: a.slots }).length === DIRECTORY_FLOW_HOLE_IDS.length,
      'disposing one root to withdraw its own occupants',
    )
    assert.deepEqual(missingDirectoryPickerHoles({ slots: a.slots }), [...DIRECTORY_FLOW_HOLE_IDS],
      'disposing one root withdraws its own occupants')
    assert.equal(b.slots.entries(DIRECTORY_FLOW_HOLE_IDS[0]!)[0]?.component, 'b-outlet',
      'teardown never leaks across roots')
  } finally {
    // a's root ctx was disposed in the test body (its child routing fiber went with it).
    await b.routing.dispose()
    await b.ctx.fiber.dispose()
  }
})
