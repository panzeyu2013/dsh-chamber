/** Fixture-only interception of the first queued older chunk in the cloned app. */
export function instrumentStagedHistory(source) {
  const scheduled = /this\.staged===([\w$]+)&&\(this\.cancelStagedSchedule\(\),this\.stepStaged\(\)\)/g
  if ([...source.matchAll(scheduled)].length !== 1) throw new Error('cannot locate one staged history delivery in the renderer')
  return source.replace(scheduled, (_match, batch) => (
    `this.staged===${batch}&&(this.cancelStagedSchedule(),globalThis.__chamberHistoryReplay.capture(()=>{`
    + `if(this.staged===${batch})this.stepStaged()}))`
  ))
}

/** Install in the same document before opening the replay session. */
export function stagedHistoryGate() {
  let armed = false
  let delivery = null
  return {
    arm() { armed = true },
    get held() { return delivery !== null },
    capture(run) {
      if (!armed) {
        run()
        return
      }
      if (delivery !== null) throw new Error('a second staged history delivery was queued before release')
      delivery = run
    },
    release() {
      if (delivery === null) throw new Error('no older history chunk was held')
      const run = delivery
      armed = false
      delivery = null
      run()
    },
  }
}

/** Assert that an actual prepend happens after the reader is anchored away from the tail. */
export async function readThroughStagedPrepend({ gate, scrollport, flow, until }) {
  const maxScroll = () => Math.max(0, scrollport.scrollHeight - scrollport.clientHeight)
  const distance = () => maxScroll() - Math.max(0, Math.min(scrollport.scrollTop, maxScroll()))
  const settleLayout = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  await until('initial tail is scrollable and older history is held', () => (
    gate.held && maxScroll() > 600 && distance() < 4
  ), 8_000)
  scrollport.dispatchEvent(new WheelEvent('wheel', { deltaY: -280, bubbles: true, cancelable: true }))
  scrollport.scrollTop = Math.max(0, scrollport.scrollTop - 280)
  await until('reader leaves the tail before the release', () => gate.held && distance() >= 160, 4_000)
  await settleLayout()
  if (!gate.held || distance() < 160) throw new Error('the reader did not stay off the tail while history was held')

  const preRelease = flow()
  const previousKeys = new Set(preRelease.map(row => row.dataset.chatFlowKey))
  const previousHead = preRelease[0]?.dataset.chatFlowKey
  const viewport = scrollport.getBoundingClientRect()
  const anchor = preRelease.find(row => (
    row.getBoundingClientRect().bottom > viewport.top + 8 && row.getBoundingClientRect().top < viewport.bottom - 10
  ))
  if (previousHead === undefined || anchor === undefined) throw new Error('no visible reader anchor before releasing history')
  const key = anchor.dataset.chatFlowKey
  const topBefore = anchor.getBoundingClientRect().top - viewport.top
  const distanceBefore = Math.round(distance())
  gate.release()

  const olderKeys = await until('new history inserted before the previous head after release', () => {
    const keys = flow().map(row => row.dataset.chatFlowKey)
    const head = keys.indexOf(previousHead)
    if (head <= 0) return false
    const older = keys.slice(0, head).filter(candidate => !previousKeys.has(candidate))
    return older.length > 0 && older
  }, 8_000)
  // Wait for the WebKit layout and scrolling delivery following the prepend.
  await settleLayout()
  const retained = flow().find(row => row.dataset.chatFlowKey === key)
  if (retained === undefined) throw new Error('reader anchor was displaced after the prepend')
  const readerAnchorDelta = retained.getBoundingClientRect().top - scrollport.getBoundingClientRect().top - topBefore
  if (distance() < 120 || Math.abs(readerAnchorDelta) > 6) {
    throw new Error('the prepend moved the reader by ' + readerAnchorDelta + ' px')
  }
  return {
    firstRows: preRelease.length,
    rowsAfterPrepend: flow().length,
    olderKeysAfterRelease: olderKeys,
    readerAnchorDelta,
    bottomDistanceBeforeRelease: distanceBefore,
    bottomDistanceAfterPrepend: Math.round(distance()),
  }
}
