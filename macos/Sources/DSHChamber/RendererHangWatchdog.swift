//
//  RendererHangWatchdog.swift
//  DSHChamber
//
//  A live JS context does not prove that the page is producing frames. Probe
//  both JS replies and a page-owned requestAnimationFrame counter while the
//  window is visible. Input cannot reset the evidence: a frozen page can still
//  receive native key and mouse events. A navigation or hidden window pauses
//  the judgment because WebKit may legitimately suspend animation frames.
//  A slow JS reply is its own evidence: a long task blocks the probe round trip
//  while animation frames still advance (Windows Electron's input-block leg, same table).
//
import Foundation

/// Visible-page responsiveness judgment, independent of WebKit. The caller
/// passes monotonic system uptime, so clock corrections cannot defer recovery.
struct RendererHangWatchdog {
    static let probeInterval: TimeInterval = 5
    static let probeTimeout: TimeInterval = 3
    static let maxStrikes = 3
    /// Input-block round-trip budget in seconds: the shared delivery ladder's
    /// `scheduleProbe.inputBlockRttMs` (1000 ms), the same leaf the Windows Electron
    /// watchdog's `RENDERER_INPUT_BLOCK_RTT_MS` is locked to. The parity gate
    /// compares this constant with that shared-table leaf on every run (and the
    /// mirror decodes the leaf itself in CarrierDecision.swift), so the shell owns
    /// no independent copy - do not inline the number.
    static let inputBlockRtt: TimeInterval = 1

    enum Action: Equatable {
        case nothing
        case probe(UInt64)
        /// A slow reply. The returned frame count independently determines progress.
        case inputBlock(rtt: TimeInterval)
        case reload
    }

    private(set) var strikes = 0
    private(set) var inputBlockStrikes = 0
    private(set) var loadedOnce = false
    private var lastProbeAt: TimeInterval?
    private var probeInFlightSince: TimeInterval?
    private(set) var activeProbeID: UInt64?
    private var nextProbeID: UInt64 = 0
    private var lastFrameCount: Int?

    init() {}

    mutating func noteFirstLoadFinished() {
        loadedOnce = true
        reset()
    }

    /// Navigation, suspension, and recovery each begin a new evidence window.
    mutating func reset() {
        strikes = 0
        inputBlockStrikes = 0
        lastProbeAt = nil
        probeInFlightSince = nil
        activeProbeID = nil
        lastFrameCount = nil
    }

    /// A late callback from an expired probe or a previous navigation is inert.
    /// The first reply establishes the frame baseline even if it arrived late.
    mutating func noteProbeSucceeded(
        id: UInt64,
        frameCount: Int,
        rtt: TimeInterval? = nil
    ) -> Action {
        guard activeProbeID == id else { return .nothing }
        let progressed = lastFrameCount.map { frameCount > $0 } ?? true
        lastFrameCount = frameCount
        return finishProbe(progressed: progressed, rtt: rtt)
    }

    mutating func noteProbeFailed(id: UInt64) -> Action {
        guard activeProbeID == id else { return .nothing }
        return finishProbe(progressed: false, rtt: nil)
    }

    /// Each probe advances both streaks exactly once. New frames break a stall
    /// even on slow replies. Timeouts have no measured RTT and break the run of
    /// slow replies, but still count towards consecutive failures to progress.
    private mutating func finishProbe(progressed: Bool, rtt: TimeInterval?) -> Action {
        probeInFlightSince = nil
        activeProbeID = nil
        strikes = progressed ? 0 : strikes + 1
        let slow = rtt.flatMap { $0 > Self.inputBlockRtt ? $0 : nil }
        inputBlockStrikes = slow == nil ? 0 : inputBlockStrikes + 1
        if strikes >= Self.maxStrikes || inputBlockStrikes >= Self.maxStrikes {
            reset()
            return .reload
        }
        if let slow { return .inputBlock(rtt: slow) }
        return .nothing
    }

    /// A one-second timer observes the real three-second deadline even though
    /// new probes are issued no more often than every five seconds.
    mutating func tick(now: TimeInterval) -> Action {
        guard loadedOnce else { return .nothing }
        if let started = probeInFlightSince {
            guard now - started >= Self.probeTimeout,
                let id = activeProbeID
            else { return .nothing }
            return noteProbeFailed(id: id)
        }
        if let last = lastProbeAt,
            now - last < Self.probeInterval
        {
            return .nothing
        }
        nextProbeID &+= 1
        activeProbeID = nextProbeID
        lastProbeAt = now
        probeInFlightSince = now
        return .probe(nextProbeID)
    }
}

/// A reply can sit in WebKit or the UI queue after JS has already run.
/// Uptime remains authoritative for the round trip and all deadlines. Only
/// discount a slow sample when both wall-clock anchors put JS inside budget
/// and the return leg alone exceeded it. A clock correction, bad stamp or
/// missing timestamp cannot by itself turn a fast reply into a slow one.
struct RendererProbeTiming {
    private let started: TimeInterval
    private let sent: TimeInterval

    init(
        uptime: TimeInterval = ProcessInfo.processInfo.systemUptime,
        wall: TimeInterval = Date().timeIntervalSince1970
    ) {
        started = uptime
        sent = (wall * 1000).rounded(.down) / 1000  // JS Date.now() precision
    }

    func sample(
        executedAt: TimeInterval?,
        uptime: TimeInterval = ProcessInfo.processInfo.systemUptime,
        wall: TimeInterval = Date().timeIntervalSince1970
    ) -> (rtt: TimeInterval, slowReturn: Bool) {
        let rtt = uptime - started
        let budget = RendererHangWatchdog.inputBlockRtt
        guard rtt > budget, let executedAt, executedAt >= sent, executedAt <= wall else {
            return (rtt, false)
        }
        let returnTime = min(wall - executedAt, rtt - (executedAt - sent))
        return (rtt, returnTime > budget && rtt - returnTime <= budget)
    }
}

extension RendererHangWatchdog {
    /// JS 求值确认事件循环能应答，rAF 计数确认可见页面仍在调度帧。
    /// 只有 Swift 发起一次探针时才请求一帧，静态页面也可以因此提供进度证据。
    /// JS 回调只记本帧，不续接新的计时器或帧。
    /// 注入时文档隐藏直接返回 null（Swift 重置探针，不累计 strike），
    /// 帧回调到达时文档已隐藏则跳过计数。可见后由 Swift 的下一次探针恢复采样。
    /// 未收到帧回调时保留 armed，避免多个探针堆积帧请求。
    /// internal（非 private）：单测在 JavaScriptCore 里直跑本字面量
    /// （RendererProgressScriptTests），不复制第二份脚本。
    static let progressScript = """
        (function () {
          if (document.visibilityState !== 'visible') return null;
          var name = '__dshChamberFrameProgress';
          function arm(state) {
            if (state.armed) return;
            state.armed = true;
            requestAnimationFrame(function () { frame(state); });
          }
          // Only an explicit frame-stop fault stops progress. Ignore hostile getters.
          function faultStopsLoop() {
            try {
              var injected = window.__dshChamberInjection;
              if (injected === null
                  || (typeof injected !== 'object' && typeof injected !== 'function')) { return false; }
              if (typeof injected.armed !== 'function') { return false; }
              return injected.armed().indexOf('frame-stop') !== -1;
            } catch (e) { return false; }
          }
          function frame(state) {
            state.armed = false;
            if (document.visibilityState !== 'visible') { return; }
            if (faultStopsLoop()) { return; }
            state.frames += 1;
          }
          var state = window[name];
          if (!state) {
            state = { frames: 0, armed: false };
            Object.defineProperty(window, name, { value: state });
          }
          arm(state);
          var executedAt = null;
          try {
            var now = Date.now();
            if (Number.isFinite(now)) executedAt = now / 1000;
          } catch (_) {}
          return { frames: state.frames, executedAt: executedAt };
        })()
        """
}
