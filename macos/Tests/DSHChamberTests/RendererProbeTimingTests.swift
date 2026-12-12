import XCTest
@testable import DSHChamber

final class RendererProbeTimingTests: XCTestCase {
    func testReturnDelayDoesNotReloadProgressingPageOrHideStuckFrames() {
        var watchdog = RendererHangWatchdog()
        watchdog.noteFirstLoadFinished()
        for (index, frame) in [0, 1, 2, 2, 2, 2].enumerated() {
            let start = Double(index) * 5
            let id = UInt64(index + 1)
            XCTAssertEqual(watchdog.tick(now: start), .probe(id))
            let sample = RendererProbeTiming(uptime: start, wall: 100)
                .sample(executedAt: 100.01, uptime: start + 1.25, wall: 101.25)
            XCTAssertTrue(sample.slowReturn)
            let action = watchdog.noteProbeSucceeded(id: id, frameCount: frame,
                                                      rtt: sample.slowReturn ? nil : sample.rtt)
            XCTAssertEqual(action, index == 5 ? .reload : .nothing)
        }
    }

    func testSlowPageAndMissingOrInconsistentClockKeepMonotonicEvidence() {
        let start = RendererProbeTiming(uptime: 5, wall: 100)
        for stamp: Double? in [nil, .nan, .infinity, 99, 102, 101.2] {
            let reading = start.sample(executedAt: stamp, uptime: 6.25, wall: 101.25)
            XCTAssertEqual(reading.rtt, 1.25)
            XCTAssertFalse(reading.slowReturn)
        }
        XCTAssertFalse(start.sample(executedAt: 100.1, uptime: 6.25, wall: 100.5).slowReturn)
        XCTAssertFalse(start.sample(executedAt: 101.2, uptime: 6.25, wall: 200).slowReturn)
        XCTAssertFalse(start.sample(executedAt: 100.1, uptime: 5.25, wall: 101.25).slowReturn)
        XCTAssertFalse(start.sample(executedAt: 101.2, uptime: 7.5, wall: 102.5).slowReturn)
    }
}
