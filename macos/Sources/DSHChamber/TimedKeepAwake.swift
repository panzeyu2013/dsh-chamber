import Foundation
import IOKit.pwr_mgt

/// The power manager owns the expiry even while the window is hidden or its UI is busy.
final class TimedKeepAwake {
    private var assertion: IOPMAssertionID?

    var isActive: Bool {
        guard let assertion else { return false }
        guard IOPMAssertionCopyProperties(assertion)?.takeRetainedValue() != nil else {
            self.assertion = nil
            return false
        }
        return true
    }

    @discardableResult
    func start(for seconds: TimeInterval) -> Bool {
        guard seconds.isFinite, seconds > 0 else { return false }
        if isActive { return true }
        var id: IOPMAssertionID = 0
        let result = IOPMAssertionCreateWithDescription(
            kIOPMAssertPreventUserIdleSystemSleep as CFString,
            "dsh-chamber temporary keep-awake" as CFString,
            nil, nil, nil, seconds, kIOPMAssertionTimeoutActionRelease as CFString, &id
        )
        guard result == kIOReturnSuccess else {
            shellLog("[shell] temporary keep-awake assertion failed (\(result))")
            return false
        }
        assertion = id
        shellLog("[shell] temporary keep-awake assertion started (\(seconds)s)")
        return true
    }

    @discardableResult
    func end() -> Bool {
        guard let assertion else { return true }
        let result = IOPMAssertionRelease(assertion)
        if result == kIOReturnSuccess || !isActive {
            self.assertion = nil
            return true
        }
        shellLog("[shell] temporary keep-awake assertion release failed (\(result))")
        return false
    }

    deinit { end() }
}
