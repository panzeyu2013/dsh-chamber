import AppKit
import DSHChamberTexture
import IOSurface
import Metal
import QuartzCore
import WebKit

// The upstream panel owns all pointer, keyboard, resize and dismissal behaviour.
private final class TextureOverlay: NSView {
    override var isFlipped: Bool { true }
    override var isOpaque: Bool { false }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

// The channel id comes from the local receiver, never a window id or a capture request.
struct TexturePlacement {
    let rx: String
    let lease: String
    let version: Int
    let frame: CGRect
    let depth: Int
    let radius: CGFloat
    let controls: Bool
    let visible: Bool

    init?(_ fields: [String: AnyCodable]) {
        guard BrowserIPCPayload.string(fields["source"]) == "local",
            BrowserIPCPayload.string(fields["op"]) == "place",
            let rx = BrowserIPCPayload.string(fields["rx"]), UUID(uuidString: rx) != nil,
            let lease = BrowserIPCPayload.string(fields["lease"]), UUID(uuidString: lease) != nil,
            let version = BrowserIPCPayload.int(fields["version"]), version > 0,
            let rect = BrowserIPCPayload.frame(fields["frame"]),
            abs(rect.x) <= 32768, abs(rect.y) <= 32768,
            let depth = BrowserIPCPayload.int(fields["depth"]), (0...128).contains(depth),
            let radius = BrowserIPCPayload.double(fields["radius"]), (0...128).contains(radius),
            let controls = BrowserIPCPayload.bool(fields["controls"]),
            let visible = BrowserIPCPayload.bool(fields["visible"])
        else { return nil }
        self.rx = rx
        self.lease = lease
        self.version = version
        self.frame = CGRect(x: rect.x, y: rect.y, width: rect.width, height: rect.height)
        self.depth = depth
        self.radius = CGFloat(radius)
        self.controls = controls
        self.visible = visible
    }
}

// The same document can survive a cancelled navigation. Keep its layer hidden
// until WebKit either restores that document or retires its generation.
enum TextureDocumentState {
    case active, suspended, retired

    init(_ id: String, in documents: BrowserGuestDocumentGeneration) {
        if !documents.isAlive(id) {
            self = .retired
        } else if documents.pendingRetireDocumentId == id {
            self = .suspended
        } else {
            self = .active
        }
    }
}

// At most one in-flight command and one replaceable pending frame. Dropping
// the pending reference returns its ticket even on a resize or teardown.
struct TextureFrameQueue<Frame> {
    private var busy = false
    private var pending: Frame?

    mutating func offer(_ frame: Frame) -> Frame? {
        if busy {
            pending = frame
            return nil
        }
        busy = true
        return frame
    }

    mutating func complete() -> Frame? {
        defer { pending = nil }
        busy = pending != nil
        return pending
    }

    mutating func discardPending() { pending = nil }
}

private final class PreviewFrame {
    var ticket: OpaquePointer?
    let raw: UnsafeMutableRawPointer
    let width: Int
    let height: Int

    init(_ ticket: OpaquePointer, raw: UnsafeMutableRawPointer, width: Int, height: Int) {
        self.ticket = ticket
        self.raw = raw
        self.width = width
        self.height = height
    }

    deinit {
        if let ticket { ChamberTextureFinish(ticket, 0) }
    }
}

@MainActor
final class SharedTextureHost {
    static let shared = SharedTextureHost()
    nonisolated static let channel = "dsh-chamber:texture-frame"
    private let queue = MTLCreateSystemDefaultDevice()?.makeCommandQueue()
    private var receiver: OpaquePointer?
    private var pid: Int?
    private var document: String?
    private var overlay: TextureOverlay?
    private var panels: [String: Panel] = [:]

    private final class Panel {
        let lease: String
        let layer = CAMetalLayer()
        let pointer = TexturePointerLayers()
        var version = 0
        var revision = -1
        var frames = TextureFrameQueue<PreviewFrame>()

        init(lease: String, device: MTLDevice) {
            self.lease = lease
            layer.device = device
            layer.pixelFormat = .bgra8Unorm
            layer.framebufferOnly = false
            layer.maximumDrawableCount = 3
            layer.isOpaque = false
            layer.masksToBounds = true
        }
    }

    // Only the private sidecar edge can nominate a managed host PID. The Mach
    // transport checks each message's kernel audit trailer against this peer.
    func setPeer(_ value: AnyCodable?) -> AnyCodable {
        guard let fields = BrowserIPCPayload.object(value),
            let id = BrowserIPCPayload.int(fields["pid"]), id > 1, id <= Int32.max,
            let open = BrowserIPCPayload.bool(fields["open"])
        else { return .bool(false) }
        if !open && pid != id { return .bool(false) }
        stop()
        guard open, queue != nil else { return .bool(false) }
        let peer = ChamberTextureOpen(UInt32(id)) { peer, ticket, surface, bytes, count, width, height in
            // ChamberTexture.cpp delivers this callback on dispatch_get_main_queue().
            MainActor.assumeIsolated {
                guard let peer, let ticket, let surface, let bytes, peer == SharedTextureHost.shared.receiver else {
                    if let ticket { ChamberTextureFinish(ticket, 0) }
                    return
                }
                SharedTextureHost.shared.present(
                    ticket: ticket, raw: surface, metadata: Data(bytes: bytes, count: count),
                    width: Int(width), height: Int(height))
            }
        }
        guard let peer else { return .bool(false) }
        receiver = peer
        pid = id
        return .string(String(cString: ChamberTextureEndpoint(peer)))
    }

    func stop() {
        resetDocument()
        if let receiver { ChamberTextureStop(receiver) }
        receiver = nil
        pid = nil
    }

    func resetDocument() {
        overlay?.removeFromSuperview()
        overlay = nil
        panels.removeAll()
        document = nil
    }

    func synchronize(_ documents: BrowserGuestDocumentGeneration) {
        guard let document else { return }
        switch TextureDocumentState(document, in: documents) {
        case .retired: resetDocument()
        case .suspended: overlay?.isHidden = true
        case .active: if overlay?.isHidden == true { overlay?.isHidden = false }
        }
    }

    func update(_ value: AnyCodable?, in web: WKWebView, documents: BrowserGuestDocumentGeneration) -> Bool {
        guard let id = documents.currentDocumentId, let queue, receiver != nil,
            let fields = BrowserIPCPayload.object(value),
            BrowserIPCPayload.string(fields["source"]) == "local",
            let operation = BrowserIPCPayload.string(fields["op"]),
            document == nil || document == id
        else { return false }
        if operation == "available" { return true }
        if operation == "pointer" {
            guard documents.permitsNativeInvoke(id),
                let rx = BrowserIPCPayload.string(fields["rx"]), let panel = panels[rx],
                BrowserIPCPayload.string(fields["lease"]) == panel.lease,
                BrowserIPCPayload.int(fields["version"]) == panel.version, !panel.layer.isHidden
            else { return false }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            defer { CATransaction.commit() }
            if fields["value"] == .null {
                panel.pointer.root.isHidden = true
                return true
            }
            guard let pointer = TexturePointer(fields["value"]) else { return false }
            panel.pointer.show(pointer, in: panel.layer, scale: web.pageZoom)
            return true
        }
        if operation == "drop" {
            guard let rx = BrowserIPCPayload.string(fields["rx"]), let panel = panels[rx],
                BrowserIPCPayload.string(fields["lease"]) == panel.lease
            else { return false }
            panel.layer.removeFromSuperlayer()
            panels.removeValue(forKey: rx)
            if panels.isEmpty { resetDocument() }
            return true
        }
        guard let position = TexturePlacement(fields),
            documents.permitsNativeInvoke(id) || panels[position.rx]?.lease == position.lease,
            panels[position.rx] != nil || panels.count < 16
        else { return false }
        let panel = panels[position.rx] ?? Panel(lease: position.lease, device: queue.device)
        guard panel.lease == position.lease, position.version >= panel.version else { return false }
        document = id
        let view = overlay ?? TextureOverlay(frame: web.bounds)
        if overlay == nil {
            view.wantsLayer = true
            view.layer?.masksToBounds = true
            view.autoresizingMask = [.width, .height]
            web.addSubview(view, positioned: .above, relativeTo: nil)
            overlay = view
        }
        let layer = panel.layer
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        if panels[position.rx] == nil {
            view.layer?.addSublayer(layer)
            panels[position.rx] = panel
        }
        if panel.version != position.version || !position.visible {
            panel.frames.discardPending()
            panel.pointer.root.isHidden = true
        }
        panel.version = position.version
        let scale = web.pageZoom
        layer.frame = position.frame.applying(CGAffineTransform(scaleX: scale, y: scale))
        layer.zPosition = CGFloat(position.depth)
        layer.cornerRadius = position.radius * scale
        layer.isHidden = !position.visible || layer.bounds.isEmpty
        // Cut out the upstream close button and caption while hovered/focused.
        if position.controls {
            let mask = CAShapeLayer()
            mask.frame = layer.bounds
            let path = CGMutablePath()
            let body = CGRect(x: 0, y: 0, width: layer.bounds.width, height: max(0, layer.bounds.height - 32 * scale))
            path.addRect(body)
            let close = CGRect(x: layer.bounds.width - 36 * scale, y: 10 * scale, width: 26 * scale, height: 26 * scale)
            if body.contains(close) { path.addEllipse(in: close) }
            mask.path = path
            mask.fillRule = .evenOdd
            layer.mask = mask
        } else {
            layer.mask = nil
        }
        return true
    }

    // One GPU command per panel in flight. Never give an IOSurface back to
    // the capture helper until the command reading it has actually completed.
    private func present(ticket: OpaquePointer, raw: UnsafeMutableRawPointer, metadata: Data, width: Int, height: Int) {
        let incoming = PreviewFrame(ticket, raw: raw, width: width, height: height)
        guard let meta = try? JSONDecoder().decode(TextureFrameMetadata.self, from: metadata),
            let panel = panels[meta.rx], meta.accepts(version: panel.version, lastRevision: panel.revision),
            !panel.layer.isHidden
        else { return }
        panel.revision = meta.revision
        if let frame = panel.frames.offer(incoming) { draw(frame, on: panel) }
    }

    private func draw(_ frame: PreviewFrame, on panel: Panel) {
        guard let ticket = frame.ticket, let queue else { return }
        frame.ticket = nil  // GPU completion (or rejection below) now owns the ticket.
        let width = frame.width
        let height = frame.height
        let desc = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .bgra8Unorm, width: width, height: height, mipmapped: false)
        desc.usage = .shaderRead
        desc.storageMode = queue.device.supportsFamily(.apple1) ? .shared : .managed
        let surface = Unmanaged<IOSurfaceRef>.fromOpaque(frame.raw).takeUnretainedValue()
        let size = CGSize(width: width, height: height)
        if panel.layer.drawableSize != size { panel.layer.drawableSize = size }
        guard let source = queue.device.makeTexture(descriptor: desc, iosurface: surface, plane: 0),
            let drawable = panel.layer.nextDrawable(), drawable.texture.width == width,
            drawable.texture.height == height,
            let command = queue.makeCommandBuffer(), let blit = command.makeBlitCommandEncoder()
        else {
            ChamberTextureFinish(ticket, 2)
            _ = panel.frames.complete()
            return
        }
        blit.copy(from: source, to: drawable.texture)
        blit.endEncoding()
        command.present(drawable)
        let address = UInt(bitPattern: ticket)
        command.addCompletedHandler { [weak panel, weak self] buffer in
            let success = buffer.status == .completed
            ChamberTextureFinish(OpaquePointer(bitPattern: address), success ? 0 : 1)
            DispatchQueue.main.async { [weak panel, weak self] in
                guard let panel else { return }
                if !success { panel.frames.discardPending() }
                if let next = panel.frames.complete() { self?.draw(next, on: panel) }
            }
        }
        command.commit()
    }
}

struct TextureFrameMetadata: Decodable {
    let rx: String
    let generation: Int
    let revision: Int
    let requestId: String

    func accepts(version: Int, lastRevision: Int) -> Bool {
        requestId == "stream" && generation == version && revision > lastRevision
    }
}
